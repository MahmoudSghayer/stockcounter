import type {
  ActivityEventDto,
  AuditAction,
  AuditEventDetailResponse,
  AuditEventDto,
  AuditListQuery,
  AuditListResponse,
  AuditMethod,
} from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import type { AfterCommit } from '../../db/transaction.js';
import type { Db, Prisma } from '../../db/types.js';
import { Errors } from '../../errors.js';
import type { Realtime } from '../../realtime/realtime.js';

/** Who did it. A subset of `Actor`, so scripts (create-admin, seed) can build one too. */
export type AuditActor = Pick<Actor, 'userId' | 'username' | 'displayName'> &
  Partial<Pick<Actor, 'authSessionId' | 'deviceId' | 'ip'>>;

export interface AuditRecordInput {
  /** Shared by every row written by the same operation (see `newOperationId()`). */
  operationId: string;
  actor: AuditActor;
  action: AuditAction;
  countSessionId?: string | null;
  productId?: string | null;
  /** Only used for the returned DTO / realtime payload; it is not stored on the row. */
  productName?: string | null;
  barcode?: string | null;
  method?: AuditMethod | null;
  /** Any JSON-serialisable value; stored as JSON text. */
  prevValue?: unknown;
  newValue?: unknown;
  qtyBefore?: number | null;
  qtyDelta?: number | null;
  qtyAfter?: number | null;
  unitsPerScan?: number | null;
  priceBeforeAgorot?: number | null;
  priceAfterAgorot?: number | null;
  reason?: string | null;
  meta?: Record<string, unknown> | null;
}

/** Pass this to `record` to get `activity:new` emitted once the surrounding transaction commits. */
export interface AuditEmit {
  after: AfterCommit;
  realtime: Realtime;
}

type AuditRow = Prisma.AuditEventGetPayload<{ include: { product: { select: { name: true } } } }>;
type AuditRowBase = Omit<AuditRow, 'product'> & { product?: { name: string } | null };

