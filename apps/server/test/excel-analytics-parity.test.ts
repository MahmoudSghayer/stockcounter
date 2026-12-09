/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXPORT_HEADERS } from '@stockcounter/shared';
import { addEvent } from './helpers/audit-fixtures.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { barcode, downloadExport, readWorkbook } from './helpers/excel.js';
import { createCountSession, createProduct, createUserAndLogin, setupInventory } from './helpers/fixtures.js';

/**
 * Integration of session C (analytics) and session D (Excel): sheet 4 of the export ("User Analytics") and the Analytics
 * page's user comparison, filtered to the same inventory session, must show identical numbers. The data below contains the
 * cases where two independent implementations would disagree: several audit rows of ONE operation, a repeated action inside one
 * operation, a bulk operation that is not a quantity operation, and events of another session.
 */
describe('Excel "User Analytics" sheet = Analytics "compare users" for the same session', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('shows the same numbers per user, and they are the hand-computed ones', async () => {
    const first = await setupInventory(t, { barcode: barcode(1), name: 'Milk', unitPriceAgorot: 690, quantity: 10 });
    const { user: a, agent, session, product: milk } = first;
    const bread = await createProduct(t, { countSessionId: session.id, userId: a.id, barcode: barcode(2), name: 'Bread', unitPriceAgorot: 1250, quantity: 3 });
    const b = (await createUserAndLogin(t, { displayName: 'Dana Counter' })).user;
    const idle = (await createUserAndLogin(t, { displayName: 'Idle Ivan' })).user; // an account with activity only in ANOTHER session
    const elsewhere = await createCountSession(t, a.id, { status: 'COMPLETED' });
    const at = (n: number): string => new Date(Date.UTC(2026, 11, 1, 8, 0, 0) + n * 1000).toISOString();
    const onMilk = { countSessionId: session.id, productId: milk.id, barcode: milk.primaryBarcode };
    const onBread = { countSessionId: session.id, productId: bread.id, barcode: bread.primaryBarcode };

    // user A
    await addEvent(t, { user: a, action: 'BARCODE_SCAN', at: at(1), operationId: 'dup-scan', method: 'CAMERA', ...onMilk });
    await addEvent(t, { user: a, action: 'BARCODE_SCAN', at: at(2), operationId: 'dup-scan', method: 'CAMERA', ...onMilk }); // same operation, same action: ONE scan
    await addEvent(t, { user: a, action: 'BARCODE_SCAN', at: at(3), method: 'MANUAL', ...onBread });
    await addEvent(t, { user: a, action: 'QTY_ADD', at: at(4), qtyBefore: 10, qtyDelta: 5, qtyAfter: 15, ...onMilk });
    await addEvent(t, { user: a, action: 'QTY_ADD', at: at(5), qtyBefore: 15, qtyDelta: 20, qtyAfter: 35, ...onMilk });
    await addEvent(t, { user: a, action: 'QTY_REMOVE', at: at(6), qtyBefore: 35, qtyDelta: -3, qtyAfter: 32, ...onMilk });
    await addEvent(t, { user: a, action: 'QTY_CORRECTION', at: at(7), qtyBefore: 3, qtyDelta: -2, qtyAfter: 1, reason: 'miscount', ...onBread });
    // ONE edit that wrote two audit rows (name + price): one action, one price change
    await addEvent(t, { user: a, action: 'PRODUCT_NAME_CHANGE', at: at(8), operationId: 'edit-1', ...onBread });
    await addEvent(t, { user: a, action: 'PRICE_CHANGE', at: at(8), operationId: 'edit-1', priceBeforeAgorot: 1000, priceAfterAgorot: 1250, ...onBread });
    // ONE Excel import that wrote a summary row plus three per-row events: one action, never "units added"
    await addEvent(t, { user: a, action: 'EXCEL_IMPORT', at: at(9), operationId: 'import-1', countSessionId: session.id });
    for (let i = 0; i < 3; i += 1) {
      await addEvent(t, { user: a, action: 'IMPORT_PRODUCT_CREATE', at: at(9), operationId: 'import-1', qtyBefore: 0, qtyDelta: 50, qtyAfter: 50, ...onMilk });
    }
    // user B
    await addEvent(t, { user: b, action: 'BARCODE_SCAN', at: at(10), method: 'CAMERA', ...onMilk });
    await addEvent(t, { user: b, action: 'QTY_ADD', at: at(11), qtyBefore: 32, qtyDelta: 7, qtyAfter: 39, ...onMilk });
    // events of other sessions never count
    await addEvent(t, { user: a, action: 'BARCODE_SCAN', at: at(12), countSessionId: elsewhere.id });
    await addEvent(t, { user: idle, action: 'BARCODE_SCAN', at: at(13), countSessionId: elsewhere.id });

    // Read the Analytics numbers FIRST: the export writes its own EXCEL_EXPORT audit event after the workbook is built.
    const analytics = await agent.get('/api/analytics/users').query({ countSessionId: session.id });
    expect(analytics.status).toBe(200);
    const { buffer, res } = await downloadExport(agent, { lang: 'en', countSessionId: session.id });
    expect(res.status).toBe(200);
    const sheet = (await readWorkbook(buffer)).worksheets[3]!;
    expect(sheet.name).toBe('User Analytics');
    expect((sheet.getRow(1).values as unknown[]).slice(1)).toEqual([...EXPORT_HEADERS.en.users]);

    const sheetRows = new Map<string, number[]>();
    for (let r = 2; r <= sheet.rowCount; r += 1) {
      const values = (sheet.getRow(r).values as unknown[]).slice(1);
      sheetRows.set(String(values[0]), values.slice(1).map(Number));
    }

    // 1. the same numbers as the Analytics API, user by user: scans, products handled, units added/removed, corrections, price changes, total actions
    const apiRows = analytics.body.rows as Array<{ user: { username: string; displayName: string }; metrics: Record<string, number> }>;
    const withActivity = apiRows.filter((row) => (row.metrics.totalEvents ?? 0) > 0);
    expect([...sheetRows.keys()].sort()).toEqual(withActivity.map((row) => `${row.user.displayName} (${row.user.username})`).sort());
    for (const row of withActivity) {
      const m = row.metrics;
      expect(sheetRows.get(`${row.user.displayName} (${row.user.username})`), row.user.username).toEqual([
        m.scans,
        m.productsHandled,
        m.unitsAdded,
        m.unitsRemoved,
        m.corrections,
        m.priceChanges,
        m.totalActions,
      ]);
    }
    // the user without activity in this session is in the Analytics table (zeros) and not on the sheet
    expect(apiRows.some((row) => row.user.username === idle.username && (row.metrics.totalEvents ?? 0) === 0)).toBe(true);
    expect(sheetRows.has(`${idle.displayName} (${idle.username})`)).toBe(false);

    // 2. and both are the hand-computed values (so they cannot be wrong in the same way)
    //    [scans, products handled, units added, units removed, corrections, price changes, total actions]
    expect(sheetRows.get(`${a.displayName} (${a.username})`)).toEqual([2, 2, 25, 5, 1, 1, 8]);
    expect(sheetRows.get(`${b.displayName} (${b.username})`)).toEqual([1, 1, 7, 0, 0, 0, 2]);
    // most actions first, like the Analytics table's default order
    expect([...sheetRows.keys()]).toEqual([`${a.displayName} (${a.username})`, `${b.displayName} (${b.username})`]);
  });
});
