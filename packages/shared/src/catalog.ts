import { z } from 'zod';
import { clientOpIdSchema, idSchema, paginationQuerySchema } from './common.js';
import type { Page } from './common.js';
import { normalizeHeaderText } from './excel.js';
import { agorotSchema } from './money.js';
import { barcodeSchema, productNameSchema, unitLabelSchema } from './products.js';
import type { ProductDto } from './products.js';
import { normalizeGtin } from './reference.js';
import type { ReferenceHit } from './reference.js';
import type { ReferenceStatus } from './scan.js';

/**
 * The shop's OWN catalog: every product the shop has ever named, with its unit of measure and consumer price, kept
 * outside any inventory count. It is built by scanning (Catalog mode), by the "+" button and by supplier price lists.
 * A count never changes it; on count day it only PREFILLS the new-product form.
 */

/** Internal codes (products with no barcode: eggs, deli, bulk) start with this. They are never all digits, so they can never be a real GTIN. */
export const INTERNAL_CODE_PREFIX = 'SC-';
/** Letters and digits without the look-alikes (0/O, 1/I/L): a code is easy to read out and to type. */
const INTERNAL_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const INTERNAL_CODE_LENGTH = 6;

export function isInternalCode(barcode: string): boolean {
  return barcode.startsWith(INTERNAL_CODE_PREFIX);
}

/** A fresh internal code such as `SC-7KQ2MX`. The server retries when it already exists. */
export function generateInternalCode(random: () => number = Math.random): string {
  let out = INTERNAL_CODE_PREFIX;
  for (let i = 0; i < INTERNAL_CODE_LENGTH; i += 1) out += INTERNAL_ALPHABET[Math.floor(random() * INTERNAL_ALPHABET.length)]!;
  return out;
}

/**
 * The key a barcode is stored under in the catalog: its normalized GTIN (13 or 14 digits) when it is a valid one,
 * else the text as typed (an internal `SC-` code, or any other shop code).
 */
export function catalogKey(raw: string): string {
  const trimmed = raw.trim();
  return normalizeGtin(trimmed) ?? trimmed;
}

export const CATALOG_SOURCES = ['SCAN', 'MANUAL', 'IMPORT'] as const;
export type CatalogSource = (typeof CATALOG_SOURCES)[number];

/** An optional barcode field: blank text means "no barcode". */
const optionalBarcodeSchema = z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), barcodeSchema.optional());

/**
 * POST /api/catalog/items: add one product to the catalog.
 *  - `barcode` blank (eggs, deli, bulk): the server makes an internal `SC-…` code.
 *  - `addToCount`: the "+" button while a count is ACTIVE: the product is ALSO created in that count (quantity 0).
 */
export const catalogCreateSchema = z.object({
  clientOpId: clientOpIdSchema,
  barcode: optionalBarcodeSchema,
  name: productNameSchema,
  unitLabel: unitLabelSchema,
  priceAgorot: agorotSchema,
  addToCount: z.boolean().default(false),
  /** Where the barcode came from: a scan (camera or gun) in Catalog mode, or typed in the "+" form. */
  source: z.enum(['SCAN', 'MANUAL']).default('MANUAL'),
  /** How it was read (informational, kept on the audit row). */
  method: z.enum(['CAMERA', 'MANUAL']).default('MANUAL'),
});
export type CatalogCreateInput = z.input<typeof catalogCreateSchema>;

/** PATCH /api/catalog/items/:id */
export const catalogUpdateSchema = z
  .object({
    name: productNameSchema.optional(),
    unitLabel: unitLabelSchema.optional(),
    priceAgorot: agorotSchema.optional(),
  })
  .refine((v) => v.name !== undefined || v.unitLabel !== undefined || v.priceAgorot !== undefined, {
    message: 'Provide name, unitLabel and/or priceAgorot',
  });
export type CatalogUpdateInput = z.input<typeof catalogUpdateSchema>;

export const catalogListQuerySchema = paginationQuerySchema.extend({
  /** Matches the name (substring) or the barcode (prefix). */
  q: z.string().trim().min(1).max(100).optional(),
  /** Only the items that still miss a unit or a price (an imported list leaves them empty). */
  incomplete: z
    .enum(['true', 'false', '1', '0'])
    .transform((v) => v === 'true' || v === '1')
    .optional(),
});
export type CatalogListQuery = z.infer<typeof catalogListQuerySchema>;

export const catalogLookupQuerySchema = z.object({ barcode: barcodeSchema });

export const catalogItemParamsSchema = z.object({ id: idSchema });

