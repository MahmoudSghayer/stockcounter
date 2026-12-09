import ExcelJS from 'exceljs';
import { EXCEL_CURRENCY_FORMAT, MAX_AUDIT_EXPORT_ROWS, describeAuditEvent } from '@stockcounter/shared';
import type {
  AnalyticsMetrics,
  AnalyticsReport,
  AuditAction,
  DailyPoint,
  Locale,
  TimelineEntry,
  UserComparisonRow,
} from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/types.js';
import { Errors } from '../../errors.js';
import { describeFilter, forUser, prismaWhere } from './filter.js';
import type { ResolvedFilter } from './filter.js';
import { eventInclude, getCharts, getKpis, getUserComparisonRows, getUserDetail, toTimelineEntries } from './service.js';
import { localParts, toExcelLocalDate } from './time.js';

/**
 * Excel reports (SPEC §11G). Every sheet is a table: bold header row (frozen, autofiltered), explicit column widths,
 * ₪ cells as numbers in SHEKELS with the format `"₪"#,##0.00`, timestamps in the business timezone, and a right-to-left
 * sheet view when the request language is Hebrew. The numbers come from the same service functions as the screens, so a
 * report can never disagree with the dashboard it was exported from.
 */

const FORMAT_INT = '#,##0';
const FORMAT_DECIMAL = '#,##0.00';
const FORMAT_DATETIME = 'yyyy-mm-dd hh:mm:ss';
const FORMAT_DATE = 'yyyy-mm-dd';

// --- labels ---------------------------------------------------------------------------------------------------

interface Labels {
  sheet: Record<'users' | 'summary' | 'daily' | 'activity' | 'auditLog' | 'dailyScans' | 'byUser' | 'byDay' | 'actions' | 'info', string>;
  col: Record<
    | 'username' | 'displayName' | 'active' | 'timestamp' | 'date' | 'action' | 'description' | 'method' | 'barcode' | 'product'
    | 'qtyBefore' | 'qtyChange' | 'qtyAfter' | 'unitsPerScan' | 'priceBefore' | 'priceAfter' | 'reason' | 'session'
    | 'operationId' | 'count' | 'metric' | 'value' | 'key',
    string
  >;
  metric: Record<keyof AnalyticsMetrics | 'inventoryProducts' | 'inventoryUnits' | 'inventoryValue' | 'inventorySession', string>;
  info: Record<'report' | 'generatedAt' | 'timezone' | 'from' | 'to' | 'preset' | 'user' | 'session' | 'actions' | 'barcode' | 'language' | 'allTime' | 'all' | 'rows', string>;
  report: Record<AnalyticsReport, string>;
  yes: string;
  no: string;
}

const EN: Labels = {
  sheet: {
    users: 'Users', summary: 'Summary', daily: 'Daily', activity: 'Activity', auditLog: 'Audit log', dailyScans: 'Daily scans',
    byUser: 'By user', byDay: 'By day', actions: 'Actions', info: 'Report info',
  },
  col: {
    username: 'Username', displayName: 'Display name', active: 'Account active', timestamp: 'Timestamp', date: 'Date', action: 'Action',
    description: 'Description', method: 'Method', barcode: 'Barcode', product: 'Product', qtyBefore: 'Quantity before',
    qtyChange: 'Quantity change', qtyAfter: 'Quantity after', unitsPerScan: 'Units per scan', priceBefore: 'Price before (₪)',
    priceAfter: 'Price after (₪)', reason: 'Reason', session: 'Inventory session', operationId: 'Operation ID', count: 'Count',
    metric: 'Metric', value: 'Value', key: 'Field',
  },
  metric: {
    scans: 'Barcode scans', cameraScans: 'Camera scans', manualScans: 'Manual scans', quantityOperations: 'Quantity operations',
    unitsAdded: 'Units added', unitsRemoved: 'Units removed', netUnits: 'Net units', productsHandled: 'Products handled',
    productsCreated: 'Products created', corrections: 'Quantity corrections', priceChanges: 'Price changes',
    totalActions: 'Total actions', totalEvents: 'Audit events', activeHours: 'Active hours', avgScansPerHour: 'Avg scans per hour',
    sessionsParticipated: 'Inventory sessions', firstActivityAt: 'First activity', lastActivityAt: 'Last activity',
    inventoryProducts: 'Inventory products', inventoryUnits: 'Inventory units', inventoryValue: 'Inventory value (₪)',
    inventorySession: 'Inventory session',
  },
  info: {
    report: 'Report', generatedAt: 'Generated at', timezone: 'Timezone', from: 'From', to: 'To (exclusive)', preset: 'Date preset',
    user: 'User', session: 'Inventory session', actions: 'Actions', barcode: 'Barcode', language: 'Language', allTime: 'All time',
    all: 'All', rows: 'Rows',
  },
  report: {
    'user-comparison': 'User comparison', 'user-activity': 'User activity', 'audit-log': 'Audit log',
    'daily-scans': 'Daily scan statistics', 'inventory-summary': 'Inventory activity summary',
  },
  yes: 'Yes',
  no: 'No',
};

