import { Writable } from 'node:stream';
import Database from 'better-sqlite3';
import ExcelJS from 'exceljs';
import {
  EXCEL_CURRENCY_FORMAT,
  EXPORT_HEADERS,
  EXPORT_MAX_ACTIVITY_ROWS,
  EXPORT_SHEET_NAMES,
  SUMMARY_LABELS,
  localeSchema,
} from '@stockcounter/shared';
import type { ExportQuery, Locale, UserMetricsRow } from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { getSetting } from '../../db/app-settings.js';
import { withTransaction } from '../../db/transaction.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';
import { databaseFile } from '../backup/files.js';
import { queryUserMetrics } from './user-metrics.js';

const DATE_FORMAT = 'yyyy-mm-dd hh:mm:ss';
const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE0E7FF' } } as const;
const ACTIVITY_BATCH = 2000;

export interface ExportResult {
  buffer: Buffer;
  fileName: string;
  countSessionId: string;
  lang: Locale;
  rows: { inventory: number; activity: number; users: number | null };
  /** Activity events that were not written (more than EXPORT_MAX_ACTIVITY_ROWS). */
  omittedActivity: number;
}

/**
 * A Date whose UTC clock reads the wall-clock time in `timeZone`: spreadsheets store dates without a zone, so this
 * is how the sheet shows Jerusalem time to a person in Jerusalem (the Summary sheet names the zone).
 */
