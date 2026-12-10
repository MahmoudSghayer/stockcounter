import type {
  AddPackLinkInput,
  AuditAction,
  CreateProductInput,
  NegativeQuantityDetails,
  ProductDto,
  ProductListQuery,
  ProductListResponse,
  ProductLookupResponse,
  ProductResponse,
  ProductSnapshotResponse,
  QuantityOperationInput,
  QuantityOperationResponse,
  RemovePackLinkInput,
  UpdateProductInput,
  VersionConflictDetails,
} from '@stockcounter/shared';
import { MAX_QUANTITY } from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { getSetting } from '../../db/app-settings.js';
import { runIdempotent } from '../../db/idempotency.js';
import type { IdempotentResult } from '../../db/idempotency.js';
import { isUniqueViolation } from '../../db/prisma-errors.js';
import { toDbDateTime } from '../../db/time.js';
import type { AfterCommit } from '../../db/transaction.js';
import type { Db, Prisma, Tx } from '../../db/types.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';
import { countedAtMeta } from '../audit/counted-at.js';
import { workerCounts } from '../count-sessions/double-count.js';
import { requireActiveSession } from '../count-sessions/service.js';
import { toProductDto } from './mappers.js';
import type { ProductWithBarcodes } from './mappers.js';

const productInclude = { barcodes: true } as const;

/** The products of a session in the trash are hidden: reading or changing one is "not found". */
async function loadProduct(db: Db, id: string): Promise<ProductWithBarcodes> {
  const product = await db.product.findFirst({ where: { id, countSession: { deletedAt: null } }, include: productInclude });
  if (!product) throw Errors.notFound('Product');
  return product;
}

/** The session a product read looks into: the given one, else the ACTIVE one; null for none or one in the trash. */
async function readableSessionId(db: Db, countSessionId?: string): Promise<string | null> {
  const session = await db.countSession.findFirst({
    where: { deletedAt: null, ...(countSessionId === undefined ? { status: 'ACTIVE' } : { id: countSessionId }) },
    select: { id: true },
  });
  return session?.id ?? null;
}

export async function getProduct(db: Db, id: string): Promise<ProductDto> {
  return toProductDto(await loadProduct(db, id));
}

/** Resolve a scanned barcode to (product, unitsPerScan) inside one session (default: the ACTIVE one). */
export async function findByBarcode(
  db: Db,
  barcode: string,
  countSessionId?: string,
): Promise<ProductLookupResponse | null> {
  const sessionId = await readableSessionId(db, countSessionId);
  if (!sessionId) return null;
  const link = await db.productBarcode.findUnique({
    where: { countSessionId_barcode: { countSessionId: sessionId, barcode } },
    include: { product: { include: productInclude } },
  });
  if (!link) return null;
  return { product: toProductDto(link.product), unitsPerScan: link.unitsPerScan, matchedBarcode: link.barcode };
}

/** Search/list products of a session by name (substring) or barcode (prefix of any linked barcode). */
export async function listProducts(db: Db, query: ProductListQuery): Promise<ProductListResponse> {
  const sessionId = await readableSessionId(db, query.countSessionId);
  if (!sessionId) return { items: [], total: 0, page: query.page, pageSize: query.pageSize };

  const where: Prisma.ProductWhereInput = {
    countSessionId: sessionId,
    ...(query.q
      ? { OR: [{ name: { contains: query.q } }, { barcodes: { some: { barcode: { startsWith: query.q } } } }] }
      : {}),
  };
  const total = await db.product.count({ where });

  if (query.sort === 'value') {
    // Value (quantity × price) is computed, so sort in memory (one session = a few thousand rows at most).
    const all = await db.product.findMany({ where, include: productInclude });
    all.sort((a, b) => {
      const diff = a.quantity * a.unitPriceAgorot - b.quantity * b.unitPriceAgorot;
      return (query.order === 'asc' ? diff : -diff) || a.id.localeCompare(b.id);
    });
    const start = (query.page - 1) * query.pageSize;
    return { items: all.slice(start, start + query.pageSize).map(toProductDto), total, page: query.page, pageSize: query.pageSize };
  }

  const orderField = {
    name: 'name',
    barcode: 'primaryBarcode',
    quantity: 'quantity',
    price: 'unitPriceAgorot',
    updatedAt: 'updatedAt',
  } as const;
  const rows = await db.product.findMany({
    where,
    include: productInclude,
    orderBy: [{ [orderField[query.sort]]: query.order }, { id: 'asc' }],
    skip: (query.page - 1) * query.pageSize,
    take: query.pageSize,
  });
  return { items: rows.map(toProductDto), total, page: query.page, pageSize: query.pageSize };
}

