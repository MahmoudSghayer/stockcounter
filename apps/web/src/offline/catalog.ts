import { barcodeVariants, normalizeGtin } from '@stockcounter/shared';
import type { ProductDto, ProductLookupResponse } from '@stockcounter/shared';

/**
 * The phone's in-memory index over its local copy of the ACTIVE session's products: barcode → product, resolved with the
 * same GS1 forms the server tries (EAN-13 / UPC-A / EAN-8 / GTIN-14), so a barcode that is known online is known offline.
 */
export class Catalog {
  private readonly byId = new Map<string, ProductDto>();
  private readonly byBarcode = new Map<string, { productId: string; unitsPerScan: number; barcode: string }>();

  constructor(products: readonly ProductDto[] = []) {
    for (const product of products) this.put(product);
  }

  get size(): number {
    return this.byId.size;
  }

  get(id: string): ProductDto | undefined {
    return this.byId.get(id);
  }

  /** Adds or replaces a product, never with an older version. */
  put(product: ProductDto): void {
    const existing = this.byId.get(product.id);
    if (existing) {
      if (existing.version > product.version) return;
      for (const link of existing.barcodes) this.byBarcode.delete(link.barcode);
    }
    this.byId.set(product.id, product);
    for (const link of product.barcodes) {
      this.byBarcode.set(link.barcode, { productId: product.id, unitsPerScan: link.unitsPerScan, barcode: link.barcode });
    }
  }

  /** The product a scanned barcode belongs to (any of its GS1 forms), or null. */
  lookup(barcode: string): ProductLookupResponse | null {
    for (const form of barcodeVariants(barcode, normalizeGtin)) {
      const link = this.byBarcode.get(form);
      const product = link ? this.byId.get(link.productId) : undefined;
      if (link && product) return { product, unitsPerScan: link.unitsPerScan, matchedBarcode: link.barcode };
    }
    return null;
  }
}
