import { barcodeVariants, normalizeGtin, phoneticKeys, phoneticQueryKeys, soundsLike } from '@stockcounter/shared';
import type { ProductDto, ProductLookupResponse } from '@stockcounter/shared';

/** Lower-case words of a name without accents, niqqud or tashkeel ("Rámbo" = "rambo"); digits stay words of their own. */
export function nameTokens(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

const MATCH_SCORE = { exact: 100, prefix: 80, words: 65, contains: 50, sound: 35, barcode: 40 } as const;

interface TypedName {
  raw: string;
  tokens: string[];
  joined: string;
  keys: string[];
  digits: boolean;
}

function typedName(text: string): TypedName {
  const raw = text.trim();
  const tokens = nameTokens(raw);
  return { raw, tokens, joined: tokens.join(' '), keys: phoneticQueryKeys(raw), digits: /^\d+$/.test(raw) };
}

/** How well the typed text matches a product (higher is better); 0 = not at all. The same ideas as the server's name suggestions. */
function matchScore(typed: TypedName, product: ProductDto): number {
  const tokens = nameTokens(product.name);
  const joined = tokens.join(' ');
  if (typed.tokens.length > 0 && tokens.length > 0) {
    if (joined === typed.joined) return MATCH_SCORE.exact;
    if (joined.startsWith(typed.joined)) return MATCH_SCORE.prefix;
    if (typed.tokens.every((token) => tokens.some((candidate) => candidate.startsWith(token)))) return MATCH_SCORE.words;
    if (typed.joined.length >= 3 && joined.includes(typed.joined)) return MATCH_SCORE.contains;
  }
  if (soundsLike(typed.keys, phoneticKeys(product.name))) return MATCH_SCORE.sound;
  if (typed.digits && product.barcodes.some((link) => link.barcode.includes(typed.raw))) return MATCH_SCORE.barcode;
  return 0;
}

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

  /**
   * Products whose name matches the typed text, best first: the same spelling, or the same SOUND in another script
   * (rambo = ראמבו = رامبو); digits also match inside a barcode. Used by the scanner's name search, online and offline.
   */
  search(text: string, limit = 20): ProductDto[] {
    const typed = typedName(text);
    if (typed.tokens.length === 0 && typed.keys.length === 0) return [];
    const scored: Array<{ product: ProductDto; score: number }> = [];
    for (const product of this.byId.values()) {
      const score = matchScore(typed, product);
      if (score > 0) scored.push({ product, score });
    }
    scored.sort((a, b) => b.score - a.score || a.product.name.length - b.product.name.length || a.product.name.localeCompare(b.product.name));
    return scored.slice(0, limit).map((entry) => entry.product);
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