/**
 * Every product of the ACTIVE session in one answer: the phone keeps it as its offline copy (barcodes resolve from it while
 * there is no connection). One read transaction, so the session id and the products belong together.
 */
export async function snapshotActive(db: Db, now: Date): Promise<ProductSnapshotResponse> {
  const sessionId = await readableSessionId(db);
  if (!sessionId) return { countSessionId: null, products: [], generatedAt: now.toISOString() };
  const rows = await db.product.findMany({ where: { countSessionId: sessionId }, include: productInclude, orderBy: [{ id: 'asc' }] });
  return {
    countSessionId: sessionId,
    products: rows.map(toProductDto),
    generatedAt: now.toISOString(),
    workerCounts: await workerCounts(db, sessionId),
  };
}

function emitUpdated(ctx: AppContext, after: AfterCommit, product: ProductDto): void {
  after.defer(() => ctx.realtime.emitProductUpdated({ countSessionId: product.countSessionId, product }));
}

const CHANGE_ACTIONS: AuditAction[] = [
  'PRODUCT_CREATE',
  'PRODUCT_NAME_CHANGE',
  'PRICE_CHANGE',
  'PRODUCT_EDIT',
  'PACK_LINK_ADD',
  'PACK_LINK_REMOVE',
  'QTY_ADD',
  'QTY_REMOVE',
  'QTY_SET',
  'QTY_CORRECTION',
];