function wallClockConverter(timeZone: string): (value: string | Date) => Date {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return (value) => {
    const parts = format.formatToParts(typeof value === 'string' ? new Date(value) : value);
    const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return new Date(Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')));
  };
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function money(agorot: number | null): number | null {
  return agorot === null ? null : agorot / 100;
}

function addHeaderRow(sheet: ExcelJS.Worksheet, titles: readonly string[], rtl: boolean): void {
  const row = sheet.addRow([...titles]);
  row.font = { bold: true };
  row.fill = HEADER_FILL;
  row.alignment = { vertical: 'middle', horizontal: rtl ? 'right' : 'left', wrapText: true };
  row.commit();
}

/** Add a row with per-column number formats, then flush it (streaming writer). */
function addFormattedRow(sheet: ExcelJS.Worksheet, values: Array<string | number | Date | null>, formats: ReadonlyArray<string | undefined>): void {
  const row = sheet.addRow(values);
  formats.forEach((format, index) => {
    if (format) row.getCell(index + 1).numFmt = format;
  });
  row.commit();
}

function slug(text: string): string {
  const cleaned = text.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 60) || 'session';
}

interface SessionRow {
  id: string;
  name: string;
  status: string;
  createdAt: string;
  startedAt: string;
  endedAt: string | null;
}

const STATUS_LABELS: Record<Locale, Record<string, string>> = {
  en: { ACTIVE: 'Active', COMPLETED: 'Completed', ARCHIVED: 'Archived' },
  he: { ACTIVE: 'פעילה', COMPLETED: 'הושלמה', ARCHIVED: 'בארכיון' },
};

/**
 * Build the four-sheet workbook of SPEC section 13 for one inventory session (active or historical).
 *
 * The data is read through a SEPARATE read-only SQLite connection inside one read transaction (WAL snapshot): the
 * export is internally consistent, never blocks the people who are counting, and never sees another request's
 * uncommitted rows. The workbook is written with ExcelJS's streaming writer, so a session with a very large
 * activity log does not have to fit in memory as an object model.
 */
export async function buildExport(ctx: AppContext, actor: Actor, query: ExportQuery): Promise<ExportResult> {
  const user = await ctx.prisma.user.findUnique({ where: { id: actor.userId }, select: { locale: true } });
  const parsedLocale = localeSchema.safeParse(query.lang ?? user?.locale);
  const lang: Locale = parsedLocale.success ? parsedLocale.data : 'he';
  const timeZone = await getSetting(ctx.prisma, 'app.timezone');
  const rtl = lang === 'he';
  const toWall = wallClockConverter(timeZone);
  const names = EXPORT_SHEET_NAMES[lang];
  const headers = EXPORT_HEADERS[lang];
  const labels = SUMMARY_LABELS[lang];
  const includeUsers = actor.role === 'ADMIN';

  const reader = new Database(databaseFile(ctx.config), { readonly: true, fileMustExist: true });
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  let began = false;
  try {
    reader.exec('BEGIN');
    began = true;

    // A session in the trash cannot be exported (404), and the default never picks one.
    const columns = 'SELECT "id", "name", "status", "createdAt", "startedAt", "endedAt" FROM "CountSession" WHERE "deletedAt" IS NULL';
    const session = (
      query.countSessionId
        ? reader.prepare(`${columns} AND "id" = ?`).get(query.countSessionId)
        : reader.prepare(`${columns} AND "status" = 'ACTIVE' LIMIT 1`).get()
    ) as SessionRow | undefined;
    if (!session) throw Errors.notFound('Inventory session');

    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: sink, useStyles: true, useSharedStrings: false });
    workbook.creator = 'StockCounter';

    // --- Sheet 1: Inventory
    const inventory = workbook.addWorksheet(names.inventory, { views: [{ state: 'frozen', ySplit: 1, rightToLeft: rtl }] });
    inventory.columns = [{ width: 18 }, { width: 44 }, { width: 14 }, { width: 11 }, { width: 16 }, { width: 24 }, { width: 22 }];
    addHeaderRow(inventory, headers.inventory, rtl);
    const products = reader
      .prepare(
        `SELECT p."primaryBarcode" AS barcode, p."name" AS name, p."unitPriceAgorot" AS price, p."quantity" AS quantity,
                p."updatedAt" AS updatedAt, COALESCE(u."displayName", '') AS updatedBy
         FROM "Product" p LEFT JOIN "User" u ON u."id" = p."updatedById"
         WHERE p."countSessionId" = ?
         ORDER BY p."name" COLLATE NOCASE, p."primaryBarcode"`,
      )
      .all(session.id) as Array<{ barcode: string; name: string; price: number; quantity: number; updatedAt: string; updatedBy: string }>;
    for (const product of products) {
      addFormattedRow(
        inventory,
        [product.barcode, product.name, money(product.price), product.quantity, money(product.price * product.quantity), product.updatedBy, toWall(product.updatedAt)],
        ['@', undefined, EXCEL_CURRENCY_FORMAT, '0', EXCEL_CURRENCY_FORMAT, undefined, DATE_FORMAT],
      );
    }
    inventory.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1 + products.length, column: headers.inventory.length } };
    inventory.commit();

    // --- Sheet 2: Activity Log (chronological, in batches by keyset so memory stays flat)
    const activity = workbook.addWorksheet(names.activity, { views: [{ state: 'frozen', ySplit: 1, rightToLeft: rtl }] });
    activity.columns = [{ width: 21 }, { width: 18 }, { width: 22 }, { width: 18 }, { width: 40 }, { width: 13 }, { width: 11 }, { width: 14 }, { width: 12 }];
    addHeaderRow(activity, headers.activity, rtl);
    const totalActivity = (reader.prepare('SELECT COUNT(*) AS c FROM "AuditEvent" WHERE "countSessionId" = ?').get(session.id) as { c: number }).c;
    const page = reader.prepare(
      `SELECT e."id" AS id, e."createdAt" AS createdAt, e."username" AS username, e."action" AS action, e."barcode" AS barcode,
              p."name" AS productName, e."qtyBefore" AS qtyBefore, e."qtyAfter" AS qtyAfter,
              e."priceBeforeAgorot" AS priceBefore, e."priceAfterAgorot" AS priceAfter
       FROM "AuditEvent" e LEFT JOIN "Product" p ON p."id" = e."productId"
       WHERE e."countSessionId" = @session AND (e."createdAt" > @createdAt OR (e."createdAt" = @createdAt AND e."id" > @id))
       ORDER BY e."createdAt", e."id" LIMIT @limit`,
    );
    let written = 0;
    let cursor = { createdAt: '', id: '' };
    for (;;) {
      const batch = page.all({ session: session.id, createdAt: cursor.createdAt, id: cursor.id, limit: Math.min(ACTIVITY_BATCH, EXPORT_MAX_ACTIVITY_ROWS - written) }) as Array<{
        id: string;
        createdAt: string;
        username: string;
        action: string;
        barcode: string | null;
        productName: string | null;
        qtyBefore: number | null;
        qtyAfter: number | null;
        priceBefore: number | null;
        priceAfter: number | null;
      }>;
      if (batch.length === 0) break;
      for (const event of batch) {
        addFormattedRow(
          activity,
          [toWall(event.createdAt), event.username, event.action, event.barcode, event.productName, event.qtyBefore, event.qtyAfter, money(event.priceBefore), money(event.priceAfter)],
          [DATE_FORMAT, undefined, undefined, '@', undefined, '0', '0', EXCEL_CURRENCY_FORMAT, EXCEL_CURRENCY_FORMAT],
        );
      }
      written += batch.length;
      const last = batch[batch.length - 1]!;
      cursor = { createdAt: last.createdAt, id: last.id };
      if (written >= EXPORT_MAX_ACTIVITY_ROWS || batch.length < ACTIVITY_BATCH) break;
      await yieldToEventLoop();
    }
    activity.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1 + written, column: headers.activity.length } };
    activity.commit();
    const omittedActivity = Math.max(0, totalActivity - written);

    // --- Sheet 3: Summary
    const summary = workbook.addWorksheet(names.summary, { views: [{ state: 'frozen', ySplit: 1, rightToLeft: rtl }] });
    summary.columns = [{ width: 34 }, { width: 36 }];
    addHeaderRow(summary, headers.summary, rtl);
    const totals = reader
      .prepare(
        `SELECT COUNT(*) AS products, COALESCE(SUM("quantity"), 0) AS units, COALESCE(SUM("quantity" * "unitPriceAgorot"), 0) AS value
         FROM "Product" WHERE "countSessionId" = ?`,
      )
      .get(session.id) as { products: number; units: number; value: number };
    const scans = (reader.prepare(`SELECT COUNT(*) AS c FROM "AuditEvent" WHERE "countSessionId" = ? AND "action" = 'BARCODE_SCAN'`).get(session.id) as { c: number }).c;
    const users = (reader.prepare('SELECT COUNT(DISTINCT "userId") AS c FROM "AuditEvent" WHERE "countSessionId" = ?').get(session.id) as { c: number }).c;
    const exporter = reader.prepare('SELECT "displayName" FROM "User" WHERE "id" = ?').get(actor.userId) as { displayName: string } | undefined;
    const summaryRows: Array<[string, string | number | Date | null, string?]> = [
      [labels.sessionName, session.name],
      [labels.status, STATUS_LABELS[lang][session.status] ?? session.status],
      [labels.createdAt, toWall(session.createdAt), DATE_FORMAT],
      [labels.startedAt, toWall(session.startedAt), DATE_FORMAT],
      [labels.endedAt, session.endedAt ? toWall(session.endedAt) : null, DATE_FORMAT],
      [labels.totalProducts, totals.products, '0'],
      [labels.totalUnits, totals.units, '0'],
      [labels.totalValue, money(totals.value), EXCEL_CURRENCY_FORMAT],
      [labels.totalScans, scans, '0'],
      [labels.totalUsers, users, '0'],
      [labels.timezone, timeZone],
      [labels.exportedAt, toWall(ctx.now()), DATE_FORMAT],
      [labels.exportedBy, exporter?.displayName ?? actor.displayName],
      ...(omittedActivity > 0 ? ([[labels.truncatedNote, omittedActivity, '0']] as Array<[string, number, string]>) : []),
    ];
    for (const [label, value, format] of summaryRows) addFormattedRow(summary, [label, value], [undefined, format]);
    summary.commit();

    // --- Sheet 4: User Analytics (administrators only: it is analytics)
    let userRows: UserMetricsRow[] | null = null;
    if (includeUsers) {
      userRows = await queryUserMetrics(ctx, session.id); // session C's analytics service: same numbers as the Analytics page
      const sheet = workbook.addWorksheet(names.users, { views: [{ state: 'frozen', ySplit: 1, rightToLeft: rtl }] });
      sheet.columns = [{ width: 30 }, { width: 12 }, { width: 16 }, { width: 15 }, { width: 15 }, { width: 12 }, { width: 14 }, { width: 14 }];
      addHeaderRow(sheet, headers.users, rtl);
      for (const row of userRows) {
        addFormattedRow(
          sheet,
          [`${row.displayName} (${row.username})`, row.scans, row.productsHandled, row.unitsAdded, row.unitsRemoved, row.corrections, row.priceChanges, row.totalActions],
          [undefined, '0', '0', '0', '0', '0', '0', '0'],
        );
      }
      sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1 + userRows.length, column: headers.users.length } };
      sheet.commit();
    }

    await workbook.commit();
    reader.exec('COMMIT');
    began = false;

    const date = toWall(ctx.now()).toISOString().slice(0, 10).replaceAll('-', '');
    return {
      buffer: Buffer.concat(chunks),
      fileName: `stockcounter-${slug(session.name)}-${date}.xlsx`,
      countSessionId: session.id,
      lang,
      rows: { inventory: products.length, activity: written, users: userRows ? userRows.length : null },
      omittedActivity,
    };
  } finally {
    if (began) reader.exec('ROLLBACK');
    reader.close();
  }
}

/** Record the export in the audit trail. Done BEFORE the file is sent, so no export leaves without its event. */
export async function recordExport(ctx: AppContext, actor: Actor, result: ExportResult): Promise<void> {
  await withTransaction(ctx.prisma, async (tx, after) => {
    await auditService.record(
      tx,
      {
        operationId: newOperationId(),
        actor,
        action: 'EXCEL_EXPORT',
        countSessionId: result.countSessionId,
        method: 'MANUAL',
        newValue: { fileName: result.fileName, lang: result.lang, rows: result.rows, omittedActivity: result.omittedActivity },
      },
      { after, realtime: ctx.realtime },
    );
  });
}
