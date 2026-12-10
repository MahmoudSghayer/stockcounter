import { z } from 'zod';
import { AUDIT_ACTION_CATEGORIES, auditActionSchema } from './audit.js';
import type { AuditAction, AuditActionCategory, AuditMethod } from './audit.js';
import { idSchema, isoDateTimeSchema, localeSchema, paginationQuerySchema, queryBooleanSchema } from './common.js';
import type { Locale, Page } from './common.js';
import { formatILS } from './money.js';

/**
 * Analytics (Wave 2 / session C): the one shared filter, the exact metric set, every response type and the
 * readable text of an audit event. Every number comes from `AuditEvent` through SQL aggregates on the server
 * (apps/server/src/modules/analytics); nothing is stored as a counter. The EXACT metric definitions are in
 * docs/HANDOFF-C.md and on `AnalyticsMetrics` below.
 */

// --- filter --------------------------------------------------------------------------------------------

export const ANALYTICS_PRESETS = ['today', 'yesterday', 'last7', 'last30'] as const;
export type AnalyticsPreset = (typeof ANALYTICS_PRESETS)[number];
export const analyticsPresetSchema = z.enum(ANALYTICS_PRESETS);

/** `YYYY-MM-DD`: a calendar day in the business timezone (Asia/Jerusalem by default). */
export const localDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((value) => {
    const [y, m, d] = value.split('-').map(Number) as [number, number, number];
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
  }, 'Not a real calendar date');

/** A custom range bound: a local calendar day (the whole day) or an exact ISO instant. */
export const rangeBoundSchema = z.union([localDateSchema, isoDateTimeSchema]);

const actionListSchema = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(',').filter(Boolean) : undefined))
  .pipe(z.array(auditActionSchema).max(40).optional());

/**
 * The ONE filter every analytics endpoint takes (query string). All parts combine with AND.
 *
 * - Date: either `preset` (today, yesterday, last7, last30: calendar days in the business timezone, today included)
 *   or a custom `from` / `to`. A `YYYY-MM-DD` bound covers the WHOLE local day (`from` = its midnight, `to` = the
 *   end of that day); an ISO datetime is an exact instant (`from` inclusive, `to` exclusive). No date = all time.
 * - `action`: one action or a comma-separated list. Every metric is then computed over those events only.
 * - `includeDeleted`: events of inventory sessions in the trash are left out unless this is true. Events that belong
 *   to no session (logins, user management...) are always counted.
 */
export const analyticsFilterBaseSchema = z.object({
  preset: analyticsPresetSchema.optional(),
  from: rangeBoundSchema.optional(),
  to: rangeBoundSchema.optional(),
  userId: idSchema.optional(),
  countSessionId: idSchema.optional(),
  action: actionListSchema,
  barcode: z.string().trim().min(1).max(64).optional(),
  includeDeleted: queryBooleanSchema.default(false),
});

