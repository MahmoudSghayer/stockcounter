import { randomUUID } from 'node:crypto';
import type {
  CountSessionDto,
  CountSessionListQuery,
  CountSessionListResponse,
  CountSessionResponse,
  CountSessionTotals,
  CountSessionTransitionInput,
  CreateCountSessionInput,
} from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { runIdempotent } from '../../db/idempotency.js';
import { isUniqueViolation } from '../../db/prisma-errors.js';
import type { AfterCommit } from '../../db/transaction.js';
import type { Db, Tx } from '../../db/types.js';
import { Errors } from '../../errors.js';
import { Prisma } from '../../generated/prisma/client.js';
import { auditService } from '../audit/service.js';
import { EMPTY_TOTALS, toCountSessionDto } from './mappers.js';

const sessionInclude = { createdBy: { select: { displayName: true } } } as const;

interface TotalsRow {
  countSessionId: string;
  productCount: bigint | number;
  unitCount: bigint | number | null;
  valueAgorot: bigint | number | null;
}

/** Aggregate totals for sessions (computed on demand, never stored). Value = Σ quantity × unit price. */
export async function computeTotals(db: Db, sessionIds: string[]): Promise<Map<string, CountSessionTotals>> {
  const totals = new Map<string, CountSessionTotals>();
  if (sessionIds.length === 0) return totals;
  const rows = await db.$queryRaw<TotalsRow[]>(Prisma.sql`
    SELECT "countSessionId",
           COUNT(*) AS "productCount",
           COALESCE(SUM("quantity"), 0) AS "unitCount",
           COALESCE(SUM("quantity" * "unitPriceAgorot"), 0) AS "valueAgorot"
    FROM "Product"
    WHERE "countSessionId" IN (${Prisma.join(sessionIds)})
    GROUP BY "countSessionId"`);
  for (const row of rows) {
    totals.set(row.countSessionId, {
      productCount: toSafeNumber(row.productCount),
      unitCount: toSafeNumber(row.unitCount ?? 0),
      valueAgorot: toSafeNumber(row.valueAgorot ?? 0),
    });
  }
  return totals;
}

/**
 * SQLite sums in int64 (it would need ~92,000 products ALL at the maximum quantity and price to overflow),
 * but JSON numbers are doubles: clamp to Number.MAX_SAFE_INTEGER instead of losing precision or throwing,
 * so a pathological session can never 500 the session endpoints.
 */
function toSafeNumber(value: bigint | number): number {
  if (typeof value === 'number') return Math.min(value, Number.MAX_SAFE_INTEGER);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}

type SessionRow = Prisma.CountSessionGetPayload<{ include: typeof sessionInclude }>;

/** Rows → DTOs with their totals (and, for sessions in the trash, who deleted them). */
async function toDtos(db: Db, rows: SessionRow[]): Promise<CountSessionDto[]> {
  const totals = await computeTotals(db, rows.map((r) => r.id));
  const deleterIds = [...new Set(rows.flatMap((r) => (r.deletedById ? [r.deletedById] : [])))];
  const deleters =
    deleterIds.length > 0
      ? await db.user.findMany({ where: { id: { in: deleterIds } }, select: { id: true, displayName: true } })
      : [];
  const names = new Map(deleters.map((user) => [user.id, user.displayName]));
  return rows.map((row) =>
    toCountSessionDto(row, totals.get(row.id) ?? EMPTY_TOTALS, names.get(row.deletedById ?? '') ?? null),
  );
}

/** One session. A session in the trash is "not found" unless `includeDeleted` (the delete itself answers with it). */
export async function getSessionDto(db: Db, id: string, options: { includeDeleted?: boolean } = {}): Promise<CountSessionDto> {
  const row = await db.countSession.findFirst({
    where: { id, ...(options.includeDeleted ? {} : { deletedAt: null }) },
    include: sessionInclude,
  });
  const [dto] = row ? await toDtos(db, [row]) : [];
  if (!dto) throw Errors.notFound('Inventory session');
  return dto;
}

/** The ACTIVE session, or null. */
export async function findActiveSession(db: Db) {
  return db.countSession.findFirst({ where: { status: 'ACTIVE', deletedAt: null } });
}

/**
 * Resolve the session a WRITE targets. Writes are only allowed into the ACTIVE session:
 * with `countSessionId` that session must be ACTIVE, without it the ACTIVE one is used.
 * Throws 409 SESSION_NOT_ACTIVE otherwise.
 */
export async function requireActiveSession(db: Db, countSessionId?: string) {
  const active = await findActiveSession(db);
  if (!active || (countSessionId !== undefined && countSessionId !== active.id)) {
    throw Errors.sessionNotActive();
  }
  return active;
}

