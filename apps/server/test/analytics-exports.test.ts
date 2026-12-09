/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ANALYTICS_REPORTS, EXCEL_CURRENCY_FORMAT, XLSX_MIME } from '@stockcounter/shared';
import { RANGE, buildScenario } from './helpers/analytics-scenario.js';
import type { Scenario } from './helpers/analytics-scenario.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';

let t: TestApp;
let s: Scenario;

beforeAll(async () => {
  t = await createTestApp();
  s = await buildScenario(t);
});
afterAll(async () => {
  await t.close();
});

function binary(res: NodeJS.ReadableStream, callback: (error: Error | null, body: Buffer) => void): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

/** GET an export and read the .xlsx back with ExcelJS. */
async function download(report: string, query: Record<string, string> = {}) {
  const res = await s.admin.agent
    .get(`/api/analytics/exports/${report}`)
    .query({ ...RANGE, ...query })
    .buffer(true)
    .parse(binary as never);
  if (res.status !== 200) return { res, workbook: null };
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(res.body);
  return { res, workbook };
}

/** The sheet as an array of objects keyed by its header text. */
function table(sheet: ExcelJS.Worksheet): Array<Record<string, ExcelJS.CellValue>> {
  const headers = (sheet.getRow(1).values as ExcelJS.CellValue[]).slice(1).map(String);
  const rows: Array<Record<string, ExcelJS.CellValue>> = [];
  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const values = (sheet.getRow(r).values as ExcelJS.CellValue[]).slice(1);
    rows.push(Object.fromEntries(headers.map((h, i) => [h, values[i] ?? null])));
  }
  return rows;
}

