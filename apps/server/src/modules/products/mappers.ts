import type { ProductBarcodeDto, ProductDto, ProductKind, ProductSource } from '@stockcounter/shared';
import type { Prisma } from '../../db/types.js';

export type ProductWithBarcodes = Prisma.ProductGetPayload<{ include: { barcodes: true } }>;
type BarcodeRow = Prisma.ProductBarcodeGetPayload<object>;

export function toProductBarcodeDto(row: BarcodeRow): ProductBarcodeDto {
  return { id: row.id, barcode: row.barcode, unitsPerScan: row.unitsPerScan, label: row.label };
}

/** The own barcode (unitsPerScan 1) first, then linked packs by size. */
function sortBarcodes(rows: BarcodeRow[]): BarcodeRow[] {
  return [...rows].sort((a, b) => a.unitsPerScan - b.unitsPerScan || a.barcode.localeCompare(b.barcode));
}

/** Server-computed DTO: `valueAgorot` = quantity × unitPriceAgorot (integers). */
export function toProductDto(row: ProductWithBarcodes): ProductDto {
  return {
    id: row.id,
    countSessionId: row.countSessionId,
    primaryBarcode: row.primaryBarcode,
    name: row.name,
    unitPriceAgorot: row.unitPriceAgorot,
    quantity: row.quantity,
    valueAgorot: row.quantity * row.unitPriceAgorot,
    kind: row.kind as ProductKind,
    packSize: row.packSize,
    unitLabel: row.unitLabel,
    version: row.version,
    source: row.source as ProductSource,
    createdAt: row.createdAt.toISOString(),
    createdById: row.createdById,
    updatedAt: row.updatedAt.toISOString(),
    updatedById: row.updatedById,
    barcodes: sortBarcodes(row.barcodes).map(toProductBarcodeDto),
  };
}