export async function listSessions(ctx: AppContext, query: CountSessionListQuery): Promise<CountSessionListResponse> {
  // Either the normal sessions or (`deleted`) the trash, never both.
  const where: Prisma.CountSessionWhereInput = {
    deletedAt: query.deleted ? { not: null } : null,
    ...(query.status ? { status: query.status } : {}),
  };
  const [total, rows] = await Promise.all([
    ctx.prisma.countSession.count({ where }),
    ctx.prisma.countSession.findMany({
      where,
      orderBy: query.deleted ? [{ deletedAt: 'desc' }, { id: 'desc' }] : [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      include: sessionInclude,
    }),
  ]);
  return { items: await toDtos(ctx.prisma, rows), total, page: query.page, pageSize: query.pageSize };
}

export async function getActiveSessionDto(ctx: AppContext): Promise<CountSessionDto | null> {
  const active = await findActiveSession(ctx.prisma);
  return active ? getSessionDto(ctx.prisma, active.id) : null;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Clone products and barcodes from `sourceId` into `targetId` with quantity 0 (no per-product audit rows). */
async function cloneProducts(
  tx: Tx,
  ctx: Pick<AppContext, 'now'>,
  actor: Actor,
  sourceId: string,
  targetId: string,
): Promise<{ productCount: number; barcodeCount: number }> {
  const products = await tx.product.findMany({ where: { countSessionId: sourceId }, include: { barcodes: true } });
  const now = ctx.now();
  const productRows: Prisma.ProductCreateManyInput[] = [];
  const barcodeRows: Prisma.ProductBarcodeCreateManyInput[] = [];
  for (const source of products) {
    const id = randomUUID();
    productRows.push({
      id,
      countSessionId: targetId,
      primaryBarcode: source.primaryBarcode,
      name: source.name,
      unitPriceAgorot: source.unitPriceAgorot,
      quantity: 0,
      kind: source.kind,
      packSize: source.packSize,
      unitLabel: source.unitLabel,
      version: 0,
      source: 'COPY',
      createdAt: now,
      createdById: actor.userId,
      updatedAt: now,
      updatedById: actor.userId,
    });
    for (const barcode of source.barcodes) {
      barcodeRows.push({
        countSessionId: targetId,
        productId: id,
        barcode: barcode.barcode,
        unitsPerScan: barcode.unitsPerScan,
        label: barcode.label,
      });
    }
  }
  for (const part of chunk(productRows, 200)) await tx.product.createMany({ data: part });
  for (const part of chunk(barcodeRows, 400)) await tx.productBarcode.createMany({ data: part });
  return { productCount: productRows.length, barcodeCount: barcodeRows.length };
}

async function emitStatus(ctx: AppContext, tx: Tx, after: AfterCommit, id: string): Promise<CountSessionDto> {
  const dto = await getSessionDto(tx, id);
  after.defer(() => ctx.realtime.emitSessionStatus({ session: dto }));
  return dto;
}

/**
 * Create (and start) a session. Fails with 409 ACTIVE_SESSION_EXISTS if one is already ACTIVE.
 * With `copyFromSessionId` the products and barcodes are cloned with quantity 0 in the SAME
 * transaction, and exactly ONE `SESSION_CREATE` event (with meta) is written: cloning never
 * writes per-product `PRODUCT_CREATE` events, so analytics "products created" stays honest.
 */
export async function createSession(
  ctx: AppContext,
  actor: Actor,
  input: CreateCountSessionInput,
): Promise<{ result: CountSessionResponse; status: number; replayed: boolean }> {
  const outcome = await runIdempotent<CountSessionResponse>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: 'session.create', body: input },
    async (tx, after) => {
      const active = await findActiveSession(tx);
      if (active) throw Errors.activeSessionExists(active.id);

      if (input.copyFromSessionId) {
        const source = await tx.countSession.findFirst({
          where: { id: input.copyFromSessionId, deletedAt: null },
          select: { id: true },
        });
        if (!source) throw Errors.notFound('Source inventory session');
      }

      const now = ctx.now();
      let created;
      try {
        created = await tx.countSession.create({
          data: {
            name: input.name,
            status: 'ACTIVE',
            createdById: actor.userId,
            createdAt: now,
            startedAt: now,
            copiedFromId: input.copyFromSessionId ?? null,
          },
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw Errors.activeSessionExists('unknown');
        throw error;
      }

      const cloned = input.copyFromSessionId
        ? await cloneProducts(tx, ctx, actor, input.copyFromSessionId, created.id)
        : { productCount: 0, barcodeCount: 0 };

      await auditService.record(
        tx,
        {
          operationId: newOperationId(),
          actor,
          action: 'SESSION_CREATE',
          countSessionId: created.id,
          method: input.copyFromSessionId ? 'COPY' : 'MANUAL',
          newValue: { name: created.name, status: 'ACTIVE' },
          meta: {
            copiedFromId: input.copyFromSessionId ?? null,
            productCount: cloned.productCount,
            barcodeCount: cloned.barcodeCount,
          },
        },
        { after, realtime: ctx.realtime },
      );

      const session = await emitStatus(ctx, tx, after, created.id);
      return { status: 201, body: { session } };
    },
  );
  return { result: outcome.body, status: outcome.status, replayed: outcome.replayed };
}

type Transition = 'complete' | 'reopen' | 'archive';

const TRANSITIONS: Record<
  Transition,
  { action: 'SESSION_COMPLETE' | 'SESSION_REOPEN' | 'SESSION_ARCHIVE'; from: 'ACTIVE' | 'COMPLETED'; to: 'ACTIVE' | 'COMPLETED' | 'ARCHIVED' }
> = {
  complete: { action: 'SESSION_COMPLETE', from: 'ACTIVE', to: 'COMPLETED' },
  reopen: { action: 'SESSION_REOPEN', from: 'COMPLETED', to: 'ACTIVE' },
  archive: { action: 'SESSION_ARCHIVE', from: 'COMPLETED', to: 'ARCHIVED' },
};

/**
 * complete (ACTIVE → COMPLETED), reopen (COMPLETED → ACTIVE, blocked while another session is
 * ACTIVE), archive (COMPLETED → ARCHIVED). Each writes one audit event and broadcasts `session:status`.
 */
export async function transitionSession(
  ctx: AppContext,
  actor: Actor,
  id: string,
  kind: Transition,
  input: CountSessionTransitionInput,
): Promise<{ result: CountSessionResponse; replayed: boolean }> {
  const rule = TRANSITIONS[kind];
  const outcome = await runIdempotent<CountSessionResponse>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: `session.${kind}`, target: id, body: input },
    async (tx, after) => {
      const session = await tx.countSession.findUnique({ where: { id } });
      if (!session || session.deletedAt) throw Errors.notFound('Inventory session');
      if (session.status !== rule.from) {
        throw Errors.conflict(`Only a ${rule.from} session can be ${kind === 'complete' ? 'completed' : kind === 'reopen' ? 'reopened' : 'archived'}`, {
          status: session.status,
        });
      }
      if (rule.to === 'ACTIVE') {
        const active = await findActiveSession(tx);
        if (active) throw Errors.activeSessionExists(active.id);
      }
      const now = ctx.now();
      try {
        await tx.countSession.update({
          where: { id },
          data: { status: rule.to, endedAt: rule.to === 'ACTIVE' ? null : (session.endedAt ?? now) },
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw Errors.activeSessionExists('unknown');
        throw error;
      }
      await auditService.record(
        tx,
        {
          operationId: newOperationId(),
          actor,
          action: rule.action,
          countSessionId: id,
          prevValue: { status: session.status, endedAt: session.endedAt?.toISOString() ?? null },
          newValue: { status: rule.to },
          reason: input.reason ?? null,
        },
        { after, realtime: ctx.realtime },
      );
      const dto = await emitStatus(ctx, tx, after, id);
      return { status: 200, body: { session: dto } };
    },
  );
  return { result: outcome.body, replayed: outcome.replayed };
}

export type TrashAction = 'delete' | 'restore';

/**
 * Move a session to the trash (COMPLETED or ARCHIVED only) or take it out again. A SOFT delete: only `deletedAt` /
 * `deletedById` change; the session keeps its status, products and audit history. Writes SESSION_DELETE or
 * SESSION_RESTORE and broadcasts `session:status`.
 */
export async function trashSession(
  ctx: AppContext,
  actor: Actor,
  id: string,
  kind: TrashAction,
  input: CountSessionTransitionInput,
): Promise<{ result: CountSessionResponse; replayed: boolean }> {
  const deleting = kind === 'delete';
  const outcome = await runIdempotent<CountSessionResponse>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: `session.${kind}`, target: id, body: input },
    async (tx, after) => {
      const session = await tx.countSession.findUnique({ where: { id } });
      // A session already in the trash is gone for every action on it, except taking it out.
      if (!session || (deleting && session.deletedAt)) throw Errors.notFound('Inventory session');
      if (!deleting && !session.deletedAt) throw Errors.conflict('The session is not in the trash', { status: session.status });
      if (deleting && session.status === 'ACTIVE') {
        throw Errors.conflict('An ACTIVE session cannot be deleted: complete it first', { status: session.status });
      }
      const deletedAt = deleting ? ctx.now() : null;
      await tx.countSession.update({ where: { id }, data: { deletedAt, deletedById: deleting ? actor.userId : null } });
      await auditService.record(
        tx,
        {
          operationId: newOperationId(),
          actor,
          action: deleting ? 'SESSION_DELETE' : 'SESSION_RESTORE',
          countSessionId: id,
          method: 'MANUAL',
          prevValue: { name: session.name, status: session.status, deletedAt: session.deletedAt?.toISOString() ?? null },
          newValue: { name: session.name, status: session.status, deletedAt: deletedAt?.toISOString() ?? null },
          reason: input.reason ?? null,
        },
        // No live `activity:new` for a delete: the session is leaving the dashboards, which would show the line.
        deleting ? undefined : { after, realtime: ctx.realtime },
      );
      const dto = await getSessionDto(tx, id, { includeDeleted: true });
      after.defer(() => ctx.realtime.emitSessionStatus({ session: dto }));
      return { status: 200, body: { session: dto } };
    },
  );
  return { result: outcome.body, replayed: outcome.replayed };
}

export const countSessionsService = {
  computeTotals,
  getSessionDto,
  getActiveSessionDto,
  findActiveSession,
  requireActiveSession,
  listSessions,
  createSession,
  transitionSession,
  trashSession,
};