/** 409 payload: the product as it is now and who changed it last. */
async function versionConflict(tx: Tx, product: ProductWithBarcodes, message: string) {
  const current = toProductDto(await loadProduct(tx, product.id));
  const last = await tx.auditEvent.findFirst({
    where: { productId: product.id, action: { in: CHANGE_ACTIONS } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  const details: VersionConflictDetails = {
    current,
    lastChange: last
      ? {
          userId: last.userId,
          username: last.username,
          displayName: last.displayName,
          at: last.createdAt.toISOString(),
          action: last.action as AuditAction,
        }
      : null,
  };
  return Errors.versionConflict(message, details);
}

function replay<T extends object>(outcome: IdempotentResult<T>): { status: number; body: T & { replayed: boolean } } {
  return { status: outcome.replayed ? 200 : outcome.status, body: { ...outcome.body, replayed: outcome.replayed } };
}

// --- create ---------------------------------------------------------------

/** Create a plain product with its own ProductBarcode (unitsPerScan 1). Quantity starts at 0. */
export async function createProduct(ctx: AppContext, actor: Actor, input: CreateProductInput) {
  const outcome = await runIdempotent<ProductResponse>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: 'product.create', body: input },
    async (tx, after) => {
      const session = await requireActiveSession(tx, input.countSessionId);
      const taken = await tx.productBarcode.findUnique({
        where: { countSessionId_barcode: { countSessionId: session.id, barcode: input.barcode } },
      });
      if (taken) throw Errors.duplicateBarcode(input.barcode);
      const aiMeta = input.aiEventId === undefined ? null : await loadAiMeta(tx, actor, input.aiEventId, input.name);

      const now = ctx.now();
      let created: ProductWithBarcodes;
      try {
        created = await tx.product.create({
          data: {
            countSessionId: session.id,
            primaryBarcode: input.barcode,
            name: input.name,
            unitPriceAgorot: input.unitPriceAgorot,
            quantity: 0,
            kind: 'UNIT', // product types are gone: the column stays (default UNIT) for old rows and the pack contract
            packSize: null,
            unitLabel: input.unitLabel ?? null,
            version: 0,
            source: input.source,
            createdAt: now,
            createdById: actor.userId,
            updatedAt: now,
            updatedById: actor.userId,
            barcodes: { create: { countSessionId: session.id, barcode: input.barcode, unitsPerScan: 1 } },
          },
          include: productInclude,
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw Errors.duplicateBarcode(input.barcode);
        throw error;
      }

      // Emission order: the product snapshot first, then the activity entry.
      const product = toProductDto(created);
      after.defer(() => ctx.realtime.emitProductCreated({ countSessionId: product.countSessionId, product }));
      // The reference data remembers the team's name for this barcode, for every later session.
      after.defer(() => ctx.reference.learn?.([input.barcode]));

      await auditService.record(
        tx,
        {
          operationId: newOperationId(),
          actor,
          action: 'PRODUCT_CREATE',
          countSessionId: session.id,
          productId: created.id,
          productName: created.name,
          barcode: created.primaryBarcode,
          method: input.method,
          newValue: {
            name: created.name,
            unitPriceAgorot: created.unitPriceAgorot,
            unitLabel: created.unitLabel,
            source: created.source,
          },
          qtyAfter: 0,
          priceAfterAgorot: created.unitPriceAgorot,
          ...(aiMeta ? { meta: { ai: aiMeta } } : {}),
        },
        { after, realtime: ctx.realtime },
      );

      return { status: 201, body: { product } };
    },
  );
  return replay(outcome);
}

/**
 * Link a product to the AI photo suggestion that produced it: the AI_RECOGNITION event must be the caller's own.
 * Returns what goes into the PRODUCT_CREATE meta (the suggested name vs the name finally accepted).
 */
async function loadAiMeta(tx: Tx, actor: Actor, aiEventId: string, acceptedName: string) {
  const event = await tx.auditEvent.findUnique({ where: { id: aiEventId } });
  if (!event || event.action !== 'AI_RECOGNITION' || event.userId !== actor.userId) {
    throw Errors.unprocessable('aiEventId does not match one of your AI recognitions', { aiEventId });
  }
  let suggestedName: string | null = null;
  let level: string | null = null;
  try {
    const value = JSON.parse(event.newValue ?? 'null') as { proposedName?: unknown; level?: unknown } | null;
    if (typeof value?.proposedName === 'string') suggestedName = value.proposedName;
    if (typeof value?.level === 'string') level = value.level;
  } catch {
    // an unreadable event still links; only the comparison data is missing
  }
  return { eventId: aiEventId, suggestedName, acceptedName, level };
}

// --- edit name / price ----------------------------------------------------

/**
 * Edit name, price and/or unit of measure. Writes PRODUCT_NAME_CHANGE, PRICE_CHANGE and/or PRODUCT_EDIT (the unit:
 * before/after) under one operationId.
 */
export async function updateProduct(ctx: AppContext, actor: Actor, id: string, input: UpdateProductInput) {
  const outcome = await runIdempotent<ProductResponse>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: 'product.update', target: id, body: input },
    async (tx, after) => {
      const product = await loadProduct(tx, id);
      await requireActiveSession(tx, product.countSessionId);
      if (input.expectedVersion !== product.version) {
        throw await versionConflict(tx, product, 'The product was changed by someone else');
      }
      const nameChanged = input.name !== undefined && input.name !== product.name;
      const priceChanged = input.unitPriceAgorot !== undefined && input.unitPriceAgorot !== product.unitPriceAgorot;
      const unitChanged = input.unitLabel !== undefined && input.unitLabel !== product.unitLabel;
      if (!nameChanged && !priceChanged && !unitChanged) return { status: 200, body: { product: toProductDto(product) } };

      const updated = await tx.product.update({
        where: { id },
        data: {
          ...(nameChanged ? { name: input.name } : {}),
          ...(priceChanged ? { unitPriceAgorot: input.unitPriceAgorot } : {}),
          ...(unitChanged ? { unitLabel: input.unitLabel } : {}),
          version: { increment: 1 },
          updatedAt: ctx.now(),
          updatedById: actor.userId,
        },
        include: productInclude,
      });

      const dto = toProductDto(updated);
      emitUpdated(ctx, after, dto);
      if (nameChanged) after.defer(() => ctx.reference.learn?.(updated.barcodes.map((b) => b.barcode)));

      const operationId = newOperationId();
      const base = {
        operationId,
        actor,
        countSessionId: product.countSessionId,
        productId: id,
        productName: updated.name,
        barcode: product.primaryBarcode,
        method: 'MANUAL' as const,
        reason: input.reason ?? null,
      };
      const emit = { after, realtime: ctx.realtime };
      if (nameChanged) {
        await auditService.record(
          tx,
          { ...base, action: 'PRODUCT_NAME_CHANGE', prevValue: { name: product.name }, newValue: { name: updated.name } },
          emit,
        );
      }
      if (priceChanged) {
        await auditService.record(
          tx,
          {
            ...base,
            action: 'PRICE_CHANGE',
            prevValue: { unitPriceAgorot: product.unitPriceAgorot },
            newValue: { unitPriceAgorot: updated.unitPriceAgorot },
            priceBeforeAgorot: product.unitPriceAgorot,
            priceAfterAgorot: updated.unitPriceAgorot,
          },
          emit,
        );
      }
      if (unitChanged) {
        await auditService.record(
          tx,
          { ...base, action: 'PRODUCT_EDIT', prevValue: { unitLabel: product.unitLabel }, newValue: { unitLabel: updated.unitLabel } },
          emit,
        );
      }
      return { status: 200, body: { product: dto } };
    },
  );
  return replay(outcome);
}

// --- pack links -----------------------------------------------------------

async function bumpProduct(tx: Tx, ctx: AppContext, actor: Actor, id: string): Promise<ProductWithBarcodes> {
  await tx.product.update({
    where: { id },
    data: { version: { increment: 1 }, updatedAt: ctx.now(), updatedById: actor.userId },
  });
  return loadProduct(tx, id);
}

/** Link an extra barcode (a pack) that adds `unitsPerScan` units per scan. Writes PACK_LINK_ADD. */
export async function addPackLink(ctx: AppContext, actor: Actor, productId: string, input: AddPackLinkInput) {
  const outcome = await runIdempotent<ProductResponse>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: 'product.packLink.add', target: productId, body: input },
    async (tx, after) => {
      const product = await loadProduct(tx, productId);
      await requireActiveSession(tx, product.countSessionId);
      const taken = await tx.productBarcode.findUnique({
        where: { countSessionId_barcode: { countSessionId: product.countSessionId, barcode: input.barcode } },
      });
      if (taken) throw Errors.duplicateBarcode(input.barcode);
      try {
        await tx.productBarcode.create({
          data: {
            countSessionId: product.countSessionId,
            productId,
            barcode: input.barcode,
            unitsPerScan: input.unitsPerScan,
            label: input.label ?? null,
          },
        });
      } catch (error) {
        if (isUniqueViolation(error)) throw Errors.duplicateBarcode(input.barcode);
        throw error;
      }
      const updated = await bumpProduct(tx, ctx, actor, productId);
      const dto = toProductDto(updated);
      emitUpdated(ctx, after, dto);
      after.defer(() => ctx.reference.learn?.([input.barcode]));
      await auditService.record(
        tx,
        {
          operationId: newOperationId(),
          actor,
          action: 'PACK_LINK_ADD',
          countSessionId: product.countSessionId,
          productId,
          productName: updated.name,
          barcode: input.barcode,
          method: 'MANUAL',
          unitsPerScan: input.unitsPerScan,
          newValue: { barcode: input.barcode, unitsPerScan: input.unitsPerScan, label: input.label ?? null },
        },
        { after, realtime: ctx.realtime },
      );
      return { status: 201, body: { product: dto } };
    },
  );
  return replay(outcome);
}

