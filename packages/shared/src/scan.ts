import { z } from 'zod';
import { clientOpIdSchema } from './common.js';
import type { WorkerCountDto } from './double-count.js';
import { barcodeSchema, countedAtSchema } from './products.js';
import type { ProductDto, ProductKind } from './products.js';
import type { ReferenceHit } from './reference.js';
import type { CatalogSuggestion } from './catalog.js';

/**
 * OWNED BY WAVE 2 / SESSION A (Scanner + AI): scan request/response contract for `POST /api/scan`
 * and the helpers the scanner page and the server share.
 */

/** How a barcode reached the app. Recorded on the BARCODE_SCAN audit row. */
export const SCAN_METHODS = ['CAMERA', 'MANUAL'] as const;
export type ScanMethod = (typeof SCAN_METHODS)[number];

/** Symbologies the camera decodes (names follow the W3C Barcode Detection API). */
export const SCAN_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf'] as const;
export type ScanFormat = (typeof SCAN_FORMATS)[number];

/** The same code is ignored for this long after it was accepted (a camera sees one label for many frames). */
export const SCAN_COOLDOWN_MS = 2500;

/** Port of the plain-HTTP helper that serves the certificate page (see `docs/PHONE-SETUP.md`). */
export const DEFAULT_CERT_HELPER_PORT = 8080;

export const scanRequestSchema = z.object({
  /** Idempotency key: a retried request (flaky Wi-Fi) is logged once. */
  clientOpId: clientOpIdSchema,
  barcode: barcodeSchema,
  method: z.enum(SCAN_METHODS).default('CAMERA'),
  /** Symbology reported by the decoder (informational: kept in the audit row's meta). */
  format: z.enum(SCAN_FORMATS).optional(),
  /** When the phone read the code (a scan that waited offline keeps its real time: stored in the event's `meta.countedAt`). */
  countedAt: countedAtSchema.optional(),
});
export type ScanRequest = z.input<typeof scanRequestSchema>;

/** A pack link the earlier product had. */
export interface HistoryPackLink {
  barcode: string;
  unitsPerScan: number;
  label: string | null;
}

/**
 * The latest product with this barcode in an EARLIER session (owner's own data, so its price may prefill the form).
 * `unitsPerScan > 1` means the scanned barcode was a linked pack of that product.
 */
export interface HistorySuggestion {
  productId: string;
  countSessionId: string;
  sessionName: string;
  /** When that session was created (ISO). */
  sessionDate: string;
  name: string;
  unitPriceAgorot: number;
  kind: ProductKind;
  packSize: number | null;
  /** The old product's own barcode. */
  primaryBarcode: string;
  /** Role of the scanned barcode in the old product: 1 = its own barcode, N = a linked pack of N units. */
  unitsPerScan: number;
  packLabel: string | null;
  /** The old product's other pack links (information). */
  otherPackLinks: HistoryPackLink[];
  /** For a scanned PACK link: that product's unit barcode already exists in the CURRENT session, so the scan can be linked to it. */
  currentSessionProduct: ProductDto | null;
}

/** Why `reference` may be empty. */
export const REFERENCE_STATUSES = ['OK', 'SKIPPED', 'TIMEOUT', 'ERROR'] as const;
export type ReferenceStatus = (typeof REFERENCE_STATUSES)[number];

export interface ScanSuggestions {
  /** Step 2 of the lookup order (past sessions). */
  history: HistorySuggestion | null;
  /**
   * The shop's own catalog entry for this barcode (name, unit and price the shop already chose). The new-product form opens
   * prefilled from it, so the worker only confirms. Null when the catalog does not have the barcode.
   */
  catalog?: CatalogSuggestion | null;
  /** Steps 3-5: local reference table, live BarcodeOfIsrael, live WizStore. Suggestions only; the retail price is a hint. */
  reference: ReferenceHit[];
  /** SKIPPED = the barcode is not a valid GTIN (shop-internal code), so nothing was looked up. */
  referenceStatus: ReferenceStatus;
}

export interface ScanFoundResponse {
  status: 'FOUND';
  /** The barcode exactly as scanned. */
  barcode: string;
  product: ProductDto;
  /** 1 = the product's own barcode, N = a linked pack (then send `packs`, never `amount`). */
  unitsPerScan: number;
  /** The product's stored barcode that matched (can differ in form from `barcode`, e.g. EAN-13 vs UPC-A). */
  matchedBarcode: string;
  /** The BARCODE_SCAN audit event. */
  eventId: string;
  /** Every worker's own count of this product in the active session (the double-count note). Absent from an older server. */
  workerCounts?: WorkerCountDto[];
  replayed?: boolean;
}

export interface ScanUnknownResponse {
  status: 'UNKNOWN';
  barcode: string;
  /** Normalized GTIN (13/14 digits) or null for an internal / invalid code. */
  gtin: string | null;
  suggestions: ScanSuggestions;
  eventId: string;
  replayed?: boolean;
}

export type ScanResponse = ScanFoundResponse | ScanUnknownResponse;

// --- barcode rules shared by the page and the server -------------------------------------------------------------

/** Formats whose digits carry a GS1 check digit that must be valid. */
const GS1_FORMATS: ReadonlySet<string> = new Set<ScanFormat>(['ean_13', 'ean_8', 'upc_a', 'upc_e']);

/** True for a camera read that is a valid GS1 number, or a non-GS1 symbology (Code 128/39 are free text). */
export function isPlausibleScan(format: string | undefined, text: string, isValidGtin: (raw: string) => boolean): boolean {
  if (text.trim() === '') return false;
  if (format !== undefined && GS1_FORMATS.has(format)) return isValidGtin(text);
  // ITF is mostly the 14-digit shipping GTIN: validate that length, accept other lengths as free numeric text.
  if (format === 'itf' && /^\d{14}$/.test(text)) return isValidGtin(text);
  return true;
}

/** Every barcode form the same product may have been stored under (raw first, then the GS1 forms). */
export function barcodeVariants(raw: string, normalizeGtin: (raw: string) => string | null): string[] {
  const out = new Set<string>([raw]);
  const gtin = normalizeGtin(raw);
  if (gtin !== null) {
    out.add(gtin); // 13 (or 14) digits
    if (gtin.length === 13 && gtin.startsWith('0')) out.add(gtin.slice(1)); // 12-digit UPC-A
    if (gtin.length === 13 && gtin.startsWith('00000')) out.add(gtin.slice(5)); // 8-digit EAN-8
  }
  return [...out];
}
