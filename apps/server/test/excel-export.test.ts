/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import type ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXCEL_CURRENCY_FORMAT, EXPORT_HEADERS, EXPORT_SHEET_NAMES } from '@stockcounter/shared';
import { buildExport } from '../src/modules/excel/export-service.js';
import { queryUserMetrics } from '../src/modules/excel/user-metrics.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { barcode, commitImportRequest, downloadExport, readWorkbook, uploadPreview } from './helpers/excel.js';
import { createCountSession, createProduct, createUserAndLogin, setupInventory } from './helpers/fixtures.js';

const rowValues = (sheet: ExcelJS.Worksheet, r: number): unknown[] => (sheet.getRow(r).values as unknown[]).slice(1);

/** ExcelJS returns the filter as 'A1:G3' or as a {from, to} object depending on how it was read. */
function filterRef(sheet: ExcelJS.Worksheet): string {
  const filter = sheet.autoFilter as unknown;
  if (typeof filter === 'string') return filter;
  const range = filter as { from: { row: number; column: number }; to: { row: number; column: number } };
  const letter = (column: number): string => String.fromCharCode(64 + column);
  return `${letter(range.from.column)}${range.from.row}:${letter(range.to.column)}${range.to.row}`;
}

describe('excel export', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  /** An ADMIN, an ACTIVE session with two products and a hand-built audit history of two users. */
  async function scenario() {
    const first = await setupInventory(t, { barcode: barcode(1), name: 'Milk', unitPriceAgorot: 690, quantity: 10 });
    const { user: a, session } = first;
    const bread = await createProduct(t, { countSessionId: session.id, userId: a.id, barcode: barcode(2), name: 'Bread', unitPriceAgorot: 1250, quantity: 3 });
    const second = await createUserAndLogin(t, { displayName: 'Dana Counter' });
    const b = second.user;
    const milk = first.product;

    let n = 0;
    const event = (user: typeof a, action: string, product: { id: string; primaryBarcode: string } | null, extra: Record<string, unknown> = {}, sessionId: string | null = session.id) => {
      n += 1;
      return t.prisma.auditEvent.create({
        data: {
          operationId: `op-${session.id}-${n}`,
          createdAt: new Date(Date.UTC(2026, 11, 1, 8, 15, 30) + n * 1000),
          userId: user.id,
          username: user.username,
          displayName: user.displayName,
          countSessionId: sessionId,
          productId: product?.id ?? null,
          barcode: product?.primaryBarcode ?? null,
          action,
          method: 'MANUAL',
          ...extra,
        },
      });
    };
    // user A
    await event(a, 'BARCODE_SCAN', milk);
    await event(a, 'BARCODE_SCAN', milk);
    await event(a, 'BARCODE_SCAN', bread);
    await event(a, 'QTY_ADD', milk, { qtyBefore: 10, qtyDelta: 5, qtyAfter: 15 });
    await event(a, 'QTY_ADD', milk, { qtyBefore: 15, qtyDelta: 20, qtyAfter: 35 });
    await event(a, 'QTY_REMOVE', milk, { qtyBefore: 35, qtyDelta: -3, qtyAfter: 32 });
    await event(a, 'QTY_CORRECTION', bread, { qtyBefore: 3, qtyDelta: -2, qtyAfter: 1, reason: 'miscount' });
    await event(a, 'QTY_SET', bread, { qtyBefore: 1, qtyDelta: 4, qtyAfter: 5 });
    await event(a, 'PRICE_CHANGE', bread, { priceBeforeAgorot: 1000, priceAfterAgorot: 1250 });
    await event(a, 'IMPORT_PRODUCT_CREATE', milk, { qtyBefore: 0, qtyDelta: 50, qtyAfter: 50 }); // not a QTY_* event: never "units added"
    // user B
    await event(b, 'BARCODE_SCAN', milk);
    await event(b, 'QTY_ADD', milk, { qtyBefore: 32, qtyDelta: 7, qtyAfter: 39 });
    // an event of another session and one without a session: they belong to neither sheet
    const other = await createCountSession(t, a.id, { status: 'COMPLETED' });
    await event(a, 'BARCODE_SCAN', null, {}, other.id);
    await event(a, 'LOGIN', null, {}, null);
    return { ...first, a, b, session, milk, bread, bAgent: second.agent, otherSession: other };
  }

  it('writes the four sheets of SPEC 13 with formats, widths, bold headers, filters and a frozen header row (English)', async () => {
    const s = await scenario();
    const { res, buffer } = await downloadExport(s.agent, { lang: 'en' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="?stockcounter-.*\.xlsx"?$/);
    const workbook = await readWorkbook(buffer);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(Object.values(EXPORT_SHEET_NAMES.en));

    const [inventory, activity, summary, users] = workbook.worksheets as [ExcelJS.Worksheet, ExcelJS.Worksheet, ExcelJS.Worksheet, ExcelJS.Worksheet];
    for (const [sheet, headers] of [
      [inventory, EXPORT_HEADERS.en.inventory],
      [activity, EXPORT_HEADERS.en.activity],
      [summary, EXPORT_HEADERS.en.summary],
      [users, EXPORT_HEADERS.en.users],
    ] as const) {
      expect(rowValues(sheet, 1)).toEqual([...headers]);
      expect(sheet.getRow(1).font?.bold).toBe(true);
      expect(sheet.views[0]).toMatchObject({ state: 'frozen', ySplit: 1, rightToLeft: false });
      for (let c = 1; c <= headers.length; c += 1) expect(sheet.getColumn(c).width ?? 0).toBeGreaterThanOrEqual(10);
    }

    // sheet 1: Barcode, Product name, Unit price, Quantity, Total value, Last modified by, Last modified date
    expect(inventory.rowCount).toBe(3);
    expect(filterRef(inventory)).toBe('A1:G3');
    const bread = rowValues(inventory, 2);
    const milk = rowValues(inventory, 3);
    expect(bread.slice(0, 6)).toEqual([barcode(2), 'Bread', 12.5, 3, 37.5, s.a.displayName]);
    expect(milk.slice(0, 6)).toEqual([barcode(1), 'Milk', 6.9, 10, 69, s.a.displayName]);
    expect(bread[6]).toBeInstanceOf(Date);
    for (const column of [3, 5]) expect(inventory.getCell(2, column).numFmt).toBe(EXCEL_CURRENCY_FORMAT);
    expect(inventory.getCell(2, 1).numFmt).toBe('@'); // barcodes stay text: no scientific notation, no lost zeros

    // sheet 2: chronological, only THIS session's events
    expect(filterRef(activity)).toBe('A1:I13');
    expect(activity.rowCount).toBe(13); // header + 12 events of the session (the other session's and the login are not here)
    const first = rowValues(activity, 2);
    expect(first[1]).toBe(s.a.username);
    expect(first[2]).toBe('BARCODE_SCAN');
    expect(first[3]).toBe(barcode(1));
    expect(first[4]).toBe('Milk');
    // 2026-12-01 08:15:31 UTC is 10:15:31 in Jerusalem (UTC+2): the sheet shows local wall-clock time
    expect((first[0] as Date).toISOString()).toBe('2026-12-01T10:15:31.000Z');
    const stamps = Array.from({ length: 12 }, (_, i) => (rowValues(activity, i + 2)[0] as Date).getTime());
    expect([...stamps].sort((x, y) => x - y)).toEqual(stamps);
    const correction = rowValues(activity, 8);
    expect(correction.slice(2, 7)).toEqual(['QTY_CORRECTION', barcode(2), 'Bread', 3, 1]);
    expect(correction[7] ?? null).toBeNull();
    expect(correction[8] ?? null).toBeNull();
    const priceChange = rowValues(activity, 10);
    expect(priceChange.slice(2, 5)).toEqual(['PRICE_CHANGE', barcode(2), 'Bread']);
    expect(priceChange.slice(7, 9)).toEqual([10, 12.5]);
    expect(activity.getCell(10, 8).numFmt).toBe(EXCEL_CURRENCY_FORMAT);
    expect(activity.getCell(2, 1).numFmt).toBe('yyyy-mm-dd hh:mm:ss');

    // sheet 3: summary
    const facts = new Map(Array.from({ length: summary.rowCount - 1 }, (_, i) => [String(rowValues(summary, i + 2)[0]), rowValues(summary, i + 2)[1]]));
    expect(facts.get('Session')).toBe(s.session.name);
    expect(facts.get('Status')).toBe('Active');
    expect(facts.get('Total products')).toBe(2);
    expect(facts.get('Total units')).toBe(13);
    expect(facts.get('Total inventory value')).toBe(106.5); // 10 × 6.90 + 3 × 12.50
    expect(facts.get('Total scans')).toBe(4);
    expect(facts.get('Total users')).toBe(2);
    expect(facts.get('Time zone of the dates')).toBe('Asia/Jerusalem');
    expect(facts.get('Exported by')).toBe(s.a.displayName);
    const valueRow = Array.from({ length: summary.rowCount }, (_, i) => i + 1).find((r) => rowValues(summary, r)[0] === 'Total inventory value')!;
    expect(summary.getCell(valueRow, 2).numFmt).toBe(EXCEL_CURRENCY_FORMAT);

    // sheet 4: per-user metrics, computed from the events above BY HAND
    expect(users.rowCount).toBe(3);
    expect(filterRef(users)).toBe('A1:H3');
    const byUser = new Map(Array.from({ length: 2 }, (_, i) => [String(rowValues(users, i + 2)[0]), rowValues(users, i + 2).slice(1)]));
    // [scans, products handled, units added, units removed, corrections, price changes, total actions]
    expect(byUser.get(`${s.a.displayName} (${s.a.username})`)).toEqual([3, 2, 29, 5, 1, 1, 10]);
    expect(byUser.get('Dana Counter (' + s.b.username + ')')).toEqual([1, 1, 7, 0, 0, 0, 2]);
    // and the reusable function agrees (it is session C's analytics service; test/excel-analytics-parity.test.ts compares the API)
    const rows = await queryUserMetrics(t.ctx, s.session.id);
    expect(rows.map((r) => [r.username, r.scans, r.productsHandled, r.unitsAdded, r.unitsRemoved, r.corrections, r.priceChanges, r.totalActions])).toEqual([
      [s.a.username, 3, 2, 29, 5, 1, 1, 11], // 11: the export above wrote its own EXCEL_EXPORT event (the sheet showed 10)
      [s.b.username, 1, 1, 7, 0, 0, 0, 2],
    ]);
  });

  it('writes Hebrew names, headers and a right-to-left sheet view in Hebrew (the default of a Hebrew user)', async () => {
    const s = await scenario();
    for (const query of [{ lang: 'he' }, {}] as Array<Record<string, string>>) {
      const { buffer } = await downloadExport(s.agent, query);
      const workbook = await readWorkbook(buffer);
      expect(workbook.worksheets.map((w) => w.name)).toEqual(Object.values(EXPORT_SHEET_NAMES.he));
      for (const sheet of workbook.worksheets) expect(sheet.views[0]).toMatchObject({ state: 'frozen', ySplit: 1, rightToLeft: true });
      expect(rowValues(workbook.worksheets[0]!, 1)).toEqual([...EXPORT_HEADERS.he.inventory]);
      expect(rowValues(workbook.worksheets[3]!, 1)).toEqual([...EXPORT_HEADERS.he.users]);
    }
    // an English user gets English by default
    await t.prisma.user.update({ where: { id: s.a.id }, data: { locale: 'en' } });
    const english = await readWorkbook((await downloadExport(s.agent)).buffer);
    expect(english.worksheets[0]!.name).toBe('Inventory');
  });

  it('exports a historical session, writes an EXCEL_EXPORT event and refuses an unknown one', async () => {
    const s = await scenario();
    t.clearEvents();
    const before = await t.prisma.auditEvent.count({ where: { action: 'EXCEL_EXPORT' } });
    const { res, buffer } = await downloadExport(s.agent, { countSessionId: s.otherSession.id, lang: 'en' });
    expect(res.status).toBe(200);
    const workbook = await readWorkbook(buffer);
    const summary = workbook.worksheets[2]!;
    expect(rowValues(summary, 3)).toEqual(['Status', 'Completed']);
    expect(workbook.worksheets[0]!.rowCount).toBe(1); // that session has no products
    expect(workbook.worksheets[1]!.rowCount).toBe(2); // one event
    const exportEvents = await t.prisma.auditEvent.findMany({ where: { action: 'EXCEL_EXPORT' }, orderBy: { createdAt: 'desc' } });
    expect(exportEvents).toHaveLength(before + 1);
    expect(exportEvents[0]).toMatchObject({ userId: s.a.id, countSessionId: s.otherSession.id, method: 'MANUAL' });
    expect(JSON.parse(exportEvents[0]!.newValue!)).toMatchObject({ lang: 'en', rows: { inventory: 0, activity: 1, users: 1 }, omittedActivity: 0 });
    expect(t.events.filter((e) => e.type === 'activity:new')).toHaveLength(1);

    const missing = await s.agent.get('/api/excel/export').query({ countSessionId: 'nope' });
    expect(missing.status).toBe(404);
    expect(await t.prisma.auditEvent.count({ where: { action: 'EXCEL_EXPORT' } })).toBe(before + 1); // a failed export is not recorded
  });

  it('never puts the analytics sheet into a workbook built for a non-admin (defence in depth: the route is admin-only)', async () => {
    const s = await scenario();
    const counter = await createUserAndLogin(t, { role: 'COUNTER' });
    const actor = { userId: counter.user.id, username: counter.user.username, displayName: counter.user.displayName, role: 'COUNTER' as const, authSessionId: 'test-session', deviceId: null, ip: null, userAgent: null };
    const result = await buildExport(t.ctx, actor, { countSessionId: s.session.id, lang: 'en' });
    const workbook = await readWorkbook(result.buffer);
    expect(workbook.worksheets.map((w) => w.name)).toEqual(['Inventory', 'Activity Log', 'Summary']);
    expect(result.rows.users).toBeNull();
  });

  it('streams a large activity log in batches without losing or reordering a row', async () => {
    const s = await scenario();
    const base = Date.UTC(2026, 11, 2, 0, 0, 0);
    const data = Array.from({ length: 4500 }, (_, i) => ({
      operationId: `bulk-${i}`,
      createdAt: new Date(base + i * 1000),
      userId: s.a.id,
      username: s.a.username,
      displayName: s.a.displayName,
      countSessionId: s.session.id,
      productId: s.milk.id,
      barcode: s.milk.primaryBarcode,
      action: 'QTY_ADD',
      method: 'MANUAL',
      qtyBefore: i,
      qtyDelta: 1,
      qtyAfter: i + 1,
    }));
    for (let i = 0; i < data.length; i += 500) await t.prisma.auditEvent.createMany({ data: data.slice(i, i + 500) });
    const { buffer } = await downloadExport(s.agent, { lang: 'en' });
    const workbook = await readWorkbook(buffer);
    const activity = workbook.worksheets[1]!;
    expect(activity.rowCount).toBe(1 + 12 + 4500);
    expect(filterRef(activity)).toBe('A1:I4513');
    const tail = Array.from({ length: 4500 }, (_, i) => rowValues(activity, 14 + i));
    expect(tail.map((r) => r[5])).toEqual(data.map((d) => d.qtyBefore));
    const users = workbook.worksheets[3]!;
    const mine = Array.from({ length: users.rowCount - 1 }, (_, i) => rowValues(users, i + 2)).find((r) => String(r[0]).includes(s.a.username))!;
    expect(mine[3]).toBe(29 + 4500); // units added include the new events
  });

  it('round trip: an export can be imported into the next session and gives the same products', async () => {
    const s = await scenario();
    await t.prisma.countSession.update({ where: { id: s.session.id }, data: { status: 'COMPLETED', endedAt: new Date() } });
    const { buffer: english } = await downloadExport(s.agent, { countSessionId: s.session.id, lang: 'en' });
    const { buffer: hebrew } = await downloadExport(s.agent, { countSessionId: s.session.id, lang: 'he' });
    const original = (await t.prisma.product.findMany({ where: { countSessionId: s.session.id }, orderBy: { primaryBarcode: 'asc' } })).map((p) => [p.primaryBarcode, p.name, p.unitPriceAgorot, p.quantity]);
    expect(original).toHaveLength(2);

    for (const file of [english, hebrew]) {
      const next = await createCountSession(t, s.a.id);
      const preview = await uploadPreview(s.agent, file, 'export.xlsx');
      expect(preview.status).toBe(201);
      expect(preview.body.batch.counts).toMatchObject({ total: 2, valid: 2, invalid: 0 });
      expect(preview.body.batch.ignoredColumns.length).toBe(3); // total value, modified by, modified date
      const committed = await commitImportRequest(s.agent, preview.body.batch.id);
      expect(committed.body.result).toMatchObject({ created: 2 });
      const copy = (await t.prisma.product.findMany({ where: { countSessionId: next.id }, orderBy: { primaryBarcode: 'asc' } })).map((p) => [p.primaryBarcode, p.name, p.unitPriceAgorot, p.quantity]);
      expect(copy).toEqual(original);
    }
  });
});