export interface CatalogItemDto {
  id: string;
  /** The normalized GTIN, or the internal `SC-…` code, or another shop code. */
  barcode: string;
  name: string;
  /** "1/N", or null for an item imported without a unit. */
  unitLabel: string | null;
  /** Consumer price in agorot, or null for an item imported without a price. */
  priceAgorot: number | null;
  /** true for a code the app made (no real barcode). */
  internal: boolean;
  source: CatalogSource;
  createdAt: string;
  createdByName: string;
  updatedAt: string;
  updatedByName: string;
}

export type CatalogListResponse = Page<CatalogItemDto>;

/** The catalog item behind a scanned barcode, as the count-day new-product form needs it. */
export interface CatalogSuggestion {
  barcode: string;
  name: string;
  unitLabel: string | null;
  priceAgorot: number | null;
}

/** Where a barcode the shop already knows is known from. */
export type CatalogKnownWhere = 'CATALOG' | 'HISTORY' | 'LOCAL';

export type CatalogLookupResponse =
  | {
      status: 'KNOWN';
      where: CatalogKnownWhere;
      barcode: string;
      name: string;
      unitLabel: string | null;
      priceAgorot: number | null;
      /** The catalog entry itself (only when `where` is CATALOG). */
      item: CatalogItemDto | null;
    }
  | {
      status: 'UNKNOWN';
      barcode: string;
      /** Normalized GTIN, or null for an internal / invalid code (nothing was looked up outside). */
      gtin: string | null;
      /** Names from the other sources (price files, Open Food Facts, ...): the form prefills from the first one. */
      suggestions: ReferenceHit[];
      referenceStatus: ReferenceStatus;
    };

export interface CatalogCreateResponse {
  item: CatalogItemDto;
  /** The product created in the active count (only with `addToCount`). */
  product?: ProductDto;
  replayed?: boolean;
}

/** Details of a 409 DUPLICATE_BARCODE from the catalog endpoints: show the existing item. */
export interface CatalogDuplicateDetails {
  barcode: string;
  existing: CatalogItemDto | null;
  /** The product with this barcode in the ACTIVE count (only when adding to a count). */
  product: ProductDto | null;
}

export interface CatalogSummaryResponse {
  total: number;
  /** Items added today (the shop's time zone). */
  addedToday: number;
  todayByUser: Array<{ userId: string; displayName: string; count: number }>;
}

// --- supplier price list import ---------------------------------------------------------------------------------------

export const CATALOG_IMPORT_COLUMNS = ['barcode', 'name', 'unit', 'price'] as const;
export type CatalogImportColumn = (typeof CATALOG_IMPORT_COLUMNS)[number];
export const CATALOG_IMPORT_REQUIRED: readonly CatalogImportColumn[] = ['barcode', 'name'];
export const CATALOG_IMPORT_MAX_ROWS = 5000;

/** The words a header may use, in Hebrew, Arabic and English (compared after `normalizeCatalogHeader`). */
export const CATALOG_COLUMN_ALIASES: Record<CatalogImportColumn, readonly string[]> = {
  barcode: ['barcode', 'bar code', 'ean', 'gtin', 'upc', 'ברקוד', 'בר קוד', 'ברקוד פריט', 'ברקוד מוצר', 'باركود', 'الباركود', 'بار كود', 'رمز المنتج'],
  name: [
    'name', 'product name', 'product', 'item', 'item name', 'description',
    'שם', 'שם פריט', 'שם מוצר', 'פריט', 'מוצר', 'תיאור', 'תאור', 'תיאור פריט',
    'اسم', 'الاسم', 'اسم المنتج', 'اسم الصنف', 'الصنف', 'المنتج', 'البيان',
  ],
  unit: ['unit', 'unit of measure', 'uom', 'יח מדידה', 'יחידת מידה', 'יחידת מדידה', 'יח מידה', 'יחידה', 'وحدة', 'الوحدة', 'وحدة القياس'],
  price: [
    'price', 'unit price', 'consumer price', 'retail price',
    'מחיר', 'מחיר צרכן', 'מחיר ליחידה', 'מחיר מכירה', 'מחיר לצרכן',
    'سعر', 'السعر', 'سعر المستهلك', 'سعر البيع', 'سعر الوحدة',
  ],
};

/** Header text compared as: no bidi marks / quotes / punctuation, Arabic marks and letter variants folded, lower case. */
export function normalizeCatalogHeader(text: string): string {
  return normalizeHeaderText(text)
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim();
}

const CATALOG_HEADER_LOOKUP: ReadonlyMap<string, CatalogImportColumn> = (() => {
  const map = new Map<string, CatalogImportColumn>();
  for (const column of CATALOG_IMPORT_COLUMNS) {
    for (const spelling of CATALOG_COLUMN_ALIASES[column]) map.set(normalizeCatalogHeader(spelling), column);
  }
  return map;
})();

export function matchCatalogColumn(header: string): CatalogImportColumn | null {
  return CATALOG_HEADER_LOOKUP.get(normalizeCatalogHeader(header)) ?? null;
}