/** Remove a pack link (never the product's own barcode). Writes PACK_LINK_REMOVE. */
export async function removePackLink(
  ctx: AppContext,
  actor: Actor,
  productId: string,
  barcodeId: string,
  input: RemovePackLinkInput,
) {
  const outcome = await runIdempotent<ProductResponse>(
    ctx.prisma,
    {
      clientOpId: input.clientOpId,
      userId: actor.userId,
      scope: 'product.packLink.remove',
      target: `${productId}:${barcodeId}`,
      body: input,
    },
    async (tx, after) => {
      const product = await loadProduct(tx, productId);
      await requireActiveSession(tx, product.countSessionId);
      const link = product.barcodes.find((b) => b.id === barcodeId);
      if (!link) throw Errors.notFound('Pack link');
      if (link.unitsPerScan <= 1 || link.barcode === product.primaryBarcode) {
        throw Errors.unprocessable("The product's own barcode cannot be removed");
      }
      await tx.productBarcode.delete({ where: { id: barcodeId } });
      const updated = await bumpProduct(tx, ctx, actor, productId);
      const dto = toProductDto(updated);
      emitUpdated(ctx, after, dto);
      after.defer(() => ctx.reference.learn?.([link.barcode]));
      await auditService.record(
        tx,
        {
          operationId: newOperationId(),
          actor,
          action: 'PACK_LINK_REMOVE',
          countSessionId: product.countSessionId,
          productId,
          productName: updated.name,
          barcode: link.barcode,
          method: 'MANUAL',
          unitsPerScan: link.unitsPerScan,
          prevValue: { barcode: link.barcode, unitsPerScan: link.unitsPerScan, label: link.label },
        },
        { after, realtime: ctx.realtime },
      );
      return { status: 200, body: { product: dto } };
    },
  );
  return replay(outcome);
}

