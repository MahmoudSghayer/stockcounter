import { analyticsFilterSchema } from '@stockcounter/shared';
import type { UserMetricsRow } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { resolveFilter } from '../analytics/filter.js';
import { getUserComparisonRows } from '../analytics/service.js';

/**
 * Per-user numbers for sheet 4 ("User Analytics") of the export.
 *
 * There is ONE definition of every metric: session C's analytics service (`docs/HANDOFF-C.md` section 2). This function asks it
 * for the user comparison of ONE inventory session, so the sheet and the Analytics page ("Compare users", filtered to that
 * session) show identical numbers by construction (`test/excel-analytics-parity.test.ts` checks it against the HTTP API):
 *   scans           = (operation, BARCODE_SCAN) rows
 *   unitsAdded      = sum of the positive qtyDelta of QTY_* events
 *   unitsRemoved    = sum of the negative qtyDelta of QTY_* events, shown as a positive number
 *   corrections     = (operation, QTY_CORRECTION) rows
 *   priceChanges    = (operation, PRICE_CHANGE) rows
 *   productsHandled = count of distinct productId
 *   totalActions    = count of distinct operations (one user operation is one action, however many audit rows it wrote)
 *
 * Only users with at least one event in the session get a row (the Analytics table lists every registered user, zeros
 * included; their numbers are the same, a sheet of 40 empty rows would be noise). Sorted like the Analytics table's default:
 * most actions first, then username.
 *
 * It reads through `ctx.prisma`, not through the export's read-only snapshot, so sheet 4 can include an event that was
 * committed a moment after the snapshot of sheets 1 to 3 was taken. Nothing is ever missing from a sheet or counted twice.
 */
export async function queryUserMetrics(ctx: AppContext, countSessionId: string): Promise<UserMetricsRow[]> {
  const filter = await resolveFilter(ctx, analyticsFilterSchema.parse({ countSessionId }));
  const { rows } = await getUserComparisonRows(ctx, filter, 'totalActions', 'desc');
  return rows
    .filter(({ metrics }) => metrics.totalEvents > 0)
    .map(({ user, metrics }) => ({
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      scans: metrics.scans,
      productsHandled: metrics.productsHandled,
      unitsAdded: metrics.unitsAdded,
      unitsRemoved: metrics.unitsRemoved,
      corrections: metrics.corrections,
      priceChanges: metrics.priceChanges,
      totalActions: metrics.totalActions,
    }));
}