interface FilterRuleInput {
  preset?: AnalyticsPreset | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

/** Cross-field rules of the filter (shared by every endpoint schema that extends the base). */
export function checkAnalyticsFilterRules(value: FilterRuleInput, ctx: z.RefinementCtx): void {
  if (value.preset && (value.from || value.to)) {
    ctx.addIssue({ code: 'custom', message: 'Use either preset or from/to, not both', path: ['preset'] });
  }
  if (value.from && value.to) {
    const fromIsDay = localDateSchema.safeParse(value.from).success;
    const toIsDay = localDateSchema.safeParse(value.to).success;
    // Mixed kinds are resolved (and compared) on the server, where the timezone is known.
    if (fromIsDay && toIsDay && value.from > value.to) {
      ctx.addIssue({ code: 'custom', message: 'from must not be after to', path: ['from'] });
    }
    if (!fromIsDay && !toIsDay && Date.parse(value.from) >= Date.parse(value.to)) {
      ctx.addIssue({ code: 'custom', message: 'from must be before to', path: ['from'] });
    }
  }
}

export const analyticsFilterSchema = analyticsFilterBaseSchema.superRefine(checkAnalyticsFilterRules);
export type AnalyticsFilterQuery = z.infer<typeof analyticsFilterSchema>;

/** The filter as the web builds it (before it is turned into a query string). */
export interface AnalyticsFilterState {
  preset?: AnalyticsPreset | undefined;
  from?: string | undefined;
  to?: string | undefined;
  userId?: string | undefined;
  countSessionId?: string | undefined;
  action?: readonly AuditAction[] | undefined;
  barcode?: string | undefined;
}

/** The range the server actually used. `from` inclusive, `to` exclusive; `null` = unbounded. */
export interface AnalyticsRangeDto {
  preset: AnalyticsPreset | null;
  from: string | null;
  to: string | null;
  /** First and last LOCAL calendar day covered, `YYYY-MM-DD` (null when unbounded). */
  fromDate: string | null;
  toDate: string | null;
  timezone: string;
}

// --- metrics -------------------------------------------------------------------------------------------

/**
 * The exact metric set. Every number is computed from AuditEvent rows that match the filter. One user operation
 * can write several rows that share an `operationId`; the count metrics count each (operation, action) ONCE.
 */
export interface AnalyticsMetrics {
  /** Barcode scans: operations with action BARCODE_SCAN. */
  scans: number;
  /** Scans whose `method` is CAMERA. */
  cameraScans: number;
  /** Scans whose `method` is MANUAL (typed in). */
  manualScans: number;
  /** Quantity operations: operations with action QTY_ADD, QTY_REMOVE, QTY_SET or QTY_CORRECTION. */
  quantityOperations: number;
  /** SUM of the positive `qtyDelta` over QTY_* events. */
  unitsAdded: number;
  /** SUM of the negative `qtyDelta` over QTY_* events, as a positive magnitude. */
  unitsRemoved: number;
  /** unitsAdded - unitsRemoved. */
  netUnits: number;
  /** count(DISTINCT productId) over events that carry a product. */
  productsHandled: number;
  /** Operations with action PRODUCT_CREATE. Imports and session clones are NOT creations. */
  productsCreated: number;
  /** Operations with action QTY_CORRECTION. */
  corrections: number;
  /** Operations with action PRICE_CHANGE. */
  priceChanges: number;
  /** count(DISTINCT operationId): one user operation is one action, however many rows it wrote. */
  totalActions: number;
  /** Raw audit rows (an operation may write several). */
  totalEvents: number;
  /** count(DISTINCT UTC clock hour) in which the user has at least one event. */
  activeHours: number;
  /** scans / activeHours, rounded to 2 decimals; null when there are no active hours. */
  avgScansPerHour: number | null;
  /** count(DISTINCT countSessionId) over events that carry an inventory session. */
  sessionsParticipated: number;
  firstActivityAt: string | null;
  lastActivityAt: string | null;
}

export function emptyAnalyticsMetrics(): AnalyticsMetrics {
  return {
    scans: 0,
    cameraScans: 0,
    manualScans: 0,
    quantityOperations: 0,
    unitsAdded: 0,
    unitsRemoved: 0,
    netUnits: 0,
    productsHandled: 0,
    productsCreated: 0,
    corrections: 0,
    priceChanges: 0,
    totalActions: 0,
    totalEvents: 0,
    activeHours: 0,
    avgScansPerHour: null,
    sessionsParticipated: 0,
    firstActivityAt: null,
    lastActivityAt: null,
  };
}

/** scans / activeHours with 2 decimals; null when nobody was active. */
export function averageScansPerHour(scans: number, activeHours: number): number | null {
  if (activeHours <= 0) return null;
  return Math.round((scans / activeHours) * 100) / 100;
}

// --- global KPIs ---------------------------------------------------------------------------------------

export interface AnalyticsInventorySnapshot {
  countSessionId: string;
  countSessionName: string;
  status: string;
  products: number;
  units: number;
  /** Σ quantity × unitPriceAgorot, computed in SQL as integers. */
  valueAgorot: number;
}

export interface AnalyticsKpisResponse {
  range: AnalyticsRangeDto;
  users: {
    /** All user accounts. */
    registered: number;
    /** Accounts that are switched on (isActive). */
    activeAccounts: number;
    /** Users with at least one event that matches the filter. */
    withActivity: number;
  };
  metrics: AnalyticsMetrics;
  /**
   * Current stock of the filtered session (or of the ACTIVE one, or of the newest session): the value of the inventory
   * NOW, not an event total, so the date filter does not apply to it. `null` when no session exists.
   */
  inventory: AnalyticsInventorySnapshot | null;
}

// --- user comparison -----------------------------------------------------------------------------------

export const USER_COMPARISON_SORT_KEYS = [
  'displayName',
  'username',
  'scans',
  'productsHandled',
  'unitsAdded',
  'unitsRemoved',
  'corrections',
  'priceChanges',
  'productsCreated',
  'totalActions',
  'avgScansPerHour',
  'lastActivityAt',
] as const;
export type UserComparisonSortKey = (typeof USER_COMPARISON_SORT_KEYS)[number];

export const userComparisonQuerySchema = analyticsFilterBaseSchema
  .extend({
    sort: z.enum(USER_COMPARISON_SORT_KEYS).default('totalActions'),
    order: z.enum(['asc', 'desc']).default('desc'),
  })
  .superRefine(checkAnalyticsFilterRules);
export type UserComparisonQuery = z.infer<typeof userComparisonQuerySchema>;

export interface AnalyticsUserRef {
  id: string;
  username: string;
  displayName: string;
  isActive: boolean;
}

export interface UserComparisonRow {
  user: AnalyticsUserRef;
  metrics: AnalyticsMetrics;
}

export interface UserComparisonResponse {
  range: AnalyticsRangeDto;
  rows: UserComparisonRow[];
}

// --- charts ----------------------------------------------------------------------------------------------

export interface DailyPoint {
  /** Local calendar day, `YYYY-MM-DD`. */
  date: string;
  scans: number;
  cameraScans: number;
  manualScans: number;
  quantityOperations: number;
  unitsAdded: number;
  unitsRemoved: number;
  netUnits: number;
  /** Distinct operations. */
  actions: number;
}

export interface HourOfDayPoint {
  /** Local hour 0..23. */
  hour: number;
  scans: number;
  actions: number;
}

export interface HeatmapCell {
  /** 0 = Sunday .. 6 = Saturday (the Israeli week). */
  weekday: number;
  /** Local hour 0..23. */
  hour: number;
  /** Distinct operations in that weekday-hour slot, summed over the whole range. */
  actions: number;
}

export interface ScansPerUserPoint {
  userId: string;
  username: string;
  displayName: string;
  scans: number;
}

export interface ActionCountPoint {
  action: AuditAction;
  /** Distinct operations with this action. */
  count: number;
}

export interface CategoryCountPoint {
  category: AuditActionCategory;
  count: number;
}

export interface AnalyticsCharts {
  /** Bar: scans per user (users with no scans are included with 0, highest first). */
  scansPerUser: ScansPerUserPoint[];
  /** Line / stacked bar: one point per local day, zero-filled across the range. */
  daily: DailyPoint[];
  /** Scans (and actions) per local hour of the day, 24 points. */
  hourOfDay: HourOfDayPoint[];
  /** Donut: distribution of action types. */
  actions: ActionCountPoint[];
  /** The same distribution grouped by category (AUTH, PRODUCTS, QUANTITY, ...). */
  categories: CategoryCountPoint[];
  /** Weekday × hour activity (only cells with activity). */
  heatmap: HeatmapCell[];
}

export interface AnalyticsChartsResponse {
  range: AnalyticsRangeDto;
  charts: AnalyticsCharts;
}

// --- user detail + timeline ------------------------------------------------------------------------------

export interface UserDetailResponse {
  range: AnalyticsRangeDto;
  user: AnalyticsUserRef & { role: string; createdAt: string; lastLoginAt: string | null };
  metrics: AnalyticsMetrics;
  charts: AnalyticsCharts;
}

export const timelineQuerySchema = analyticsFilterBaseSchema
  .extend({ order: z.enum(['asc', 'desc']).default('desc') })
  .extend(paginationQuerySchema.shape)
  .superRefine(checkAnalyticsFilterRules);
export type TimelineQuery = z.infer<typeof timelineQuerySchema>;

/** One readable entry of a user's timeline. The text is built with `describeAuditEvent`. */
export interface TimelineEntry {
  id: string;
  operationId: string;
  /** ISO instant (UTC). */
  at: string;
  /** The same instant in the business timezone. */
  localDate: string;
  localTime: string;
  action: AuditAction;
  method: AuditMethod | null;
  countSessionId: string | null;
  countSessionName: string | null;
  productId: string | null;
  productName: string | null;
  barcode: string | null;
  qtyBefore: number | null;
  qtyDelta: number | null;
  qtyAfter: number | null;
  unitsPerScan: number | null;
  priceBeforeAgorot: number | null;
  priceAfterAgorot: number | null;
  reason: string | null;
  /** For USER_* / PASSWORD_RESET: the user the action was done to. */
  targetUserName: string | null;
  /** For REPORT_EXPORT: which report. */
  reportName: string | null;
  /** For PRODUCT_NAME_CHANGE. */
  previousName: string | null;
  newName: string | null;
}

export interface TimelineResponse extends Page<TimelineEntry> {
  range: AnalyticsRangeDto;
  user: AnalyticsUserRef;
}

// --- exports ---------------------------------------------------------------------------------------------

export const ANALYTICS_REPORTS = [
  'user-comparison',
  'user-activity',
  'audit-log',
  'daily-scans',
  'inventory-summary',
] as const;
export type AnalyticsReport = (typeof ANALYTICS_REPORTS)[number];
export const analyticsReportSchema = z.enum(ANALYTICS_REPORTS);

export const analyticsExportQuerySchema = analyticsFilterBaseSchema
  .extend({ lang: localeSchema.optional() })
  .superRefine(checkAnalyticsFilterRules);
export type AnalyticsExportQuery = z.infer<typeof analyticsExportQuerySchema>;

/** Number format of every ₪ cell: the value is shekels (agorot / 100), shown with two decimals. */
export const EXCEL_CURRENCY_FORMAT = '"₪"#,##0.00';
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** An audit-log export larger than this is refused (narrow the filter). */
export const MAX_AUDIT_EXPORT_ROWS = 100_000;

// --- readable text of an audit event (timeline, Excel "Description" column) ----------------------------------

export type DescribableEvent = Pick<
  TimelineEntry,
  | 'action'
  | 'productName'
  | 'barcode'
  | 'qtyBefore'
  | 'qtyDelta'
  | 'qtyAfter'
  | 'unitsPerScan'
  | 'priceBeforeAgorot'
  | 'priceAfterAgorot'
  | 'reason'
  | 'targetUserName'
  | 'reportName'
  | 'previousName'
  | 'newName'
  | 'countSessionName'
>;

const abs = (n: number | null): number => Math.abs(n ?? 0);

function qtyRange(e: DescribableEvent): string {
  return e.qtyBefore !== null && e.qtyAfter !== null ? ` (${e.qtyBefore} → ${e.qtyAfter})` : '';
}

function money(agorot: number | null, lang: Locale): string {
  return agorot === null ? '—' : formatILS(agorot, lang).replace(/‏/g, '');
}

type Describer = (e: DescribableEvent) => string;

function englishDescribers(): Record<AuditAction, Describer> {
  const product = (e: DescribableEvent) => (e.productName ? ` “${e.productName}”` : '');
  const reason = (e: DescribableEvent) => (e.reason ? ` — ${e.reason}` : '');
  const target = (e: DescribableEvent) => (e.targetUserName ? ` ${e.targetUserName}` : '');
  const session = (e: DescribableEvent) => (e.countSessionName ? ` “${e.countSessionName}”` : '');
  const pack = (e: DescribableEvent) => (e.unitsPerScan && e.unitsPerScan > 1 ? ` (${e.unitsPerScan} units)` : '');
  const of = (e: DescribableEvent) => (product(e) ? ` of${product(e)}` : '');
  return {
    LOGIN: () => 'Logged in',
    LOGIN_FAILED: () => 'Failed login attempt',
    LOGOUT: () => 'Logged out',
    USER_CREATE: (e) => `Created user${target(e)}`,
    USER_UPDATE: (e) => `Updated user${target(e)}`,
    USER_ACTIVATE: (e) => `Activated user${target(e)}`,
    USER_DEACTIVATE: (e) => `Deactivated user${target(e)}`,
    PASSWORD_RESET: (e) => `Reset the password of${target(e) || ' a user'}`,
    SESSION_CREATE: (e) => `Started inventory session${session(e)}`,
    SESSION_COMPLETE: (e) => `Completed inventory session${session(e)}`,
    SESSION_REOPEN: (e) => `Reopened inventory session${session(e)}`,
    SESSION_ARCHIVE: (e) => `Archived inventory session${session(e)}`,
    SESSION_DELETE: (e) => `Moved inventory session${session(e)} to the trash`,
    SESSION_RESTORE: (e) => `Restored inventory session${session(e)} from the trash`,
    BARCODE_SCAN: (e) => `Scanned ${e.barcode ?? 'a barcode'}${e.productName ? ` (${e.productName})` : ''}`,
    PRODUCT_CREATE: (e) => `Created product${product(e)}`,
    PRODUCT_NAME_CHANGE: (e) => `Renamed product “${e.previousName ?? '?'}” → “${e.newName ?? e.productName ?? '?'}”`,
    PRICE_CHANGE: (e) =>
      `Changed price${of(e)}: ${money(e.priceBeforeAgorot, 'en')} → ${money(e.priceAfterAgorot, 'en')}`,
    PRODUCT_EDIT: (e) => `Edited product${product(e)}`,
    PACK_LINK_ADD: (e) => `Linked pack barcode ${e.barcode ?? ''}${pack(e)} to${product(e) || ' a product'}`,
    PACK_LINK_REMOVE: (e) => `Removed pack barcode ${e.barcode ?? ''} from${product(e) || ' a product'}`,
    QTY_ADD: (e) => `Increased quantity${of(e)} by ${abs(e.qtyDelta)}${qtyRange(e)}`,
    QTY_REMOVE: (e) => `Decreased quantity${of(e)} by ${abs(e.qtyDelta)}${qtyRange(e)}`,
    QTY_SET: (e) => `Set quantity${of(e)} to ${e.qtyAfter ?? '?'}${e.qtyBefore !== null ? ` (was ${e.qtyBefore})` : ''}`,
    QTY_CORRECTION: (e) => `Corrected quantity${of(e)}${qtyRange(e)}${reason(e)}`,
    AI_RECOGNITION: (e) => `Recognised a product with AI${e.barcode ? ` (${e.barcode})` : ''}`,
    EXCEL_IMPORT: () => 'Imported an Excel file',
    IMPORT_PRODUCT_CREATE: (e) => `Imported new product${product(e)}`,
    IMPORT_PRODUCT_UPDATE: (e) => `Imported update of product${product(e)}`,
    CATALOG_ADD: (e) => `Added${product(e)} to the catalog${e.barcode ? ` (${e.barcode})` : ''}`,
    CATALOG_EDIT: (e) => `Edited catalog item${product(e)}${e.barcode ? ` (${e.barcode})` : ''}`,
    CATALOG_DELETE: (e) => `Deleted from the catalog${e.barcode ? ` ${e.barcode}` : ' an item'}`,
    CATALOG_IMPORT: () => 'Imported a price list into the catalog',
    EXCEL_EXPORT: () => 'Exported the inventory',
    REPORT_EXPORT: (e) => `Exported report${e.reportName ? ` “${e.reportName}”` : ''}`,
    BACKUP_CREATE: () => 'Created a backup',
    BACKUP_RESTORE: () => 'Restored a backup',
    SETTINGS_CHANGE: () => 'Changed settings',
    SERVER_RESTART: () => 'Restarted the server',
    DOUBLE_COUNT_REVIEWED: (e) => `Double-count review of${product(e) || ' a product'}`,
  };
}

function hebrewDescribers(): Record<AuditAction, Describer> {
  const product = (e: DescribableEvent) => (e.productName ? ` “${e.productName}”` : '');
  const reason = (e: DescribableEvent) => (e.reason ? ` — ${e.reason}` : '');
  const target = (e: DescribableEvent) => (e.targetUserName ? ` ${e.targetUserName}` : '');
  const session = (e: DescribableEvent) => (e.countSessionName ? ` “${e.countSessionName}”` : '');
  const pack = (e: DescribableEvent) => (e.unitsPerScan && e.unitsPerScan > 1 ? ` (${e.unitsPerScan} יח׳)` : '');
  const to = (e: DescribableEvent) => (product(e) ? ` ל${product(e).trim()}` : '');
  const from = (e: DescribableEvent) => (product(e) ? ` מ${product(e).trim()}` : '');
  return {
    LOGIN: () => 'התחברות למערכת',
    LOGIN_FAILED: () => 'ניסיון התחברות כושל',
    LOGOUT: () => 'התנתקות מהמערכת',
    USER_CREATE: (e) => `יצירת משתמש${target(e)}`,
    USER_UPDATE: (e) => `עדכון משתמש${target(e)}`,
    USER_ACTIVATE: (e) => `הפעלת משתמש${target(e)}`,
    USER_DEACTIVATE: (e) => `חסימת משתמש${target(e)}`,
    PASSWORD_RESET: (e) => `איפוס סיסמה למשתמש${target(e)}`,
    SESSION_CREATE: (e) => `פתיחת ספירה${session(e)}`,
    SESSION_COMPLETE: (e) => `סיום ספירה${session(e)}`,
    SESSION_REOPEN: (e) => `פתיחה מחדש של ספירה${session(e)}`,
    SESSION_ARCHIVE: (e) => `העברת ספירה לארכיון${session(e)}`,
    SESSION_DELETE: (e) => `העברת ספירה${session(e)} לסל המיחזור`,
    SESSION_RESTORE: (e) => `שחזור ספירה${session(e)} מסל המיחזור`,
    BARCODE_SCAN: (e) => `סריקת ברקוד ${e.barcode ?? ''}${e.productName ? ` (${e.productName})` : ''}`,
    PRODUCT_CREATE: (e) => `יצירת מוצר${product(e)}`,
    PRODUCT_NAME_CHANGE: (e) => `שינוי שם מוצר “${e.previousName ?? '?'}” → “${e.newName ?? e.productName ?? '?'}”`,
    PRICE_CHANGE: (e) =>
      `שינוי מחיר${product(e) ? ` של${product(e)}` : ''}: ${money(e.priceBeforeAgorot, 'he')} → ${money(e.priceAfterAgorot, 'he')}`,
    PRODUCT_EDIT: (e) => `עריכת מוצר${product(e)}`,
    PACK_LINK_ADD: (e) => `קישור ברקוד אריזה ${e.barcode ?? ''}${pack(e)}${to(e) ? ` למוצר${product(e)}` : ''}`,
    PACK_LINK_REMOVE: (e) => `הסרת ברקוד אריזה ${e.barcode ?? ''}${from(e) ? ` מהמוצר${product(e)}` : ''}`,
    QTY_ADD: (e) => `הוספת ${abs(e.qtyDelta)} יח׳${to(e)}${qtyRange(e)}`,
    QTY_REMOVE: (e) => `הפחתת ${abs(e.qtyDelta)} יח׳${from(e)}${qtyRange(e)}`,
    QTY_SET: (e) => `קביעת כמות${to(e)}: ${e.qtyAfter ?? '?'}${e.qtyBefore !== null ? ` (הייתה ${e.qtyBefore})` : ''}`,
    QTY_CORRECTION: (e) => `תיקון כמות${to(e)}${qtyRange(e)}${reason(e)}`,
    AI_RECOGNITION: (e) => `זיהוי מוצר באמצעות AI${e.barcode ? ` (${e.barcode})` : ''}`,
    EXCEL_IMPORT: () => 'ייבוא קובץ Excel',
    IMPORT_PRODUCT_CREATE: (e) => `מוצר חדש מייבוא${product(e)}`,
    IMPORT_PRODUCT_UPDATE: (e) => `עדכון מוצר מייבוא${product(e)}`,
    CATALOG_ADD: (e) => `הוספה לקטלוג${product(e)}${e.barcode ? ` (${e.barcode})` : ''}`,
    CATALOG_EDIT: (e) => `עריכת פריט בקטלוג${product(e)}${e.barcode ? ` (${e.barcode})` : ''}`,
    CATALOG_DELETE: (e) => `מחיקה מהקטלוג${e.barcode ? ` ${e.barcode}` : ''}`,
    CATALOG_IMPORT: () => 'ייבוא מחירון לקטלוג',
    EXCEL_EXPORT: () => 'ייצוא המלאי',
    REPORT_EXPORT: (e) => `ייצוא דוח${e.reportName ? ` “${e.reportName}”` : ''}`,
    BACKUP_CREATE: () => 'יצירת גיבוי',
    BACKUP_RESTORE: () => 'שחזור מגיבוי',
    SETTINGS_CHANGE: () => 'שינוי הגדרות',
    SERVER_RESTART: () => 'הפעלה מחדש של השרת',
    DOUBLE_COUNT_REVIEWED: (e) => `בדיקת ספירה כפולה של${product(e) || ' מוצר'}`,
  };
}

let describers: Record<Locale, Record<AuditAction, Describer>> | null = null;

/** One readable line for an event, e.g. `Increased quantity of “Olive Oil” by 5 (10 → 15)`. Used by the web timeline and the Excel export. */
export function describeAuditEvent(event: DescribableEvent, lang: Locale): string {
  describers ??= { en: englishDescribers(), he: hebrewDescribers() };
  return describers[lang][event.action](event).replace(/\s+/g, ' ').trim();
}

/** Which category an action belongs to (for the "actions by category" chart). */
export function categoryOfAction(action: AuditAction): AuditActionCategory {
  for (const [category, actions] of Object.entries(AUDIT_ACTION_CATEGORIES) as [AuditActionCategory, readonly AuditAction[]][]) {
    if (actions.includes(action)) return category;
  }
  return 'ADMIN';
}