// --- quantity operations --------------------------------------------------

interface UnitsExpression {
  amount?: number | undefined;
  quantity?: number | undefined;
  packs?: number | undefined;
  singles?: number | undefined;
  barcodeUsed?: string | undefined;
}

interface ResolvedUnits {
  /** Total units the caller meant (packs × unitsPerScan + singles, or the direct amount/quantity). */
  units: number;
  /** Multiplier of the barcode used, or null if none was given. */
  unitsPerScan: number | null;
  /** Barcode to record on the audit row (the one scanned, else the product's own). */
  barcode: string;
}

/** The SERVER computes units: the client only sends amount, or packs + singles with the pack barcode. */
function resolveUnits(product: ProductWithBarcodes, expr: UnitsExpression): ResolvedUnits {
  let unitsPerScan: number | null = null;
  let barcode = product.primaryBarcode;
  if (expr.barcodeUsed !== undefined) {
    const link = product.barcodes.find((b) => b.barcode === expr.barcodeUsed);
    if (!link) throw Errors.unprocessable('barcodeUsed does not belong to this product', { barcodeUsed: expr.barcodeUsed });
    unitsPerScan = link.unitsPerScan;
    barcode = link.barcode;
  }
  const direct = expr.amount ?? expr.quantity;
  if (direct !== undefined) {
    // A plain unit count is ambiguous next to a PACK barcode (the audit row would say unitsPerScan=6, qtyDelta=1).
    if (unitsPerScan !== null && unitsPerScan > 1) {
      const field = expr.amount !== undefined ? 'amount' : 'quantity';
      throw Errors.validation('Invalid request body', {
        where: 'request body',
        issues: [{ path: field, message: `${field} cannot be combined with a pack barcode: send packs and singles` }],
      });
    }
    return { units: direct, unitsPerScan, barcode };
  }
  const packs = expr.packs ?? 0;
  const singles = expr.singles ?? 0;
  const units = packs * (unitsPerScan ?? 1) + singles;
  if (units > MAX_QUANTITY) throw Errors.unprocessable('The quantity is too large', { max: MAX_QUANTITY, requested: units });
  return { units, unitsPerScan, barcode };
}

