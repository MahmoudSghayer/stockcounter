import { z } from 'zod';
import type { SettingKey } from './settings.js';

/**
 * Barcode REFERENCE data contract (owner amendment 2026-12-07; see docs/ARCHITECTURE.md → Amendments).
 * OWNED BY WAVE 2 / SESSION E (Reference data): extend this file; do not rename what is here, session A
 * (scanner) and session B depend on `ReferenceHit`, `normalizeGtin` and `isValidGtin`.
 */

// --- GTIN helpers ---------------------------------------------------------

/** GS1 check digit for a number WITHOUT its check digit (weights 3,1,3,1… counted from the right). */
function gs1CheckDigit(body: string): number {
  let sum = 0;
  let weight = 3;
  for (let i = body.length - 1; i >= 0; i -= 1) {
    sum += Number(body[i]) * weight;
    weight = weight === 3 ? 1 : 3;
  }
  return (10 - (sum % 10)) % 10;
}

function hasValidCheckDigit(digits: string): boolean {
  return gs1CheckDigit(digits.slice(0, -1)) === Number(digits[digits.length - 1]);
}

/**
 * Expand an 8-digit UPC-E (number system 0 or 1 + 6 digits + check digit) to its 12-digit UPC-A.
 * Returns null when the number system is not 0/1. The check digit is the same in both forms.
 */
export function expandUpcE(upce: string): string | null {
  if (!/^[01]\d{7}$/.test(upce)) return null;
  const ns = upce[0]!;
  const [d1, d2, d3, d4, d5, d6] = upce.slice(1, 7).split('') as [string, string, string, string, string, string];
  const check = upce[7]!;
  let body: string;
  if (d6 === '0' || d6 === '1' || d6 === '2') body = `${d1}${d2}${d6}0000${d3}${d4}${d5}`;
  else if (d6 === '3') body = `${d1}${d2}${d3}00000${d4}${d5}`;
  else if (d6 === '4') body = `${d1}${d2}${d3}${d4}00000${d5}`;
  else body = `${d1}${d2}${d3}${d4}${d5}0000${d6}`;
  return `${ns}${body}${check}`;
}

/**
 * Normalize a scanned/typed/imported barcode to the canonical GTIN used as the lookup key:
 * - strips spaces and hyphens; digits only (anything else → null);
 * - EAN-8, UPC-A (12), EAN-13 → left-padded with zeros to **13 digits**;
 * - UPC-E (8 digits that are not a valid EAN-8 but expand to a valid UPC-A) → expanded, then 13 digits;
 * - GTIN-14 → its 13-digit form when the indicator digit is 0, otherwise kept as 14 digits;
 * - the GS1 check digit MUST be valid (internal shop codes and mistyped numbers → null).
 * The same product therefore has the same key whatever symbology it was scanned in.
 */
export function normalizeGtin(raw: string): string | null {
  const digits = raw.replace(/[\s-]/g, '');
  if (!/^\d+$/.test(digits)) return null;
  switch (digits.length) {
    case 8: {
      if (hasValidCheckDigit(digits)) return digits.padStart(13, '0'); // EAN-8
      const upcA = expandUpcE(digits);
      return upcA !== null && hasValidCheckDigit(upcA) ? upcA.padStart(13, '0') : null; // UPC-E
    }
    case 12:
    case 13:
      return hasValidCheckDigit(digits) ? digits.padStart(13, '0') : null;
    case 14:
      if (!hasValidCheckDigit(digits)) return null;
      return digits.startsWith('0') ? digits.slice(1) : digits;
    default:
      return null;
  }
}

/** True for a valid EAN-8, UPC-A, UPC-E, EAN-13 or GTIN-14 (check digit verified). */
export function isValidGtin(raw: string): boolean {
  return normalizeGtin(raw) !== null;
}

// --- sources --------------------------------------------------------------

/**
 * Sources whose records are stored in the local `BarcodeReference` table. The order is the order "sync everything"
 * runs them in and the order the Reference data page lists them: the team's own products first, the huge world food
 * dump last so that it never delays the others.
 * `LOCAL` is learned from the products the team creates in the app (no download).
 */
export const STORED_REFERENCE_SOURCES = [
  'LOCAL',
  'PRICE_FILE',
  'BARCODE_OF_ISRAEL',
  'OPEN_PRODUCTS_FACTS',
  'OPEN_BEAUTY_FACTS',
  'OPEN_PET_FOOD_FACTS',
  'OPEN_FOOD_FACTS',
  'GS1',
] as const;
export type StoredReferenceSource = (typeof STORED_REFERENCE_SOURCES)[number];
export const storedReferenceSourceSchema = z.enum(STORED_REFERENCE_SOURCES);