export interface ResolvedCatalogColumns {
  /** Zero-based position of each recognised column. */
  positions: Partial<Record<CatalogImportColumn, number>>;
  missing: CatalogImportColumn[];
  ignored: string[];
}

export function resolveCatalogColumns(headers: readonly string[]): ResolvedCatalogColumns {
  const positions: Partial<Record<CatalogImportColumn, number>> = {};
  const ignored: string[] = [];
  headers.forEach((header, index) => {
    const text = header.trim();
    if (text === '') return;
    const column = matchCatalogColumn(text);
    if (column === null || positions[column] !== undefined) ignored.push(text);
    else positions[column] = index;
  });
  return { positions, missing: CATALOG_IMPORT_REQUIRED.filter((c) => positions[c] === undefined), ignored };
}

export const CATALOG_IMPORT_STATUSES = ['NEW', 'EXISTS', 'INVALID', 'DUPLICATE_IN_FILE'] as const;
export type CatalogImportStatus = (typeof CATALOG_IMPORT_STATUSES)[number];

export const CATALOG_IMPORT_INVALID_REASONS = ['MISSING_BARCODE', 'MISSING_NAME', 'BAD_CHECK_DIGIT', 'BAD_BARCODE', 'BAD_PRICE'] as const;
export type CatalogImportInvalidReason = (typeof CATALOG_IMPORT_INVALID_REASONS)[number];

export interface CatalogImportRowDto {
  /** The row in the file (1-based, as in Excel). */
  rowNumber: number;
  barcode: string;
  name: string;
  unitLabel: string | null;
  priceAgorot: number | null;
  status: CatalogImportStatus;
  reason?: CatalogImportInvalidReason;
  /** What the catalog holds now (only for EXISTS). */
  existing?: { name: string; unitLabel: string | null; priceAgorot: number | null };
  /** For a DUPLICATE_IN_FILE row: the row number that wins. */
  duplicateOf?: number;
}

export interface CatalogImportPreview {
  id: string;
  fileName: string;
  expiresAt: string;
  total: number;
  counts: { new: number; exists: number; invalid: number; duplicate: number };
  rows: CatalogImportRowDto[];
}

export const catalogImportCommitSchema = z.object({
  clientOpId: clientOpIdSchema,
  /** What to do with the rows already in the catalog, unless a row has its own choice. */
  defaultExisting: z.enum(['UPDATE', 'SKIP']).default('SKIP'),
  /** Per-row choice for EXISTS rows, keyed by the row number. */
  overrides: z.record(z.string().regex(/^\d+$/), z.enum(['UPDATE', 'SKIP'])).default({}),
});
export type CatalogImportCommitInput = z.input<typeof catalogImportCommitSchema>;

export interface CatalogImportResult {
  added: number;
  updated: number;
  skipped: number;
  invalid: number;
  /** The CATALOG_IMPORT audit event. */
  eventId: string;
  replayed?: boolean;
}

export const catalogTemplateQuerySchema = z.object({ lang: z.enum(['he', 'en']).default('he') });

// --- name suggestions (autocomplete in the new-product form) -----------------------------------------------------------

/** GET /api/catalog/suggest?q= : from 2 characters; the form waits for 2-3 and debounces ~200 ms. */
export const catalogSuggestQuerySchema = z.object({
  q: z.string().trim().min(2).max(80),
  limit: z.coerce.number().int().min(1).max(8).default(8),
});
export type CatalogSuggestQuery = z.infer<typeof catalogSuggestQuerySchema>;

/** Where a suggestion comes from, best first: the shop's catalog, the shop's earlier counts, the reference data. */
export const NAME_SUGGESTION_SOURCES = ['CATALOG', 'COUNT', 'REFERENCE'] as const;
export type NameSuggestionSource = (typeof NAME_SUGGESTION_SOURCES)[number];

/** How the typed text matched the name: same spelling (EXACT, PREFIX, WORDS, CONTAINS) or only by sound (SOUND: another script). */
export type NameSuggestionMatch = 'EXACT' | 'PREFIX' | 'WORDS' | 'CONTAINS' | 'SOUND';

export interface NameSuggestion {
  source: NameSuggestionSource;
  match: NameSuggestionMatch;
  name: string;
  /** The barcode when it is known (a catalog item with an internal code has one too). */
  barcode: string | null;
  unitLabel: string | null;
  /** The price: the shop's own for CATALOG / COUNT, only a shelf-price HINT for REFERENCE. */
  priceAgorot: number | null;
  /** For REFERENCE: which reference source (price file, Open Food Facts, ...). */
  referenceSource?: string;
}

export interface NameSuggestResponse {
  suggestions: NameSuggestion[];
}
