import { z } from 'zod';
import { clientOpIdSchema, idSchema, localeSchema, paginationQuerySchema } from './common.js';
import type { Locale } from './common.js';

/**
 * OWNED BY WAVE 2 / SESSION D (Excel + Backups + Ops): Excel import (preview + commit) and export contracts.
 * Import: upload a .xlsx, get a per-row preview, choose what happens to products that already exist, commit in
 * ONE transaction. Export: the four-sheet workbook of SPEC section 13.
 */

// --- limits ---------------------------------------------------------------------------------------------------

/** Largest accepted upload. A 5,000-row sheet is well under 1 MB; this guards memory, not usability. */
export const IMPORT_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Most data rows one import may contain (a store count; keeps the preview and the transaction small). */
export const IMPORT_MAX_ROWS = 5000;
/** How long an uncommitted preview stays valid. */
export const IMPORT_PREVIEW_TTL_MS = 30 * 60_000;

// --- columns --------------------------------------------------------------------------------------------------

export const IMPORT_COLUMNS = ['barcode', 'name', 'unitPrice', 'quantity', 'packBarcode', 'unitsPerPack'] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];

interface ImportColumnDefinition {
  en: string;
  he: string;
  required: boolean;
  /** Other header spellings that are accepted (compared after `normalizeHeaderText`). */
  aliases: readonly string[];
}

/** The header names the import template uses, and the other spellings the importer accepts. */
export const IMPORT_COLUMN_DEFINITIONS: Record<ImportColumn, ImportColumnDefinition> = {
  barcode: { en: 'Barcode', he: 'ברקוד', required: true, aliases: ['bar code', 'ean', 'gtin', 'ברקוד מוצר', 'מקט ברקוד', 'ברקוד יחידה'] },
  name: { en: 'Product Name', he: 'שם מוצר', required: true, aliases: ['name', 'product', 'item name', 'שם', 'תיאור', 'שם פריט', 'שם הפריט'] },
  unitPrice: { en: 'Unit Price', he: 'מחיר יחידה', required: true, aliases: ['price', 'unit price ils', 'מחיר', 'מחיר ליחידה', 'מחיר ₪'] },
  quantity: { en: 'Quantity', he: 'כמות', required: true, aliases: ['qty', 'count', 'כמות במלאי', 'כמות נספרה'] },
  packBarcode: { en: 'Pack Barcode', he: 'ברקוד מארז', required: false, aliases: ['pack ean', 'case barcode', 'ברקוד אריזה'] },
  unitsPerPack: { en: 'Units per Pack', he: 'יחידות במארז', required: false, aliases: ['pack size', 'units in pack', 'יחידות באריזה', 'כמות במארז'] },
};

export const REQUIRED_IMPORT_COLUMNS: readonly ImportColumn[] = IMPORT_COLUMNS.filter(
  (c) => IMPORT_COLUMN_DEFINITIONS[c].required,
);