const HE: Labels = {
  sheet: {
    users: 'משתמשים', summary: 'סיכום', daily: 'לפי יום', activity: 'פעילות', auditLog: 'יומן פעולות', dailyScans: 'סריקות יומיות',
    byUser: 'לפי משתמש', byDay: 'לפי יום', actions: 'פעולות', info: 'פרטי הדוח',
  },
  col: {
    username: 'שם משתמש', displayName: 'שם תצוגה', active: 'חשבון פעיל', timestamp: 'זמן', date: 'תאריך', action: 'פעולה',
    description: 'תיאור', method: 'אופן', barcode: 'ברקוד', product: 'מוצר', qtyBefore: 'כמות לפני', qtyChange: 'שינוי בכמות',
    qtyAfter: 'כמות אחרי', unitsPerScan: 'יחידות לסריקה', priceBefore: 'מחיר לפני (₪)', priceAfter: 'מחיר אחרי (₪)', reason: 'סיבה',
    session: 'ספירה', operationId: 'מזהה פעולה', count: 'כמות', metric: 'מדד', value: 'ערך', key: 'שדה',
  },
  metric: {
    scans: 'סריקות ברקוד', cameraScans: 'סריקות מצלמה', manualScans: 'סריקות ידניות', quantityOperations: 'פעולות כמות',
    unitsAdded: 'יחידות שנוספו', unitsRemoved: 'יחידות שהופחתו', netUnits: 'נטו יחידות', productsHandled: 'מוצרים שטופלו',
    productsCreated: 'מוצרים שנוצרו', corrections: 'תיקוני כמות', priceChanges: 'שינויי מחיר', totalActions: 'סך פעולות',
    totalEvents: 'רשומות ביומן', activeHours: 'שעות פעילות', avgScansPerHour: 'ממוצע סריקות לשעה', sessionsParticipated: 'ספירות',
    firstActivityAt: 'פעילות ראשונה', lastActivityAt: 'פעילות אחרונה', inventoryProducts: 'מוצרים במלאי', inventoryUnits: 'יחידות במלאי',
    inventoryValue: 'שווי המלאי (₪)', inventorySession: 'ספירה',
  },
  info: {
    report: 'דוח', generatedAt: 'הופק ב', timezone: 'אזור זמן', from: 'מתאריך', to: 'עד (לא כולל)', preset: 'טווח מוגדר',
    user: 'משתמש', session: 'ספירה', actions: 'פעולות', barcode: 'ברקוד', language: 'שפה', allTime: 'כל הזמן', all: 'הכול', rows: 'שורות',
  },
  report: {
    'user-comparison': 'השוואת משתמשים', 'user-activity': 'פעילות משתמש', 'audit-log': 'יומן פעולות',
    'daily-scans': 'סטטיסטיקת סריקות יומית', 'inventory-summary': 'סיכום פעילות מלאי',
  },
  yes: 'כן',
  no: 'לא',
};