/**
 * UNDO check: `undoOf` is the `clientOpId` of an earlier ADD/REMOVE. It must be THIS worker's, on THIS product, the exact opposite
 * amount (`qtyDelta` is the new operation's signed change) and not undone before. Returns the original audit event id, which the
 * new event stores as `meta.undoOf`. The negative-quantity guard of the normal ADD/REMOVE statement still applies: if somebody
 * else changed the quantity meanwhile so that the reversal would go below zero, it is refused (422 NEGATIVE_QUANTITY).
 */
async function verifyUndo(tx: Tx, actor: Actor, productId: string, undoOf: string, qtyDelta: number): Promise<string> {
  const row = await tx.processedOperation.findUnique({ where: { clientOpId: undoOf } });
  let event: { id?: string; productId?: string | null; action?: string; qtyDelta?: number | null } | undefined;
  if (row && row.responseJson !== '') {
    try {
      const stored = JSON.parse(row.responseJson) as { scope?: string; body?: { event?: typeof event } };
      if (stored.scope === 'product.quantity') event = stored.body?.event;
    } catch {
      event = undefined;
    }
  }
  if (!row || !event?.id) throw Errors.unprocessable('There is no earlier count to undo', { reason: 'UNDO_NOT_FOUND' });
  if (row.userId !== actor.userId) throw Errors.forbidden('Only your own count can be undone');
  const reversible = event.action === 'QTY_ADD' || event.action === 'QTY_REMOVE';
  if (event.productId !== productId || !reversible || event.qtyDelta !== -qtyDelta) {
    throw Errors.unprocessable('An undo must be the exact opposite of the count it reverses', { reason: 'UNDO_MISMATCH' });
  }
  const again = await tx.auditEvent.findFirst({
    where: { action: { in: ['QTY_ADD', 'QTY_REMOVE'] }, meta: { contains: `"undoOf":"${event.id}"` } },
    select: { id: true },
  });
  if (again) throw Errors.conflict('This count was already undone', { reason: 'UNDO_ALREADY' });
  return event.id;
}

/**
 * ADD / REMOVE / SET / CORRECT on a product's quantity.
 *
 * - ADD/REMOVE: ONE atomic statement `UPDATE ... SET quantity = quantity + ?, version = version + 1
 *   WHERE id = ? AND quantity + ? >= 0` in the same transaction as the audit insert. There is no
 *   read-modify-write, so concurrent +5 and +3 on 10 always end at 18. 0 rows changed → 422
 *   NEGATIVE_QUANTITY (unless the `inventory.allowNegative` setting is on).
 * - SET/CORRECT: need `expectedVersion`; a stale one is 409 VERSION_CONFLICT with the current
 *   product and who changed it, so the UI can ask "still set it to Z?".
 * - Every call needs a `clientOpId`; a retry returns the first result (`replayed: true`).
 */
