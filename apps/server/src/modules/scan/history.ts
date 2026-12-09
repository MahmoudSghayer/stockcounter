import { barcodeVariants, normalizeGtin } from '@stockcounter/shared';
import type { HistorySuggestion, ProductKind } from '@stockcounter/shared';
import type { Db } from '../../db/types.js';
import { productsService } from '../products/service.js';

/**
 * Step 2 of the lookup order: the latest product with this barcode in an EARLIER session.
 * `variants` are all stored forms of the scanned code (see `barcodeVariants`). The match can be the old product's
 * own barcode (`unitsPerScan` 1) or one of its linked pack barcodes (`unitsPerScan` > 1); for a pack link we also
 * report whether that product's unit barcode already exists in the CURRENT session, so the UI can link the pack to it.
 */
export async function findHistorySuggestion(
  db: Db,
  variants: string[],
  currentSessionId: string,
): Promise<HistorySuggestion | null> {
  const rows = await db.productBarcode.findMany({
    // A session in the trash is never a source of suggestions.
    where: { barcode: { in: variants }, countSessionId: { not: currentSessionId }, countSession: { deletedAt: null } },
    include: {
      product: { include: { barcodes: true } },
      countSession: { select: { id: true, name: true, createdAt: true } },
    },
    take: 50,
  });
  if (rows.length === 0) return null;

  // Latest session first; within it prefer the form the user actually scanned (variants are ordered), then the freshest product.
  rows.sort(
    (a, b) =>
      b.countSession.createdAt.getTime() - a.countSession.createdAt.getTime() ||
      variants.indexOf(a.barcode) - variants.indexOf(b.barcode) ||
      b.product.updatedAt.getTime() - a.product.updatedAt.getTime(),
  );
  const best = rows[0];
  if (!best) return null;
  const { product } = best;

  let currentSessionProduct = null;
  if (best.unitsPerScan > 1) {
    for (const form of barcodeVariants(product.primaryBarcode, normalizeGtin)) {
      const found = await productsService.findByBarcode(db, form, currentSessionId);
      if (found && found.unitsPerScan === 1) {
        currentSessionProduct = found.product;
        break;
      }
    }
  }

  return {
    productId: product.id,
    countSessionId: best.countSession.id,
    sessionName: best.countSession.name,
    sessionDate: best.countSession.createdAt.toISOString(),
    name: product.name,
    unitPriceAgorot: product.unitPriceAgorot,
    kind: product.kind as ProductKind,
    packSize: product.packSize,
    primaryBarcode: product.primaryBarcode,
    unitsPerScan: best.unitsPerScan,
    packLabel: best.label,
    otherPackLinks: product.barcodes
      .filter((link) => link.id !== best.id && link.unitsPerScan > 1)
      .map((link) => ({ barcode: link.barcode, unitsPerScan: link.unitsPerScan, label: link.label })),
    currentSessionProduct,
  };
}
