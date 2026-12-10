import { QTY_ACTIONS } from '@stockcounter/shared';
import type {
  DoubleCountItem,
  DoubleCountsResponse,
  ReviewDoubleCountInput,
  ReviewDoubleCountResponse,
  WorkerCountDto,
  WorkerCountsByProduct,
} from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { runIdempotent } from '../../db/idempotency.js';
import type { Db } from '../../db/types.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';

const byQuantityThenName = (a: WorkerCountDto, b: WorkerCountDto): number =>
  b.quantity - a.quantity || a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId);

/**
 * Per-worker counts. A worker's quantity for a product is the sum of THEIR OWN `qtyDelta` of the QTY_* events in the
 * session (the count book's definition); a worker whose net is 0 is left out. Excel-import quantities are a stock
 * figure, not a worker's count, so they are not part of it. One grouped read, no row per event.
 * `productId` narrows it to one product (the scan answer); without it every product of the session is answered.
 */
export async function workerCounts(db: Db, countSessionId: string, productId?: string): Promise<WorkerCountsByProduct> {
  const groups = await db.auditEvent.groupBy({
    by: ['productId', 'userId'],
    where: {
      countSessionId,
      action: { in: [...QTY_ACTIONS] },
      qtyDelta: { not: null },
      productId: productId ?? { not: null },
    },
    _sum: { qtyDelta: true },
    _max: { createdAt: true },
  });
  const nonZero = groups.filter((g) => g.productId !== null && (g._sum.qtyDelta ?? 0) !== 0);
  if (nonZero.length === 0) return {};

  const users = await db.user.findMany({
    where: { id: { in: [...new Set(nonZero.map((g) => g.userId))] } },
    select: { id: true, displayName: true, username: true },
  });
  const nameOf = new Map(users.map((u) => [u.id, u.displayName || u.username] as const));

  const byProduct: WorkerCountsByProduct = {};
  for (const g of nonZero) {
    const list = (byProduct[g.productId as string] ??= []);
    list.push({
      userId: g.userId,
      name: nameOf.get(g.userId) ?? '',
      quantity: g._sum.qtyDelta ?? 0,
      lastAt: (g._max.createdAt ?? new Date(0)).toISOString(),
    });
  }
  for (const list of Object.values(byProduct)) list.sort(byQuantityThenName);
  return byProduct;
}

/** A product counts as "counted by more than one worker" when two or more workers each have a POSITIVE count of it. */
export function isDoubleCounted(workers: readonly WorkerCountDto[]): boolean {
  return workers.filter((w) => w.quantity > 0).length >= 2;
}

interface ReviewState {
  reviewed: boolean;
  byName: string;
  at: Date;
}

/** `{"reviewed":true}` as stored in the audit row's `newValue`. */
function isReviewedValue(text: string | null): boolean {
  try {
    return (JSON.parse(text ?? 'null') as { reviewed?: unknown } | null)?.reviewed === true;
  } catch {
    return false;
  }
}

/** The review state of every product of a session: the newest DOUBLE_COUNT_REVIEWED event of a product decides. */
async function reviewStates(db: Db, countSessionId: string): Promise<Map<string, ReviewState>> {
  const events = await db.auditEvent.findMany({
    where: { countSessionId, action: 'DOUBLE_COUNT_REVIEWED', productId: { not: null } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { productId: true, createdAt: true, displayName: true, newValue: true },
  });
  const states = new Map<string, ReviewState>();
  for (const event of events) {
    states.set(event.productId as string, { reviewed: isReviewedValue(event.newValue), byName: event.displayName, at: event.createdAt });
  }
  return states;
}

/** `GET /api/count-sessions/:id/double-counts`: the products two or more workers counted, newest count first. */
export async function listDoubleCounts(ctx: AppContext, countSessionId: string): Promise<DoubleCountsResponse> {
  const session = await ctx.prisma.countSession.findFirst({ where: { id: countSessionId, deletedAt: null }, select: { id: true } });
  if (!session) throw Errors.notFound('Inventory session');

  const counts = await workerCounts(ctx.prisma, countSessionId);
  const candidates = Object.entries(counts).filter(([, workers]) => isDoubleCounted(workers));
  if (candidates.length === 0) return { items: [], pendingCount: 0 };

  const [products, states] = await Promise.all([
    ctx.prisma.product.findMany({
      where: { countSessionId, id: { in: candidates.map(([id]) => id) } },
      select: { id: true, name: true, primaryBarcode: true, unitLabel: true },
    }),
    reviewStates(ctx.prisma, countSessionId),
  ]);
  const productById = new Map(products.map((p) => [p.id, p] as const));

  const items: DoubleCountItem[] = [];
  for (const [productId, workers] of candidates) {
    const product = productById.get(productId);
    if (!product) continue;
    const state = states.get(productId);
    items.push({
      productId,
      name: product.name,
      barcode: product.primaryBarcode,
      unitLabel: product.unitLabel,
      workers,
      total: workers.reduce((sum, w) => sum + w.quantity, 0),
      lastCountedAt: workers.reduce((latest, w) => (w.lastAt > latest ? w.lastAt : latest), ''),
      reviewed: state?.reviewed ?? false,
      reviewedByName: state?.reviewed ? state.byName : null,
      reviewedAt: state?.reviewed ? state.at.toISOString() : null,
    });
  }
  items.sort((a, b) => b.lastCountedAt.localeCompare(a.lastCountedAt) || a.name.localeCompare(b.name));
  return { items, pendingCount: items.filter((i) => !i.reviewed).length };
}

/**
 * `POST /api/count-sessions/:id/double-counts/:productId/review`: mark a product reviewed (or take the mark away). Writes ONE
 * audit event (DOUBLE_COUNT_REVIEWED) and changes nothing else: never a quantity. A product that is not (or no longer)
 * counted by more than one worker cannot be reviewed.
 */
export async function reviewDoubleCount(
  ctx: AppContext,
  actor: Actor,
  countSessionId: string,
  productId: string,
  input: ReviewDoubleCountInput,
): Promise<{ result: ReviewDoubleCountResponse; replayed: boolean }> {
  const outcome = await runIdempotent<ReviewDoubleCountResponse>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: 'session.doubleCountReview', target: `${countSessionId}:${productId}`, body: input },
    async (tx, after) => {
      const session = await tx.countSession.findFirst({ where: { id: countSessionId, deletedAt: null }, select: { id: true } });
      const product = session
        ? await tx.product.findFirst({ where: { id: productId, countSessionId }, select: { id: true, name: true, primaryBarcode: true } })
        : null;
      if (!session || !product) throw Errors.notFound('Product');
      const workers = (await workerCounts(tx, countSessionId, productId))[productId] ?? [];
      if (!isDoubleCounted(workers)) throw Errors.conflict('This product was not counted by more than one worker', { productId });

      const previous = (await reviewStates(tx, countSessionId)).get(productId)?.reviewed ?? false;
      await auditService.record(
        tx,
        {
          operationId: newOperationId(),
          actor,
          action: 'DOUBLE_COUNT_REVIEWED',
          countSessionId,
          productId,
          productName: product.name,
          barcode: product.primaryBarcode,
          method: 'MANUAL',
          prevValue: { reviewed: previous },
          newValue: { reviewed: input.reviewed },
        },
        { after, realtime: ctx.realtime },
      );
      return { status: 200, body: { productId, reviewed: input.reviewed } };
    },
  );
  return { result: outcome.body, replayed: outcome.replayed };
}