/**
 * Where a `ReferenceHit` can come from. `BARCODE_OF_ISRAEL` covers both its local export (live: false) and its
 * live API (live: true). `WIZSTORE` and `UPCITEMDB` are LIVE ONLY: nothing they return is ever stored.
 */
export const REFERENCE_HIT_SOURCES = [...STORED_REFERENCE_SOURCES, 'WIZSTORE', 'UPCITEMDB'] as const;
export type ReferenceHitSource = (typeof REFERENCE_HIT_SOURCES)[number];
export const referenceHitSourceSchema = z.enum(REFERENCE_HIT_SOURCES);

export interface ReferenceAttribution {
  label: string;
  url?: string;
}

/** Attribution to SHOW next to data from each source (ODbL for the Open * Facts databases and BarcodeOfIsrael; WizStore's terms). */
export const REFERENCE_ATTRIBUTIONS: Record<ReferenceHitSource, ReferenceAttribution> = {
  LOCAL: { label: 'מהמוצרים של הצוות / Learned from your team' },
  OPEN_PRODUCTS_FACTS: { label: 'Open Products Facts (ODbL)', url: 'https://world.openproductsfacts.org' },
  OPEN_BEAUTY_FACTS: { label: 'Open Beauty Facts (ODbL)', url: 'https://world.openbeautyfacts.org' },
  OPEN_PET_FOOD_FACTS: { label: 'Open Pet Food Facts (ODbL)', url: 'https://world.openpetfoodfacts.org' },
  UPCITEMDB: { label: 'UPCitemdb', url: 'https://www.upcitemdb.com' },
  PRICE_FILE: { label: 'מחירון שקוף - רשתות שיווק / Israeli price transparency files' },
  OPEN_FOOD_FACTS: { label: 'Open Food Facts (ODbL)', url: 'https://world.openfoodfacts.org' },
  BARCODE_OF_ISRAEL: { label: 'BarcodeOfIsrael', url: 'https://barcodeofisrael.co.il' },
  GS1: { label: 'GS1 Israel', url: 'https://www.gs1.org.il' },
  WIZSTORE: { label: 'מקור: WizStore', url: 'https://wizstore.co.il' },
};

/** The AppSetting key that switches each STORED source on or off (the owner's switch; `ReferenceSource.enabled` mirrors it). */
export const REFERENCE_SOURCE_ENABLED_KEYS = {
  LOCAL: 'reference.local.enabled',
  OPEN_PRODUCTS_FACTS: 'reference.openProductsFacts.enabled',
  OPEN_BEAUTY_FACTS: 'reference.openBeautyFacts.enabled',
  OPEN_PET_FOOD_FACTS: 'reference.openPetFoodFacts.enabled',
  PRICE_FILE: 'reference.priceFile.enabled',
  OPEN_FOOD_FACTS: 'reference.openFoodFacts.enabled',
  BARCODE_OF_ISRAEL: 'reference.barcodeOfIsrael.enabled',
  GS1: 'reference.gs1.enabled',
} as const satisfies Record<StoredReferenceSource, SettingKey>;

// --- lookup result --------------------------------------------------------

/** One suggestion from reference data. It is a SUGGESTION: never an inventory fact, and `retailPriceAgorot` is only a hint. */
export interface ReferenceHit {
  /** Normalized GTIN (see `normalizeGtin`). */
  gtin: string;
  source: ReferenceHitSource;
  /** Best available display name (Hebrew first, else English). */
  name: string;
  brand?: string;
  sizeText?: string;
  /** Shelf price hint in agorot. NEVER prefill an inventory unit price with it. */
  retailPriceAgorot?: number;
  chainName?: string;
  /** The shop's own unit of measure "1/N" (only LOCAL hits that come from the shop's catalog carry it). */
  unitLabel?: string;
  attribution: ReferenceAttribution;
  /** true = fetched from a live API just now, false = read from the local table. */
  live: boolean;
}

export const referenceAttributionSchema = z.object({ label: z.string().min(1), url: z.string().url().optional() });

export const referenceHitSchema = z.object({
  gtin: z.string().regex(/^\d{13,14}$/),
  source: referenceHitSourceSchema,
  name: z.string().min(1),
  brand: z.string().optional(),
  sizeText: z.string().optional(),
  retailPriceAgorot: z.number().int().min(0).optional(),
  chainName: z.string().optional(),
  unitLabel: z.string().optional(),
  attribution: referenceAttributionSchema,
  live: z.boolean(),
});

// --- API --------------------------------------------------------------------

/** GET /api/reference/lookup/:gtin (any logged-in user). `:gtin` may be any scanned barcode text; it is normalized server-side. */
export const referenceLookupParamsSchema = z.object({ gtin: z.string().trim().min(1).max(32) });

