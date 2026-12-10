import type { ReferenceHit } from '@stockcounter/shared';

/**
 * FROZEN INTERFACE between the scanner (session A) / inventory UI (B) and the reference-data
 * implementation (session E). A and B call `ctx.reference`; E replaces the stub below in `server.ts`
 * (and `createTestApp({ reference })` for tests) without changing these signatures.
 *
 * Lookup order across the whole app for an unknown barcode (owner amendment 2026-12-07):
 *   current session → past sessions (A, history suggestion) → LOCAL reference table (this interface)
 *   → live BarcodeOfIsrael API → live WizStore API (only if a key is set) → Ollama photo → manual.
 * This interface covers the three reference steps (local table, then the live sources).
 *
 * Contract:
 * - Every hit is source-tagged (`source`, `attribution`, `live`). Local-table hits have `live: false`,
 *   live API hits `live: true`. WizStore hits are NEVER written to the table (24 h cache at most, in memory).
 * - Hits are SUGGESTIONS. `retailPriceAgorot` is a hint only: never prefill an inventory unit price with it.
 * - "Not found" is an empty array, never an error. A failing, offline or disabled live source is skipped.
 * - Live sources run only after the local table missed for that GTIN, with their own rate limits and timeouts.
 */
export interface ReferenceLookup {
  /**
   * Suggestions for one barcode. `gtin` MUST already be normalized (`normalizeGtin` from @stockcounter/shared).
   * Local table first, then the enabled live sources (BarcodeOfIsrael, then WizStore). Best first.
   */
  lookupBarcode(gtin: string): Promise<ReferenceHit[]>;

  /** Name search (Hebrew or English) over the LOCAL table only, best first, at most `limit` hits. No live calls. */
  searchByName(text: string, limit: number): Promise<ReferenceHit[]>;

  /**
   * Optional: "sounds like" name search across Latin, Hebrew and Arabic spellings (rambo = ראמבו = رامبو), over the LOCAL table
   * only, best first, at most `limit` hits. Rows the background indexer has not reached yet are not found by sound.
   */
  searchByPhonetic?(text: string, limit: number): Promise<ReferenceHit[]>;

  /**
   * Optional: the team gave, changed or removed the name behind these barcodes. Call it after the change is
   * committed; it works in the background and never throws.
   */
  learn?(barcodes: readonly string[]): void;
}

/** Placeholder until session E ships: finds nothing, calls nothing. */
export function createStubReferenceLookup(): ReferenceLookup {
  return {
    lookupBarcode: () => Promise.resolve([]),
    searchByName: () => Promise.resolve([]),
  };
}