export const labelsFor = (lang: Locale): Labels => (lang === 'he' ? HE : EN);

// --- sheet helpers ------------------------------------------------------------------------------------------------

type Cell = ExcelJS.CellValue;

interface Column<T> {
  key: string;
  header: string;
  width: number;
  format?: string;
  value: (row: T) => Cell;
}

const HEADER_FILL: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };

/** A table sheet: bold header (frozen), autofilter over the whole table, widths, per-cell number formats. */
function addTable<T>(workbook: ExcelJS.Workbook, name: string, columns: Column<T>[], rows: readonly T[], rtl: boolean): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet(name.slice(0, 31), {
    views: [{ state: 'frozen', ySplit: 1, ...(rtl ? { rightToLeft: true } : {}) }],
  });
  sheet.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width }));
  const header = sheet.getRow(1);
  header.font = { bold: true };
  header.fill = HEADER_FILL;
  header.alignment = { vertical: 'middle', horizontal: rtl ? 'right' : 'left', wrapText: true };
  header.height = 22;

  rows.forEach((row) => {
    const added = sheet.addRow(columns.map((c) => c.value(row)));
    columns.forEach((c, index) => {
      if (c.format) added.getCell(index + 1).numFmt = c.format;
    });
  });
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, rows.length + 1), column: columns.length } };
  return sheet;
}

const shekels = (agorot: number | null): number | null => (agorot === null ? null : agorot / 100);
const instant = (iso: string | null, tz: string): Date | null => (iso ? toExcelLocalDate(new Date(iso), tz) : null);

// --- column sets ---------------------------------------------------------------------------------------------------

function userColumns(l: Labels, tz: string): Column<UserComparisonRow>[] {
  const m = (key: keyof AnalyticsMetrics, width = 14): Column<UserComparisonRow> => ({
    key,
    header: l.metric[key],
    width,
    format: FORMAT_INT,
    value: (r) => r.metrics[key],
  });
  return [
    { key: 'username', header: l.col.username, width: 18, value: (r) => r.user.username },
    { key: 'displayName', header: l.col.displayName, width: 24, value: (r) => r.user.displayName },
    { key: 'active', header: l.col.active, width: 13, value: (r) => (r.user.isActive ? l.yes : l.no) },
    m('scans'),
    m('cameraScans'),
    m('manualScans'),
    m('productsHandled'),
    m('unitsAdded'),
    m('unitsRemoved'),
    m('netUnits'),
    m('quantityOperations'),
    m('corrections'),
    m('priceChanges'),
    m('productsCreated'),
    m('totalActions'),
    m('activeHours'),
    { key: 'avgScansPerHour', header: l.metric.avgScansPerHour, width: 16, format: FORMAT_DECIMAL, value: (r) => r.metrics.avgScansPerHour },
    m('sessionsParticipated'),
    { key: 'firstActivityAt', header: l.metric.firstActivityAt, width: 20, format: FORMAT_DATETIME, value: (r) => instant(r.metrics.firstActivityAt, tz) },
    { key: 'lastActivityAt', header: l.metric.lastActivityAt, width: 20, format: FORMAT_DATETIME, value: (r) => instant(r.metrics.lastActivityAt, tz) },
  ];
}

function dailyColumns(l: Labels): Column<DailyPoint>[] {
  const n = (key: keyof DailyPoint, header: string): Column<DailyPoint> => ({
    key,
    header,
    width: 15,
    format: FORMAT_INT,
    value: (r) => r[key],
  });
  return [
    {
      key: 'date',
      header: l.col.date,
      width: 14,
      format: FORMAT_DATE,
      value: (r) => {
        const [y, mo, d] = r.date.split('-').map(Number) as [number, number, number];
        return new Date(Date.UTC(y, mo - 1, d));
      },
    },
    n('scans', l.metric.scans),
    n('cameraScans', l.metric.cameraScans),
    n('manualScans', l.metric.manualScans),
    n('quantityOperations', l.metric.quantityOperations),
    n('unitsAdded', l.metric.unitsAdded),
    n('unitsRemoved', l.metric.unitsRemoved),
    n('netUnits', l.metric.netUnits),
    n('actions', l.metric.totalActions),
  ];
}