export async function applyQuantityOperation(
  ctx: AppContext,
  actor: Actor,
  productId: string,
  input: QuantityOperationInput,
) {
  const outcome = await runIdempotent<QuantityOperationResponse>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: 'product.quantity', target: productId, body: input },
    async (tx, after) => {
      // The idempotency marker (first statement) already holds the write lock, so everything below is consistent.
      const allowNegative = await getSetting(tx, 'inventory.allowNegative');
      const product = await loadProduct(tx, productId);
      await requireActiveSession(tx, product.countSessionId);
      const resolved = resolveUnits(product, input);
      const updatedAt = toDbDateTime(ctx.now());

      let qtyDelta: number;
      let action: AuditAction;
      let undoEventId: string | null = null;

      if (input.op === 'SET' || input.op === 'CORRECT') {
        if (input.expectedVersion !== product.version) {
          throw await versionConflict(tx, product, 'The quantity was changed by someone else');
        }
        const target = resolved.units;
        if (target < 0 && !allowNegative) {
          const details: NegativeQuantityDetails = { current: toProductDto(product), attemptedQuantity: target };
          throw Errors.negativeQuantity(details);
        }
        if (target > MAX_QUANTITY || target < -MAX_QUANTITY) {
          throw Errors.unprocessable('The quantity is out of range', { max: MAX_QUANTITY, requested: target });
        }
        qtyDelta = target - product.quantity;
        action = input.op === 'SET' ? 'QTY_SET' : 'QTY_CORRECTION';
        const affected = await tx.$executeRaw`
          UPDATE "Product"
          SET "quantity" = ${target}, "version" = "version" + 1,
              "updatedAt" = ${updatedAt}, "updatedById" = ${actor.userId}
          WHERE "id" = ${productId} AND "version" = ${input.expectedVersion}`;
        if (affected === 0) throw await versionConflict(tx, product, 'The quantity was changed by someone else');
      } else {
        if (resolved.units < 1) throw Errors.unprocessable('The amount must be at least 1');
        qtyDelta = input.op === 'ADD' ? resolved.units : -resolved.units;
        action = input.op === 'ADD' ? 'QTY_ADD' : 'QTY_REMOVE';
        if (input.undoOf !== undefined) undoEventId = await verifyUndo(tx, actor, productId, input.undoOf, qtyDelta);
        // One atomic statement; the WHERE clause is the guard: the result must stay inside [lower, MAX_QUANTITY].
        const lower = allowNegative ? -MAX_QUANTITY : 0;
        const affected = await tx.$executeRaw`
          UPDATE "Product"
          SET "quantity" = "quantity" + ${qtyDelta}, "version" = "version" + 1,
              "updatedAt" = ${updatedAt}, "updatedById" = ${actor.userId}
          WHERE "id" = ${productId}
            AND "quantity" + ${qtyDelta} >= ${lower}
            AND "quantity" + ${qtyDelta} <= ${MAX_QUANTITY}`;
        if (affected === 0) {
          const attempted = product.quantity + qtyDelta;
          if (attempted > MAX_QUANTITY) {
            throw Errors.unprocessable('The quantity limit would be exceeded', {
              current: toProductDto(product),
              attemptedQuantity: attempted,
              max: MAX_QUANTITY,
            });
          }
          const details: NegativeQuantityDetails = { current: toProductDto(product), attemptedQuantity: attempted };
          throw Errors.negativeQuantity(details);
        }
      }

      const updated = await loadProduct(tx, productId);
      const dto = toProductDto(updated);
      emitUpdated(ctx, after, dto);
      const event = await auditService.record(
        tx,
        {
          operationId: newOperationId(),
          actor,
          action,
          countSessionId: product.countSessionId,
          productId,
          productName: updated.name,
          barcode: resolved.barcode,
          method: input.method,
          qtyBefore: updated.quantity - qtyDelta,
          qtyDelta,
          qtyAfter: updated.quantity,
          unitsPerScan: resolved.unitsPerScan,
          reason: input.reason ?? null,
          meta: {
            op: input.op,
            ...('packs' in input && input.packs !== undefined ? { packs: input.packs } : {}),
            ...('singles' in input && input.singles !== undefined ? { singles: input.singles } : {}),
            ...countedAtMeta(ctx.now(), 'countedAt' in input ? input.countedAt : undefined),
            // An undo is an ordinary opposite event that points at the one it reverses (analytics net out by themselves).
            ...(undoEventId !== null ? { undoOf: undoEventId } : {}),
          },
        },
        { after, realtime: ctx.realtime },
      );

      return { status: 200, body: { product: dto, event, qtyDelta } };
    },
  );
  return replay(outcome);
}

/** Everything other modules need, e.g. `productsService.findByBarcode` from the scan module. */
export const productsService = {
  getProduct,
  findByBarcode,
  listProducts,
  snapshotActive,
  createProduct,
  updateProduct,
  addPackLink,
  removePackLink,
  applyQuantityOperation,
};