export interface ReferenceLookupResponse {
  /** The normalized GTIN that was looked up. */
  gtin: string;
  hits: ReferenceHit[];
}

/** GET /api/reference/search?q=&limit= (any logged-in user). */
export const referenceSearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(100),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
export type ReferenceSearchQuery = z.infer<typeof referenceSearchQuerySchema>;

export interface ReferenceSearchResponse {
  hits: ReferenceHit[];
}

/** Where a running sync is: it is queued behind another one, or listing/downloading/importing/finishing. */
export const REFERENCE_SYNC_PHASES = ['QUEUED', 'LISTING', 'DOWNLOADING', 'IMPORTING', 'FINALIZING'] as const;
export type ReferenceSyncPhase = (typeof REFERENCE_SYNC_PHASES)[number];

/** Live progress of a queued or running sync (kept in memory by the server; gone when the sync ends). */
export interface ReferenceSyncProgress {
  phase: ReferenceSyncPhase;
  /** Records read so far (items in the files, CSV rows, ...). */
  processed: number;
  /** Rows written to the local table so far. */
  imported: number;
  /** Expected number of units of work when the source knows it (e.g. files to download), else null. */
  total: number | null;
  /** A short, untranslated hint such as the file being read. */
  message: string | null;
  startedAt: string;
}

export interface ReferenceSourceDto {
  id: StoredReferenceSource;
  enabled: boolean;
  /** false for an adapter slot that cannot run yet (GS1 Israel: "not configured"). */
  configured: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastError: string | null;
  itemCount: number;
  meta: unknown;
  /** Set only while the source is queued or running. */
  progress: ReferenceSyncProgress | null;
  attribution: ReferenceAttribution;
}

/** GET /api/reference/sources (admin). */
export interface ReferenceSourcesResponse {
  sources: ReferenceSourceDto[];
}

/** GET /api/reference/status (admin). Never contains the WizStore API key, only whether one is configured. */
export interface ReferenceStatusResponse {
  sources: ReferenceSourceDto[];
  totalItems: number;
  /** true while any sync is queued or running. */
  syncing: boolean;
  live: {
    barcodeOfIsrael: { enabled: boolean };
    wizstore: { enabled: boolean; keyConfigured: boolean; dailyBudget: number; usedToday: number };
    upcitemdb: { enabled: boolean; dailyBudget: number; usedToday: number };
  };
}

/** POST /api/reference/sync (admin): sync one source, or all enabled ones when `source` is omitted. */
export const referenceSyncRequestSchema = z.object({ source: storedReferenceSourceSchema.optional() });
export type ReferenceSyncRequest = z.infer<typeof referenceSyncRequestSchema>;

/** Why a source was not started by `POST /sync` without an explicit source. */
export type ReferenceSyncSkipReason = 'DISABLED' | 'NOT_CONFIGURED' | 'ALREADY_RUNNING';

/** 202 Accepted: the sync runs in the background; poll `GET /status` for progress. */
export interface ReferenceSyncResponse {
  started: StoredReferenceSource[];
  skipped: Array<{ source: StoredReferenceSource; reason: ReferenceSyncSkipReason }>;
}

/** PATCH /api/reference/sources/:id (admin): the owner's on/off switch for one stored source. */
export const referenceSourceUpdateSchema = z.object({ enabled: z.boolean() });
export type ReferenceSourceUpdate = z.infer<typeof referenceSourceUpdateSchema>;

/** The live (never stored) sources that have switches. */
export const REFERENCE_LIVE_SOURCES = ['barcodeOfIsrael', 'wizstore', 'upcitemdb'] as const;
export type ReferenceLiveSource = (typeof REFERENCE_LIVE_SOURCES)[number];
export const referenceLiveSourceSchema = z.enum(REFERENCE_LIVE_SOURCES);

/** UPCitemdb's free trial allows 100 requests a day; the app never lets the budget exceed it. */
export const UPCITEMDB_MAX_DAILY_BUDGET = 100;

/**
 * PATCH /api/reference/live/:id (admin): switch a live source on/off. WizStore also takes its own daily budget
 * (0..1000), and so does UPCitemdb (0..`UPCITEMDB_MAX_DAILY_BUDGET`, checked by the server).
 */
export const referenceLiveUpdateSchema = z
  .object({ enabled: z.boolean().optional(), dailyBudget: z.number().int().min(0).max(1000).optional() })
  .refine((value) => value.enabled !== undefined || value.dailyBudget !== undefined, {
    message: 'Nothing to change',
  });
export type ReferenceLiveUpdate = z.infer<typeof referenceLiveUpdateSchema>;