interface EntryRow {
  entry: TimelineEntry;
  username: string;
  displayName: string;
}

function entryColumns(l: Labels, lang: Locale, tz: string, withUser: boolean): Column<EntryRow>[] {
  const user: Column<EntryRow>[] = withUser
    ? [
        { key: 'username', header: l.col.username, width: 16, value: (r) => r.username },
        { key: 'displayName', header: l.col.displayName, width: 22, value: (r) => r.displayName },
      ]
    : [];
  return [
    { key: 'timestamp', header: l.col.timestamp, width: 20, format: FORMAT_DATETIME, value: (r) => toExcelLocalDate(new Date(r.entry.at), tz) },
    ...user,
    { key: 'action', header: l.col.action, width: 22, value: (r) => r.entry.action },
    { key: 'description', header: l.col.description, width: 56, value: (r) => describeAuditEvent(r.entry, lang) },
    { key: 'method', header: l.col.method, width: 11, value: (r) => r.entry.method },
    { key: 'barcode', header: l.col.barcode, width: 17, value: (r) => r.entry.barcode },
    { key: 'product', header: l.col.product, width: 28, value: (r) => r.entry.productName },
    { key: 'qtyBefore', header: l.col.qtyBefore, width: 14, format: FORMAT_INT, value: (r) => r.entry.qtyBefore },
    { key: 'qtyChange', header: l.col.qtyChange, width: 14, format: FORMAT_INT, value: (r) => r.entry.qtyDelta },
    { key: 'qtyAfter', header: l.col.qtyAfter, width: 14, format: FORMAT_INT, value: (r) => r.entry.qtyAfter },
    { key: 'unitsPerScan', header: l.col.unitsPerScan, width: 14, format: FORMAT_INT, value: (r) => r.entry.unitsPerScan },
    { key: 'priceBefore', header: l.col.priceBefore, width: 16, format: EXCEL_CURRENCY_FORMAT, value: (r) => shekels(r.entry.priceBeforeAgorot) },
    { key: 'priceAfter', header: l.col.priceAfter, width: 16, format: EXCEL_CURRENCY_FORMAT, value: (r) => shekels(r.entry.priceAfterAgorot) },
    { key: 'reason', header: l.col.reason, width: 28, value: (r) => r.entry.reason },
    { key: 'session', header: l.col.session, width: 24, value: (r) => r.entry.countSessionName },
    { key: 'operationId', header: l.col.operationId, width: 38, value: (r) => r.entry.operationId },
  ];
}

interface MetricLine {
  label: string;
  value: Cell;
  format?: string;
}

function metricLines(l: Labels, m: AnalyticsMetrics, tz: string): MetricLine[] {
  const int = (key: keyof AnalyticsMetrics): MetricLine => ({ label: l.metric[key], value: m[key], format: FORMAT_INT });
  return [
    int('scans'),
    int('cameraScans'),
    int('manualScans'),
    int('quantityOperations'),
    int('unitsAdded'),
    int('unitsRemoved'),
    int('netUnits'),
    int('productsHandled'),
    int('productsCreated'),
    int('corrections'),
    int('priceChanges'),
    int('totalActions'),
    int('totalEvents'),
    int('activeHours'),
    { label: l.metric.avgScansPerHour, value: m.avgScansPerHour, format: FORMAT_DECIMAL },
    int('sessionsParticipated'),
    { label: l.metric.firstActivityAt, value: instant(m.firstActivityAt, tz), format: FORMAT_DATETIME },
    { label: l.metric.lastActivityAt, value: instant(m.lastActivityAt, tz), format: FORMAT_DATETIME },
  ];
}