/** `A1:Q20`-style range of the sheet's autofilter, whatever form ExcelJS reads it in. */
function filterRange(sheet: ExcelJS.Worksheet): { from: { row: number; column: number }; to: { row: number; column: number } } {
  const filter = sheet.autoFilter as unknown;
  if (typeof filter === 'string') {
    const [a, b] = filter.split(':') as [string, string];
    const decode = (ref: string) => {
      const m = /^([A-Z]+)(\d+)$/.exec(ref) as RegExpExecArray;
      const letters = m[1] as string;
      const column = [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
      return { row: Number(m[2]), column };
    };
    return { from: decode(a), to: decode(b) };
  }
  return filter as { from: { row: number; column: number }; to: { row: number; column: number } };
}

function expectTableLayout(sheet: ExcelJS.Worksheet, rtl: boolean) {
  const view = sheet.views[0] as { state?: string; ySplit?: number; rightToLeft?: boolean };
  expect(view.state, `${sheet.name} frozen`).toBe('frozen');
  expect(view.ySplit).toBe(1);
  expect(Boolean(view.rightToLeft), `${sheet.name} rtl`).toBe(rtl);
  const header = sheet.getRow(1);
  for (let c = 1; c <= sheet.columnCount; c += 1) {
    expect(header.getCell(c).font?.bold, `${sheet.name} header ${c} bold`).toBe(true);
    expect(sheet.getColumn(c).width ?? 0, `${sheet.name} width ${c}`).toBeGreaterThan(5);
  }
  const range = filterRange(sheet);
  expect(range.from).toEqual({ row: 1, column: 1 });
  expect(range.to.column).toBe(sheet.columnCount);
  expect(range.to.row).toBe(Math.max(1, sheet.rowCount));
}

describe('Excel exports (SPEC §11G)', () => {
  it('user comparison: values, number formats, bold frozen autofiltered header, English sheet', async () => {
    const { res, workbook } = await download('user-comparison', { lang: 'en' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain(XLSX_MIME);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="stockcounter-user-comparison-\d{4}-\d{2}-\d{2}\.xlsx"$/);
    const sheet = (workbook as ExcelJS.Workbook).getWorksheet('Users') as ExcelJS.Worksheet;
    expect(sheet).toBeTruthy();
    expectTableLayout(sheet, false);

    const rows = table(sheet);
    const alice = rows.find((r) => r.Username === 'alice') as Record<string, ExcelJS.CellValue>;
    expect(alice).toMatchObject({
      'Display name': 'Alice Cohen',
      'Barcode scans': 2,
      'Camera scans': 1,
      'Manual scans': 1,
      'Products handled': 4,
      'Units added': 25,
      'Units removed': 5,
      'Net units': 20,
      'Quantity operations': 4,
      'Quantity corrections': 1,
      'Price changes': 1,
      'Products created': 1,
      'Total actions': 11,
      'Active hours': 4,
      'Avg scans per hour': 0.5,
    });
    // Times are the Israel wall clock (22:30Z = 00:30 the next day), stored as a floating date.
    expect((alice['Last activity'] as Date).toISOString()).toBe('2026-03-11T00:30:00.000Z');
    expect((alice['First activity'] as Date).toISOString()).toBe('2026-03-10T09:55:00.000Z');
    const aliceRow = rows.indexOf(alice) + 2;
    const col = (name: string) => (sheet.getRow(1).values as ExcelJS.CellValue[]).indexOf(name);
    expect(sheet.getRow(aliceRow).getCell(col('Barcode scans')).numFmt).toBe('#,##0');
    expect(sheet.getRow(aliceRow).getCell(col('Avg scans per hour')).numFmt).toBe('#,##0.00');
    expect(sheet.getRow(aliceRow).getCell(col('Last activity')).numFmt).toBe('yyyy-mm-dd hh:mm:ss');

    // The report equals the screen: the Total actions column sums to the global KPI.
    const kpis = await s.admin.agent.get('/api/analytics/kpis').query(RANGE);
    expect(rows.reduce((n, r) => n + (r['Total actions'] as number), 0)).toBe(kpis.body.metrics.totalActions);
    expect(rows.reduce((n, r) => n + (r['Barcode scans'] as number), 0)).toBe(kpis.body.metrics.scans);

    // The info sheet records what was exported.
    const info = table((workbook as ExcelJS.Workbook).getWorksheet('Report info') as ExcelJS.Worksheet);
    expect(info.find((r) => r.Field === 'Report')?.Value).toBe('User comparison');
    expect(info.find((r) => r.Field === 'Rows')?.Value).toBe(rows.length);
    expect(info.find((r) => r.Field === 'Timezone')?.Value).toBe('Asia/Jerusalem');
  });

  it('Hebrew requests get Hebrew labels and a right-to-left sheet view (everything else stays the same)', async () => {
    const { workbook } = await download('user-comparison', { lang: 'he' });
    const sheet = (workbook as ExcelJS.Workbook).getWorksheet('משתמשים') as ExcelJS.Worksheet;
    expect(sheet).toBeTruthy();
    expectTableLayout(sheet, true);
    const alice = table(sheet).find((r) => r['שם משתמש'] === 'alice');
    expect(alice).toMatchObject({ 'סריקות ברקוד': 2, 'סך פעולות': 11 });
    for (const worksheet of (workbook as ExcelJS.Workbook).worksheets) {
      expect((worksheet.views[0] as { rightToLeft?: boolean }).rightToLeft, worksheet.name).toBe(true);
    }
  });

  it('falls back to Accept-Language when the request has no lang', async () => {
    const res = await s.admin.agent
      .get('/api/analytics/exports/daily-scans')
      .query(RANGE)
      .set('Accept-Language', 'en-US,en;q=0.9')
      .buffer(true)
      .parse(binary as never);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(res.body);
    expect(workbook.getWorksheet('Daily scans')).toBeTruthy();
  });

  it('audit log: every filtered row, ₪ cells as shekel numbers with the currency format, readable descriptions', async () => {
    const { workbook } = await download('audit-log', { lang: 'en', userId: s.alice.id });
    const sheet = (workbook as ExcelJS.Workbook).getWorksheet('Audit log') as ExcelJS.Worksheet;
    expectTableLayout(sheet, false);
    const rows = table(sheet);
    expect(rows).toHaveLength(15); // Alice's raw audit rows (an operation can have several), newest first
    expect(rows.map((r) => (r.Timestamp as Date).getTime())).toEqual([...rows.map((r) => (r.Timestamp as Date).getTime())].sort((a, b) => b - a));

    const header = sheet.getRow(1).values as ExcelJS.CellValue[];
    const priceRow = rows.findIndex((r) => r.Action === 'PRICE_CHANGE') + 2;
    const price = rows[priceRow - 2] as Record<string, ExcelJS.CellValue>;
    expect(price['Price before (₪)']).toBe(10); // 1000 agorot
    expect(price['Price after (₪)']).toBe(12);
    for (const name of ['Price before (₪)', 'Price after (₪)']) {
      expect(sheet.getRow(priceRow).getCell(header.indexOf(name)).numFmt).toBe(EXCEL_CURRENCY_FORMAT);
    }
    expect(EXCEL_CURRENCY_FORMAT).toContain('₪');
    expect(EXCEL_CURRENCY_FORMAT).toContain('#,##0.00');
    expect(price.Description).toBe('Changed price of “Olive Oil 1L”: ₪10.00 → ₪12.00');
    expect(price.Username).toBe('alice');
    expect(price['Inventory session']).toBe('March count');

    const add = rows.find((r) => r['Operation ID'] === 'a-add-1') as Record<string, ExcelJS.CellValue>;
    expect(add).toMatchObject({ Action: 'QTY_ADD', Barcode: '7290000000011', Product: 'Olive Oil 1L', 'Quantity before': 0, 'Quantity change': 20, 'Quantity after': 20, Method: 'CAMERA' });
    expect(add.Description).toBe('Increased quantity of “Olive Oil 1L” by 20 (0 → 20)');
    // 08:00:05Z is 10:00:05 in Israel (UTC+2 in March).
    expect((add.Timestamp as Date).toISOString()).toBe('2026-03-10T10:00:05.000Z');

    const all = table(((await download('audit-log', RANGE)).workbook as ExcelJS.Workbook).getWorksheet('יומן פעולות') as ExcelJS.Worksheet);
    expect(all).toHaveLength(19);
  });

  it('user activity: summary, daily table and the chronological activity of ONE user', async () => {
    const missing = await download('user-activity', { lang: 'en' });
    expect(missing.res.status).toBe(400);

    const { workbook } = await download('user-activity', { lang: 'en', userId: s.alice.id });
    const book = workbook as ExcelJS.Workbook;
    expect(book.worksheets.map((w) => w.name)).toEqual(['Summary', 'Daily', 'Activity', 'Report info']);
    for (const sheet of book.worksheets) expectTableLayout(sheet, false);

    const summary = table(book.getWorksheet('Summary') as ExcelJS.Worksheet);
    const metric = (name: string) => summary.find((r) => r.Metric === name)?.Value;
    expect([metric('Barcode scans'), metric('Quantity operations'), metric('Units added'), metric('Units removed'), metric('Total actions')]).toEqual([2, 4, 25, 5, 11]);

    const daily = table(book.getWorksheet('Daily') as ExcelJS.Worksheet);
    expect(daily.map((d) => d['Barcode scans'])).toEqual([1, 1]);
    expect(daily.map((d) => d['Units added'])).toEqual([25, 0]);

    const activity = table(book.getWorksheet('Activity') as ExcelJS.Worksheet);
    expect(activity).toHaveLength(15);
    expect(activity[0]).toMatchObject({ Action: 'LOGIN', Description: 'Logged in' });
    expect((activity[0]?.Timestamp as Date).toISOString()).toBe('2026-03-10T09:55:00.000Z');
    expect(activity.every((r) => r.Username === undefined)).toBe(true); // one user: no user columns
  });

  it('daily scan statistics: one row per local day, equal to the chart series', async () => {
    const { workbook } = await download('daily-scans', { lang: 'en' });
    const sheet = (workbook as ExcelJS.Workbook).getWorksheet('Daily scans') as ExcelJS.Worksheet;
    expectTableLayout(sheet, false);
    const rows = table(sheet);
    const charts = await s.admin.agent.get('/api/analytics/charts').query(RANGE);
    expect(rows).toHaveLength(charts.body.charts.daily.length);
    expect(rows.map((r) => r['Barcode scans'])).toEqual(charts.body.charts.daily.map((d: { scans: number }) => d.scans));
    expect(rows.map((r) => r['Units added'])).toEqual([25, 12]);
    expect(rows.map((r) => (r.Date as Date).toISOString().slice(0, 10))).toEqual(['2026-03-10', '2026-03-11']);
  });

  it('inventory activity summary: metrics, current inventory value in ₪, per user, per day, per action', async () => {
    await t.prisma.product.update({ where: { id: s.products.olive.id }, data: { quantity: 15, unitPriceAgorot: 3590 } });
    try {
      const { workbook } = await download('inventory-summary', { lang: 'en', countSessionId: s.session.id });
      const book = workbook as ExcelJS.Workbook;
      expect(book.worksheets.map((w) => w.name)).toEqual(['Summary', 'By user', 'By day', 'Actions', 'Report info']);
      for (const sheet of book.worksheets) expectTableLayout(sheet, false);

      const summarySheet = book.getWorksheet('Summary') as ExcelJS.Worksheet;
      const summary = table(summarySheet);
      const lineOf = (name: string) => summary.findIndex((r) => r.Metric === name) + 2;
      const value = summary.find((r) => r.Metric === 'Inventory value (₪)')?.Value;
      expect(value).toBe(538.5); // 15 x ₪35.90 + 3 products at quantity 0
      expect(summarySheet.getRow(lineOf('Inventory value (₪)')).getCell(2).numFmt).toBe(EXCEL_CURRENCY_FORMAT);
      expect(summary.find((r) => r.Metric === 'Inventory products')?.Value).toBe(4);
      expect(summary.find((r) => r.Metric === 'Inventory units')?.Value).toBe(15);
      expect(summary.find((r) => r.Metric === 'Barcode scans')?.Value).toBe(3);

      const actions = table(book.getWorksheet('Actions') as ExcelJS.Worksheet);
      expect(actions.find((r) => r.Action === 'QTY_ADD')?.Count).toBe(4);
      expect(table(book.getWorksheet('By user') as ExcelJS.Worksheet).find((r) => r.Username === 'bob')?.['Units added']).toBe(12);
    } finally {
      await t.prisma.product.update({ where: { id: s.products.olive.id }, data: { quantity: 0, unitPriceAgorot: 1000 } });
    }
  });

  it('writes a REPORT_EXPORT audit event for every export, and none for a refused one', async () => {
    const before = await t.prisma.auditEvent.count({ where: { action: 'REPORT_EXPORT' } });
    for (const report of ANALYTICS_REPORTS) {
      const query: Record<string, string> = { lang: 'en', countSessionId: s.session.id };
      if (report === 'user-activity') query.userId = s.bob.id;
      const { res } = await download(report, query);
      expect(res.status, report).toBe(200);
    }
    expect((await download('user-activity', {})).res.status).toBe(400);
    expect((await download('not-a-report', {})).res.status).toBe(400);
    expect((await download('audit-log', { from: '2026-03-12', to: '2026-03-10' })).res.status).toBe(400);

    const events = await t.prisma.auditEvent.findMany({ where: { action: 'REPORT_EXPORT' }, orderBy: { createdAt: 'asc' } });
    expect(events.length - before).toBe(ANALYTICS_REPORTS.length);
    const mine = events.slice(before);
    expect(mine.map((e) => (JSON.parse(e.meta ?? '{}') as { report: string }).report)).toEqual([...ANALYTICS_REPORTS]);
    expect(mine.every((e) => e.userId === s.admin.user.id && e.countSessionId === s.session.id)).toBe(true);
    const meta = JSON.parse(mine[2]?.meta ?? '{}'); // audit-log
    // 19 rows in the range, minus Alice's login (it has no inventory session, so the session filter drops it)
    expect(meta).toMatchObject({ report: 'audit-log', rows: 18, lang: 'en', filter: { timezone: 'Asia/Jerusalem' } });

    // ...and the export shows up in the admin's own timeline in plain words.
    const timeline = await s.admin.agent.get(`/api/analytics/users/${s.admin.user.id}/timeline`).query({ action: 'REPORT_EXPORT', order: 'asc', pageSize: 100 });
    expect(timeline.body.items.at(-1)).toMatchObject({ action: 'REPORT_EXPORT', reportName: 'inventory-summary' });
  });
});