/** Lower-case, drop bidi marks, quotes and punctuation, collapse spaces: the form headers are compared in. */
export function normalizeHeaderText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/["'׳״`´’‘“”]/g, '')
    .replace(/[_\-./:*()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const HEADER_LOOKUP: ReadonlyMap<string, ImportColumn> = (() => {
  const map = new Map<string, ImportColumn>();
  for (const column of IMPORT_COLUMNS) {
    const def = IMPORT_COLUMN_DEFINITIONS[column];
    for (const spelling of [def.en, def.he, ...def.aliases]) map.set(normalizeHeaderText(spelling), column);
  }
  return map;
})();

/** Which import column a header cell stands for (English or Hebrew), or null. */
export function matchImportColumn(header: string): ImportColumn | null {
  return HEADER_LOOKUP.get(normalizeHeaderText(header)) ?? null;
}

export interface ResolvedImportColumns {
  /** Zero-based position of each recognised column in the header row. */
  positions: Partial<Record<ImportColumn, number>>;
  /** Required columns that are not in the header row. */
  missing: ImportColumn[];
  /** Header texts that were not recognised (they are ignored). */
  ignored: string[];
}

/** Map a header row to the import columns. The first column that matches a name wins. */
export function resolveImportColumns(headers: readonly string[]): ResolvedImportColumns {
  const positions: Partial<Record<ImportColumn, number>> = {};
  const ignored: string[] = [];
  headers.forEach((header, index) => {
    const text = header.trim();
    if (text === '') return;
    const column = matchImportColumn(text);
    if (column === null || positions[column] !== undefined) {
      ignored.push(text);
      return;
    }
    positions[column] = index;
  });
  return { positions, missing: REQUIRED_IMPORT_COLUMNS.filter((c) => positions[c] === undefined), ignored };
}

// --- row validation -------------------------------------------------------------------------------------------

export const IMPORT_ROW_STATUSES = ['VALID', 'INVALID', 'DUPLICATE_IN_FILE', 'EXISTS'] as const;
export type ImportRowStatus = (typeof IMPORT_ROW_STATUSES)[number];
export const importRowStatusSchema = z.enum(IMPORT_ROW_STATUSES);

/** Why a row is invalid (or merely suspicious). The UI translates by `code`; `message` is the English text. */
export const IMPORT_REASON_CODES = [
  'MISSING_BARCODE',
  'INVALID_BARCODE',
  'MISSING_NAME',
  'NAME_TOO_LONG',
  'MISSING_PRICE',
  'INVALID_PRICE',
  'MISSING_QUANTITY',
  'INVALID_QUANTITY',
  'QUANTITY_TOO_LARGE',
  'INVALID_PACK_BARCODE',
  'INVALID_UNITS_PER_PACK',
  'PACK_INCOMPLETE',
  'PACK_SAME_AS_BARCODE',
  'PACK_BARCODE_TAKEN',
  'BARCODE_IS_PACK_LINK',
  'BARCODE_CONFLICT_IN_FILE',
  'DUPLICATE_IN_FILE',
  // warnings (the row can still be imported)
  'LEADING_ZEROS_RESTORED',
  'PACK_LINK_ALREADY_EXISTS',
] as const;
export type ImportReasonCode = (typeof IMPORT_REASON_CODES)[number];

export interface ImportReason {
  code: ImportReasonCode;
  /** English text with the concrete values, for logs and API clients. */
  message: string;
  /** Values the UI puts into its translated sentence (row numbers, product names, ...). */
  params?: Record<string, string | number>;
}

/** The inventory product a file row matches (a snapshot taken at preview time). */
export interface ImportExistingProduct {
  productId: string;
  primaryBarcode: string;
  name: string;
  unitPriceAgorot: number;
  quantity: number;
  /** Optimistic-concurrency version at preview time: a row whose product changed since is NOT overwritten at commit. */
  version: number;
}

export interface ImportRowDto {
  /** The spreadsheet row number (the header is row 1 or later). */
  rowNumber: number;
  status: ImportRowStatus;
  reasons: ImportReason[];
  warnings: ImportReason[];
  /** The raw text of the barcode cell. */
  rawBarcode: string;
  /** The canonical barcode (GTIN, 13 or 14 digits) that will be stored; null when the barcode is invalid. */
  barcode: string | null;
  name: string;
  unitPriceAgorot: number | null;
  quantity: number | null;
  packBarcode: string | null;
  unitsPerPack: number | null;
  /** DUPLICATE_IN_FILE: the earlier row that has the same barcode. */
  duplicateOfRow: number | null;
  /** EXISTS: the product already in the ACTIVE session. */
  existing: ImportExistingProduct | null;
}

export interface ImportCounts {
  total: number;
  valid: number;
  invalid: number;
  duplicateInFile: number;
  exists: number;
  /** Rows that bring a pack barcode + units per pack (and are not invalid). */
  withPackLink: number;
}

export const IMPORT_BATCH_STATUSES = ['PREVIEW', 'COMMITTED', 'CANCELLED'] as const;
export type ImportBatchStatus = (typeof IMPORT_BATCH_STATUSES)[number];

export interface ImportBatchDto {
  id: string;
  fileName: string;
  countSessionId: string;
  sessionName: string;
  status: ImportBatchStatus;
  createdAt: string;
  /** After this moment an uncommitted preview is gone and the file must be uploaded again. */
  expiresAt: string;
  counts: ImportCounts;
  /** Header columns that were recognised. */
  columns: ImportColumn[];
  /** Header texts that were ignored. */
  ignoredColumns: string[];
  sheetName: string;
  /** Present once committed. */
  result: ImportCommitResult | null;
}

export interface ImportPreviewResponse {
  batch: ImportBatchDto;
}

export const importRowsQuerySchema = paginationQuerySchema.extend({
  status: importRowStatusSchema.optional(),
  /** Matches the barcode or the name. */
  q: z.string().trim().min(1).max(100).optional(),
});
export type ImportRowsQuery = z.infer<typeof importRowsQuerySchema>;
export type ImportRowsResponse = { items: ImportRowDto[]; total: number; page: number; pageSize: number };

// --- commit ---------------------------------------------------------------------------------------------------

/**
 * What to do with a row whose product ALREADY exists in the ACTIVE session. The default is SKIP: nothing is
 * changed unless the user chose an action.
 * - SKIP: leave the product as it is.
 * - UPDATE_NAME_PRICE: replace the product's name and unit price with the file's.
 * - REPLACE_QUANTITY: set the quantity to the file's number (what was there is replaced).
 * - ADD_QUANTITY: add the file's number to the current quantity.
 */
export const IMPORT_EXISTING_ACTIONS = ['SKIP', 'UPDATE_NAME_PRICE', 'REPLACE_QUANTITY', 'ADD_QUANTITY'] as const;
export type ImportExistingAction = (typeof IMPORT_EXISTING_ACTIONS)[number];
export const importExistingActionSchema = z.enum(IMPORT_EXISTING_ACTIONS);

export const commitImportSchema = z.object({
  clientOpId: clientOpIdSchema,
  /** Applied to every EXISTS row that has no entry in `overrides`. */
  defaultExistingAction: importExistingActionSchema.default('SKIP'),
  /** Per-row choice, keyed by the spreadsheet row number. */
  overrides: z
    .record(z.string().regex(/^\d{1,7}$/, 'keys are row numbers'), importExistingActionSchema)
    .default({})
    .refine((v) => Object.keys(v).length <= IMPORT_MAX_ROWS, { message: 'too many overrides' }),
});
export type CommitImportInput = z.infer<typeof commitImportSchema>;

/** A row the commit did NOT apply because the inventory changed after the preview (nothing is overwritten silently). */
export interface ImportConflict {
  rowNumber: number;
  barcode: string;
  action: ImportExistingAction | 'CREATE';
  reason: 'CHANGED_SINCE_PREVIEW' | 'EXISTS_NOW' | 'QUANTITY_LIMIT' | 'PACK_BARCODE_TAKEN_NOW';
}

export interface ImportCommitResult {
  batchId: string;
  /** Shared by the EXCEL_IMPORT summary event and every IMPORT_PRODUCT_* event of this import. */
  operationId: string;
  countSessionId: string;
  /** New products (IMPORT_PRODUCT_CREATE events). */
  created: number;
  /** Existing products that were changed (IMPORT_PRODUCT_UPDATE events) = the three counts below. */
  updated: number;
  updatedNameAndPrice: number;
  replacedQuantity: number;
  addedQuantity: number;
  /** Existing rows where the chosen action changed nothing (same values) or the action was SKIP. */
  skippedExisting: number;
  skippedInvalid: number;
  skippedDuplicates: number;
  /** Rows not applied because the product changed after the preview (see `conflicts`). */
  conflicts: ImportConflict[];
  packLinksCreated: number;
  /** Rows of the file, for the summary. */
  totalRows: number;
  committedAt: string;
  replayed?: boolean;
}

export interface CommitImportResponse {
  result: ImportCommitResult;
}

// --- export ---------------------------------------------------------------------------------------------------

export const exportQuerySchema = z.object({
  /** Any session, active or historical. Defaults to the ACTIVE session. */
  countSessionId: idSchema.optional(),
  /** Sheet names, headers and the sheet direction. Defaults to the user's UI language. */
  lang: localeSchema.optional(),
});
export type ExportQuery = z.infer<typeof exportQuerySchema>;

/**
 * The count notebook: the owner's own printable Excel template filled with a session's count (any session that is not in
 * the trash; the default is the ACTIVE one). The workbook always has Hebrew sheets: the template is the owner's.
 */
export const exportTemplateQuerySchema = z.object({ countSessionId: idSchema.optional() });
export type ExportTemplateQuery = z.infer<typeof exportTemplateQuerySchema>;

export const templateQuerySchema = z.object({ lang: localeSchema.default('he') });
export type TemplateQuery = z.infer<typeof templateQuerySchema>;

// `XLSX_MIME` and `EXCEL_CURRENCY_FORMAT` (a quoted literal, so every spreadsheet program shows ₪35.90) are defined ONCE, in
// analytics.ts (session C), and re-exported here for the Excel import/export code (session D). Both sessions had declared them.
export { EXCEL_CURRENCY_FORMAT, XLSX_MIME } from './analytics.js';

/** The four sheets of SPEC section 13, in order, with their names per language. */
export const EXPORT_SHEET_KEYS = ['inventory', 'activity', 'summary', 'users'] as const;
export type ExportSheetKey = (typeof EXPORT_SHEET_KEYS)[number];

export const EXPORT_SHEET_NAMES: Record<Locale, Record<ExportSheetKey, string>> = {
  en: { inventory: 'Inventory', activity: 'Activity Log', summary: 'Summary', users: 'User Analytics' },
  he: { inventory: 'מלאי', activity: 'יומן פעילות', summary: 'סיכום', users: 'ניתוח משתמשים' },
};

/** Column headers of the four sheets (SPEC section 13) per language. */
export const EXPORT_HEADERS: Record<Locale, Record<ExportSheetKey, readonly string[]>> = {
  en: {
    inventory: ['Barcode', 'Product name', 'Unit price', 'Quantity', 'Total value', 'Last modified by', 'Last modified date'],
    activity: ['Timestamp', 'Username', 'Action', 'Barcode', 'Product name', 'Previous qty', 'New qty', 'Previous price', 'New price'],
    summary: ['Item', 'Value'],
    users: ['User', 'Total scans', 'Products handled', 'Units added', 'Units removed', 'Corrections', 'Price changes', 'Total actions'],
  },
  he: {
    inventory: ['ברקוד', 'שם מוצר', 'מחיר יחידה', 'כמות', 'ערך כולל', 'שונה לאחרונה על ידי', 'תאריך שינוי אחרון'],
    activity: ['זמן', 'שם משתמש', 'פעולה', 'ברקוד', 'שם מוצר', 'כמות קודמת', 'כמות חדשה', 'מחיר קודם', 'מחיר חדש'],
    summary: ['פריט', 'ערך'],
    users: ['משתמש', 'סריקות', 'מוצרים שטופלו', 'יחידות שנוספו', 'יחידות שהוסרו', 'תיקונים', 'שינויי מחיר', 'סך פעולות'],
  },
};

/** The Summary sheet's row labels (SPEC section 13, sheet 3) per language. */
export const SUMMARY_LABELS: Record<
  Locale,
  Record<
    | 'sessionName'
    | 'status'
    | 'createdAt'
    | 'startedAt'
    | 'endedAt'
    | 'totalProducts'
    | 'totalUnits'
    | 'totalValue'
    | 'totalScans'
    | 'totalUsers'
    | 'timezone'
    | 'exportedAt'
    | 'exportedBy'
    | 'truncatedNote',
    string
  >
> = {
  en: {
    sessionName: 'Session',
    status: 'Status',
    createdAt: 'Created',
    startedAt: 'Started',
    endedAt: 'Ended',
    totalProducts: 'Total products',
    totalUnits: 'Total units',
    totalValue: 'Total inventory value',
    totalScans: 'Total scans',
    totalUsers: 'Total users',
    timezone: 'Time zone of the dates',
    exportedAt: 'Exported at',
    exportedBy: 'Exported by',
    truncatedNote: 'Activity Log rows omitted (too many events)',
  },
  he: {
    sessionName: 'ספירה',
    status: 'סטטוס',
    createdAt: 'נוצרה',
    startedAt: 'התחילה',
    endedAt: 'הסתיימה',
    totalProducts: 'סך מוצרים',
    totalUnits: 'סך יחידות',
    totalValue: 'שווי מלאי כולל',
    totalScans: 'סך סריקות',
    totalUsers: 'סך משתמשים',
    timezone: 'אזור הזמן של התאריכים',
    exportedAt: 'יוצא ב',
    exportedBy: 'יוצא על ידי',
    truncatedNote: 'שורות ביומן הפעילות שהושמטו (יותר מדי אירועים)',
  },
};

/** Most Activity Log rows one export writes (a sanity cap; the Summary sheet says so if it is hit). */
export const EXPORT_MAX_ACTIVITY_ROWS = 500_000;

/** Per-user numbers of sheet 4. Definitions: ARCHITECTURE.md "Analytics correctness". */
export interface UserMetricsRow {
  userId: string;
  username: string;
  displayName: string;
  /** Count of BARCODE_SCAN. */
  scans: number;
  /** Count of distinct productId over the user's events. */
  productsHandled: number;
  /** Sum of the positive qtyDelta of QTY_* events. */
  unitsAdded: number;
  /** Sum of the negative qtyDelta of QTY_* events, as a positive number. */
  unitsRemoved: number;
  /** Count of QTY_CORRECTION. */
  corrections: number;
  /** Count of PRICE_CHANGE. */
  priceChanges: number;
  /** Count of distinct operations (session C's `totalActions`: one user operation is one action, however many audit rows it wrote). */
  totalActions: number;
}