function addLines(workbook: ExcelJS.Workbook, name: string, l: Labels, lines: MetricLine[], rtl: boolean): ExcelJS.Worksheet {
  const columns: Column<MetricLine>[] = [
    { key: 'metric', header: l.col.metric, width: 34, value: (r) => r.label },
    { key: 'value', header: l.col.value, width: 24, value: (r) => r.value },
  ];
  const sheet = addTable(workbook, name, columns, lines, rtl);
  lines.forEach((line, index) => {
    const cell = sheet.getRow(index + 2).getCell(2);
    if (line.format) cell.numFmt = line.format;
    cell.alignment = { horizontal: rtl ? 'right' : 'left' };
  });
  return sheet;
}

// --- report info ---------------------------------------------------------------------------------------------------

async function addInfoSheet(
  ctx: AppContext,
  workbook: ExcelJS.Workbook,
  l: Labels,
  report: AnalyticsReport,
  filter: ResolvedFilter,
  lang: Locale,
  rows: number,
  rtl: boolean,
): Promise<void> {
  const tz = filter.range.timezone;
  const [user, session] = await Promise.all([
    filter.userId ? ctx.prisma.user.findUnique({ where: { id: filter.userId } }) : null,
    filter.countSessionId ? ctx.prisma.countSession.findUnique({ where: { id: filter.countSessionId } }) : null,
  ]);
  const local = (date: Date | null): Cell => (date ? toExcelLocalDate(date, tz) : l.info.allTime);
  const lines: MetricLine[] = [
    { label: l.info.report, value: l.report[report] },
    { label: l.info.generatedAt, value: toExcelLocalDate(ctx.now(), tz), format: FORMAT_DATETIME },
    { label: l.info.timezone, value: tz },
    { label: l.info.preset, value: filter.range.preset ?? l.info.allTime },
    { label: l.info.from, value: local(filter.range.from), format: FORMAT_DATETIME },
    { label: l.info.to, value: local(filter.range.to), format: FORMAT_DATETIME },
    { label: l.info.user, value: user ? `${user.displayName} (${user.username})` : l.info.all },
    { label: l.info.session, value: session ? session.name : l.info.all },
    { label: l.info.actions, value: filter.actions ? filter.actions.join(', ') : l.info.all },
    { label: l.info.barcode, value: filter.barcode ?? l.info.all },
    { label: l.info.language, value: lang },
    { label: l.info.rows, value: rows, format: FORMAT_INT },
  ];
  const columns: Column<MetricLine>[] = [
    { key: 'key', header: l.col.key, width: 24, value: (r) => r.label },
    { key: 'value', header: l.col.value, width: 46, value: (r) => r.value },
  ];
  const sheet = addTable(workbook, l.sheet.info, columns, lines, rtl);
  lines.forEach((line, index) => {
    const cell = sheet.getRow(index + 2).getCell(2);
    if (line.format) cell.numFmt = line.format;
    cell.alignment = { horizontal: rtl ? 'right' : 'left' };
  });
}

// --- reports ---------------------------------------------------------------------------------------------------------

export interface BuiltReport {
  buffer: Buffer;
  /** Data rows of the main sheet (stored in the REPORT_EXPORT audit event). */
  rows: number;
  filename: string;
}

async function loadEntries(db: Db, filter: ResolvedFilter, order: 'asc' | 'desc'): Promise<EntryRow[]> {
  const where = prismaWhere(filter);
  const total = await db.auditEvent.count({ where });
  if (total > MAX_AUDIT_EXPORT_ROWS) {
    throw Errors.unprocessable('Too many rows to export: narrow the date range or the filter', {
      rows: total,
      max: MAX_AUDIT_EXPORT_ROWS,
    });
  }
  const rows = await db.auditEvent.findMany({
    where,
    orderBy: [{ createdAt: order }, { id: order }],
    include: eventInclude,
  });
  const entries = await toTimelineEntries(db, rows, filter.range.timezone);
  return entries.map((entry, index) => ({
    entry,
    username: rows[index]?.username ?? '',
    displayName: rows[index]?.displayName ?? '',
  }));
}