function toJson(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

function fromJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function toAuditEventDto(row: AuditRowBase, productNameOverride?: string | null): AuditEventDto {
  const meta = fromJson(row.meta);
  return {
    id: row.id,
    operationId: row.operationId,
    createdAt: row.createdAt.toISOString(),
    userId: row.userId,
    username: row.username,
    displayName: row.displayName,
    countSessionId: row.countSessionId,
    productId: row.productId,
    productName: productNameOverride ?? row.product?.name ?? null,
    barcode: row.barcode,
    action: row.action as AuditAction,
    method: row.method as AuditMethod | null,
    prevValue: fromJson(row.prevValue),
    newValue: fromJson(row.newValue),
    qtyBefore: row.qtyBefore,
    qtyDelta: row.qtyDelta,
    qtyAfter: row.qtyAfter,
    unitsPerScan: row.unitsPerScan,
    priceBeforeAgorot: row.priceBeforeAgorot,
    priceAfterAgorot: row.priceAfterAgorot,
    reason: row.reason,
    authSessionId: row.authSessionId,
    deviceId: row.deviceId,
    ip: row.ip,
    meta: meta !== null && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : null,
  };
}

/**
 * The version of an audit event that is safe to BROADCAST to every socket of a session: an explicit
 * whitelist, so `ip`, `deviceId`, `authSessionId`, `meta` (and any field added later) never leak.
 */
export function toActivityDto(event: AuditEventDto): ActivityEventDto {
  return {
    id: event.id,
    operationId: event.operationId,
    createdAt: event.createdAt,
    userId: event.userId,
    username: event.username,
    displayName: event.displayName,
    countSessionId: event.countSessionId,
    productId: event.productId,
    productName: event.productName,
    barcode: event.barcode,
    action: event.action,
    method: event.method,
    prevValue: event.prevValue,
    newValue: event.newValue,
    qtyBefore: event.qtyBefore,
    qtyDelta: event.qtyDelta,
    qtyAfter: event.qtyAfter,
    unitsPerScan: event.unitsPerScan,
    priceBeforeAgorot: event.priceBeforeAgorot,
    priceAfterAgorot: event.priceAfterAgorot,
    reason: event.reason,
  };
}

/**
 * Append one audit event. ALWAYS call this with the transaction client (`tx`) of the
 * operation it describes, so the change and its audit row commit or roll back together.
 * Pass `emit` to broadcast `activity:new` after the commit.
 */
export async function record(tx: Db, input: AuditRecordInput, emit?: AuditEmit): Promise<AuditEventDto> {
  const row = await tx.auditEvent.create({
    data: {
      operationId: input.operationId,
      userId: input.actor.userId,
      username: input.actor.username,
      displayName: input.actor.displayName,
      countSessionId: input.countSessionId ?? null,
      productId: input.productId ?? null,
      barcode: input.barcode ?? null,
      action: input.action,
      method: input.method ?? null,
      prevValue: toJson(input.prevValue),
      newValue: toJson(input.newValue),
      qtyBefore: input.qtyBefore ?? null,
      qtyDelta: input.qtyDelta ?? null,
      qtyAfter: input.qtyAfter ?? null,
      unitsPerScan: input.unitsPerScan ?? null,
      priceBeforeAgorot: input.priceBeforeAgorot ?? null,
      priceAfterAgorot: input.priceAfterAgorot ?? null,
      reason: input.reason ?? null,
      authSessionId: input.actor.authSessionId ?? null,
      deviceId: input.actor.deviceId ?? null,
      ip: input.actor.ip ?? null,
      meta: toJson(input.meta),
    },
  });
  const dto = toAuditEventDto(row, input.productName ?? null);
  if (emit && dto.countSessionId) {
    const { after, realtime } = emit;
    const activity = toActivityDto(dto); // sanitized: the full DTO stays admin-only over HTTP
    after.defer(() => realtime.emitActivityNew({ countSessionId: dto.countSessionId, event: activity }));
  }
  return dto;
}

/**
 * Everything except the events of sessions in the trash; events that belong to no session (logins...) stay. The full
 * audit log does not use it unless asked: nothing is ever removed from the history.
 */
export const OUTSIDE_THE_TRASH: Prisma.AuditEventWhereInput = {
  OR: [{ countSessionId: null }, { countSession: { is: { deletedAt: null } } }],
};

function buildWhere(query: AuditListQuery): Prisma.AuditEventWhereInput {
  const and: Prisma.AuditEventWhereInput[] = [];
  if (query.hideDeletedSessions) and.push(OUTSIDE_THE_TRASH);
  if (query.from || query.to) {
    and.push({
      createdAt: {
        ...(query.from ? { gte: new Date(query.from) } : {}),
        ...(query.to ? { lte: new Date(query.to) } : {}),
      },
    });
  }
  if (query.userId) and.push({ userId: query.userId });
  if (query.countSessionId) and.push({ countSessionId: query.countSessionId });
  if (query.action && query.action.length > 0) and.push({ action: { in: query.action } });
  if (query.barcode) and.push({ barcode: query.barcode });
  if (query.productId) and.push({ productId: query.productId });
  if (query.operationId) and.push({ operationId: query.operationId });
  if (query.q) {
    const q = query.q;
    and.push({
      OR: [
        { username: { contains: q } },
        { displayName: { contains: q } },
        { barcode: { contains: q } },
        { reason: { contains: q } },
        { action: { contains: q.toUpperCase() } },
        { product: { is: { name: { contains: q } } } },
      ],
    });
  }
  return and.length > 0 ? { AND: and } : {};
}

/** Filtered, paginated list. Newest first by default. */
export async function list(db: Db, query: AuditListQuery): Promise<AuditListResponse> {
  const where = buildWhere(query);
  const [total, rows] = await Promise.all([
    db.auditEvent.count({ where }),
    db.auditEvent.findMany({
      where,
      orderBy: [{ createdAt: query.order }, { id: query.order }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      include: { product: { select: { name: true } } },
    }),
  ]);
  return {
    items: rows.map((row) => toAuditEventDto(row)),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/**
 * The caller's OWN most recent events, newest first, as the SANITIZED activity DTO (no ip, deviceId, authSessionId or
 * meta). The user id comes from the server-side session, never from the request.
 */
export async function listMine(db: Db, userId: string, limit: number): Promise<ActivityEventDto[]> {
  const rows = await db.auditEvent.findMany({
    where: { AND: [{ userId }, OUTSIDE_THE_TRASH] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit,
    include: { product: { select: { name: true } } },
  });
  return rows.map((row) => toActivityDto(toAuditEventDto(row)));
}

/** One event plus the other rows written by the same operation. */
export async function getDetail(db: Db, id: string): Promise<AuditEventDetailResponse> {
  const row = await db.auditEvent.findUnique({
    where: { id },
    include: { product: { select: { name: true } } },
  });
  if (!row) throw Errors.notFound('Audit event');
  const related = await db.auditEvent.findMany({
    where: { operationId: row.operationId, NOT: { id: row.id } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { product: { select: { name: true } } },
  });
  return { event: toAuditEventDto(row), related: related.map((r) => toAuditEventDto(r)) };
}

/** Everything other modules need, as one object: `import { auditService } from '../audit/service.js'`. */
export const auditService = { record, list, listMine, getDetail, toAuditEventDto, toActivityDto };
