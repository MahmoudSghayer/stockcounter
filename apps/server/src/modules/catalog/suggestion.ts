import { barcodeVariants, normalizeGtin } from '@stockcounter/shared';
import type { CatalogSuggestion } from '@stockcounter/shared';
import type { Db } from '../../db/types.js';

/**
 * The shop's catalog entry behind a scanned barcode, for the count-day new-product form (name, unit and price already
 * chosen by the shop: the worker only confirms). Its own file so the scan module can import it without a cycle.
 */
export async function catalogSuggestion(db: Db, rawBarcode: string): Promise<CatalogSuggestion | null> {
  const row = await db.catalogItem.findFirst({
    where: { barcode: { in: barcodeVariants(rawBarcode, normalizeGtin) } },
    select: { barcode: true, name: true, unitLabel: true, priceAgorot: true },
  });
  return row ?? null;
}