/** `stockcounter-<report>-<local date>.xlsx` (ASCII only: it goes into a header). */
export function reportFilename(report: AnalyticsReport, now: Date, timezone: string): string {
  return `stockcounter-${report}-${localParts(now, timezone).date}.xlsx`;
}

/** Build one report as an .xlsx file in memory. `lang` decides the labels and the sheet direction (he = right to left). */
export async function buildReport(
  ctx: AppContext,
  report: AnalyticsReport,
  filter: ResolvedFilter,
  lang: Locale,
): Promise<BuiltReport> {
  const l = labelsFor(lang);
  const rtl = lang === 'he';
  const tz = filter.range.timezone;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'StockCounter';
  workbook.created = ctx.now();
  let rows = 0;

  switch (report) {
    case 'user-comparison': {
      const { rows: users } = await getUserComparisonRows(ctx, filter);
      addTable(workbook, l.sheet.users, userColumns(l, tz), users, rtl);
      rows = users.length;
      break;
    }
    case 'user-activity': {
      if (!filter.userId) throw Errors.validation('userId is required for the user-activity report');
      const detail = await getUserDetail(ctx, filter, filter.userId);
      const entries = await loadEntries(ctx.prisma, forUser(filter, filter.userId), 'asc');
      addLines(workbook, l.sheet.summary, l, [{ label: l.col.displayName, value: `${detail.user.displayName} (${detail.user.username})` }, ...metricLines(l, detail.metrics, tz)], rtl);
      addTable(workbook, l.sheet.daily, dailyColumns(l), detail.charts.daily, rtl);
      addTable(workbook, l.sheet.activity, entryColumns(l, lang, tz, false), entries, rtl);
      rows = entries.length;
      break;
    }
    case 'audit-log': {
      const entries = await loadEntries(ctx.prisma, filter, 'desc');
      addTable(workbook, l.sheet.auditLog, entryColumns(l, lang, tz, true), entries, rtl);
      rows = entries.length;
      break;
    }
    case 'daily-scans': {
      const { charts } = await getCharts(ctx, filter);
      addTable(workbook, l.sheet.dailyScans, dailyColumns(l), charts.daily, rtl);
      rows = charts.daily.length;
      break;
    }
    case 'inventory-summary': {
      const [kpis, charts, comparison] = await Promise.all([getKpis(ctx, filter), getCharts(ctx, filter), getUserComparisonRows(ctx, filter)]);
      const lines = metricLines(l, kpis.metrics, tz);
      if (kpis.inventory) {
        lines.push(
          { label: l.metric.inventorySession, value: kpis.inventory.countSessionName },
          { label: l.metric.inventoryProducts, value: kpis.inventory.products, format: FORMAT_INT },
          { label: l.metric.inventoryUnits, value: kpis.inventory.units, format: FORMAT_INT },
          { label: l.metric.inventoryValue, value: shekels(kpis.inventory.valueAgorot), format: EXCEL_CURRENCY_FORMAT },
        );
      }
      addLines(workbook, l.sheet.summary, l, lines, rtl);
      addTable(workbook, l.sheet.byUser, userColumns(l, tz), comparison.rows, rtl);
      addTable(workbook, l.sheet.byDay, dailyColumns(l), charts.charts.daily, rtl);
      const actionColumns: Column<{ action: AuditAction; count: number }>[] = [
        { key: 'action', header: l.col.action, width: 26, value: (r) => r.action },
        { key: 'count', header: l.col.count, width: 14, format: FORMAT_INT, value: (r) => r.count },
      ];
      addTable(workbook, l.sheet.actions, actionColumns, charts.charts.actions, rtl);
      rows = lines.length;
      break;
    }
  }

  await addInfoSheet(ctx, workbook, l, report, filter, lang, rows, rtl);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return { buffer, rows, filename: reportFilename(report, ctx.now(), tz) };
}

export { describeFilter };
