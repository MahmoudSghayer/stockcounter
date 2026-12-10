import { barcodeVariants, normalizeGtin, referenceHitSchema } from '@stockcounter/shared';
import type {
  ProductLookupResponse,
  ReferenceHit,
  ReferenceStatus,
  ScanRequest,
  ScanResponse,
} from '@stockcounter/shared';
import type { z } from 'zod';
import type { scanRequestSchema } from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { runIdempotent } from '../../db/idempotency.js';
import { countedAtMeta } from '../audit/counted-at.js';
import { auditService } from '../audit/service.js';
import { catalogSuggestion } from '../catalog/suggestion.js';
import { workerCounts } from '../count-sessions/double-count.js';
import { requireActiveSession } from '../count-sessions/service.js';
import { productsService } from '../products/service.js';
import { findHistorySuggestion } from './history.js';

/** Live reference sources have their own timeouts; the scan never waits longer than this for all of them together. */
export const scanTuning = { referenceTimeoutMs: 8000 };

type ScanInput = z.output<typeof scanRequestSchema>;

/** What the transaction stores under the `clientOpId`; the full answer is rebuilt from fresh reads each time. */
interface ScanMarker {
  result: 'FOUND' | 'UNKNOWN';
  eventId: string;
  countSessionId: string;
  productId: string | null;
  matchedBarcode: string | null;
  unitsPerScan: number | null;
}

export async function lookupReference(
  ctx: AppContext,
  gtin: string | null,
): Promise<{ hits: ReferenceHit[]; status: ReferenceStatus }> {
  if (gtin === null) return { hits: [], status: 'SKIPPED' };
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      ctx.reference.lookupBarcode(gtin),
      new Promise<'TIMEOUT'>((resolve) => {
        timer = setTimeout(() => resolve('TIMEOUT'), scanTuning.referenceTimeoutMs);
      }),
    ]);
    if (outcome === 'TIMEOUT') return { hits: [], status: 'TIMEOUT' };
    // Re-validate: a source adapter can never leak extra fields to the browser.
    const hits = outcome.flatMap((hit) => {
      const parsed = referenceHitSchema.safeParse(hit);
      return parsed.success ? [parsed.data] : [];
    });
    return { hits, status: 'OK' };
  } catch {
    return { hits: [], status: 'ERROR' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `POST /api/scan`: log the scan and resolve it.
 *   FOUND   the barcode (in any of its GS1 forms) belongs to a product of the ACTIVE session: product + multiplier.
 *   UNKNOWN suggestions for the new-product form: history (earlier sessions), then reference data (local table and
 *           live sources). A FOUND scan never changes a quantity: the action sheet does that.
 * The BARCODE_SCAN event is written in ONE transaction with the idempotency marker, so a retried request logs once.
 * The slow lookups (reference sources) run AFTER that transaction commits.
 */
export async function scan(ctx: AppContext, actor: Actor, input: ScanInput): Promise<ScanResponse> {
  const variants = barcodeVariants(input.barcode, normalizeGtin);

  const outcome = await runIdempotent<ScanMarker>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: 'scan.barcode', body: input },
    async (tx, after) => {
      const session = await requireActiveSession(tx);
      let found: ProductLookupResponse | null = null;
      for (const form of variants) {
        found = await productsService.findByBarcode(tx, form, session.id);
        if (found) break;
      }
      const event = await auditService.record(
        tx,
        {
          operationId: newOperationId(),
          actor,
          action: 'BARCODE_SCAN',
          countSessionId: session.id,
          productId: found?.product.id ?? null,
          productName: found?.product.name ?? null,
          barcode: input.barcode,
          method: input.method,
          unitsPerScan: found?.unitsPerScan ?? null,
          meta: {
            result: found ? 'FOUND' : 'UNKNOWN',
            ...(input.format ? { format: input.format } : {}),
            ...(found ? { matchedBarcode: found.matchedBarcode } : {}),
            ...countedAtMeta(ctx.now(), input.countedAt),
          },
        },
        { after, realtime: ctx.realtime },
      );
      return {
        status: 200,
        body: {
          result: found ? 'FOUND' : 'UNKNOWN',
          eventId: event.id,
          countSessionId: session.id,
          productId: found?.product.id ?? null,
          matchedBarcode: found?.matchedBarcode ?? null,
          unitsPerScan: found?.unitsPerScan ?? null,
        },
      };
    },
  );
  const marker = outcome.body;
  const replayed = outcome.replayed ? { replayed: true } : {};

  if (marker.result === 'FOUND' && marker.productId && marker.matchedBarcode && marker.unitsPerScan) {
    // Fresh snapshot (a replay must not hand back an old quantity or version).
    const product = await productsService.getProduct(ctx.prisma, marker.productId);
    // Every worker's own count of it: the scanner's panel warns when somebody else counted it too.
    const counts = (await workerCounts(ctx.prisma, product.countSessionId, product.id))[product.id] ?? [];
    return {
      status: 'FOUND',
      barcode: input.barcode,
      product,
      unitsPerScan: marker.unitsPerScan,
      matchedBarcode: marker.matchedBarcode,
      eventId: marker.eventId,
      workerCounts: counts,
      ...replayed,
    };
  }

  const gtin = normalizeGtin(input.barcode);
  const history = await findHistorySuggestion(ctx.prisma, variants, marker.countSessionId);
  const reference = await lookupReference(ctx, gtin);
  // The shop's own catalog (name, unit and price it already chose): the new-product form opens prefilled from it.
  const catalog = await catalogSuggestion(ctx.prisma, input.barcode);
  return {
    status: 'UNKNOWN',
    barcode: input.barcode,
    gtin,
    suggestions: { history, catalog, reference: reference.hits, referenceStatus: reference.status },
    eventId: marker.eventId,
    ...replayed,
  };
}

export type { ScanRequest };
export const scanService = { scan };
