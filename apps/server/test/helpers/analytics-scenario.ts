import type { TestApp } from './create-test-app.js';
import { addEvent } from './audit-fixtures.js';
import type { FixtureUser } from './audit-fixtures.js';
import { createCountSession, createProduct, createUser, createUserAndLogin } from './fixtures.js';

/** The two local days the main scenario lives in (Asia/Jerusalem, winter time = UTC+2): Tue 10 and Wed 11 March 2026. */
export const RANGE = { from: '2026-03-10', to: '2026-03-11' } as const;

/**
 * Hand-built audit events with known totals (all times UTC; local = UTC+2 in March before the DST change).
 *
 * ALICE (Tue 10 March, one event on the 11th local)          BOB (Wed 11 March)
 *   07:55 LOGIN                                                09:00:00 BARCODE_SCAN (manual) Olive Oil
 *   08:00:00 BARCODE_SCAN (camera) + 08:00:05 QTY_ADD +20       09:00:10 QTY_ADD +10
 *   08:10 PRODUCT_CREATE Tahini + QTY_ADD +5                    09:05 QTY_ADD +2 (Tahini)
 *   08:30 name change + price change (+ a duplicate price row,  10:00 PRICE_CHANGE (Tahini)
 *         one operation, three rows)
 *   09:00 QTY_REMOVE -3, 09:05 QTY_CORRECTION -2
 *   09:10 EXCEL_IMPORT + 2 x IMPORT_PRODUCT_CREATE (one operation, three rows)
 *   09:20 SESSION_CREATE (a clone)
 *   22:30 BARCODE_SCAN (manual)  = 00:30 on Wed 11 local
 *
 * Expected, RANGE, all users: scans 3 (1 camera, 2 manual) · quantity operations 6 · units added 37, removed 5 ·
 * products created 1 · corrections 1 · price changes 2 · total actions 15 (operations) · audit rows 19.
 */
export async function buildScenario(t: TestApp) {
  const admin = await createUserAndLogin(t, { username: 'boss', displayName: 'The Boss' });
  const alice: FixtureUser = (await createUser(t, { username: 'alice', displayName: 'Alice Cohen' })).user;
  const bob: FixtureUser = (await createUser(t, { username: 'bob', displayName: 'Bob Levi' })).user;
  const carol: FixtureUser = (await createUser(t, { username: 'carol', displayName: 'Carol Mizrahi' })).user;

  const session = await createCountSession(t, admin.user.id, { name: 'March count' });
  const base = { countSessionId: session.id, userId: admin.user.id } as const;
  const olive = await createProduct(t, { ...base, barcode: '7290000000011', name: 'Olive Oil 1L' });
  const tahini = await createProduct(t, { ...base, barcode: '7290000000028', name: 'Tahini' });
  const halva = await createProduct(t, { ...base, barcode: '7290000000035', name: 'Halva' });
  const jam = await createProduct(t, { ...base, barcode: '7290000000042', name: 'Jam' });
  const s = session.id;

  // --- Alice -------------------------------------------------------------------------------------------------
  await addEvent(t, { user: alice, action: 'LOGIN', at: '2026-03-10T07:55:00Z', operationId: 'a-login' });
  await addEvent(t, { user: alice, action: 'BARCODE_SCAN', at: '2026-03-10T08:00:00Z', operationId: 'a-scan-1', method: 'CAMERA', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode });
  await addEvent(t, { user: alice, action: 'QTY_ADD', at: '2026-03-10T08:00:05Z', operationId: 'a-add-1', method: 'CAMERA', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode, qtyBefore: 0, qtyDelta: 20, qtyAfter: 20 });
  await addEvent(t, { user: alice, action: 'PRODUCT_CREATE', at: '2026-03-10T08:10:00Z', operationId: 'a-create-p2', method: 'MANUAL', countSessionId: s, productId: tahini.id, barcode: tahini.primaryBarcode, newValue: { name: 'Tahini' }, qtyAfter: 0, priceAfterAgorot: 1000 });
  await addEvent(t, { user: alice, action: 'QTY_ADD', at: '2026-03-10T08:10:01Z', operationId: 'a-add-p2', method: 'MANUAL', countSessionId: s, productId: tahini.id, barcode: tahini.primaryBarcode, qtyBefore: 0, qtyDelta: 5, qtyAfter: 5 });
  // ONE operation (a name+price edit) = three rows sharing an operationId, one of them an exact duplicate.
  await addEvent(t, { user: alice, action: 'PRODUCT_NAME_CHANGE', at: '2026-03-10T08:30:00Z', operationId: 'a-edit-p1', method: 'MANUAL', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode, prevValue: { name: 'Olive Oil' }, newValue: { name: 'Olive Oil 1L' } });
  await addEvent(t, { user: alice, action: 'PRICE_CHANGE', at: '2026-03-10T08:30:00Z', operationId: 'a-edit-p1', method: 'MANUAL', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode, priceBeforeAgorot: 1000, priceAfterAgorot: 1200 });
  await addEvent(t, { user: alice, action: 'PRICE_CHANGE', at: '2026-03-10T08:30:00Z', operationId: 'a-edit-p1', method: 'MANUAL', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode, priceBeforeAgorot: 1000, priceAfterAgorot: 1200 });
  await addEvent(t, { user: alice, action: 'QTY_REMOVE', at: '2026-03-10T09:00:00Z', operationId: 'a-rem-1', method: 'MANUAL', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode, qtyBefore: 20, qtyDelta: -3, qtyAfter: 17 });
  await addEvent(t, { user: alice, action: 'QTY_CORRECTION', at: '2026-03-10T09:05:00Z', operationId: 'a-corr-1', method: 'MANUAL', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode, qtyBefore: 17, qtyDelta: -2, qtyAfter: 15, reason: 'recount' });
  // ONE import = EXCEL_IMPORT + two per-row events, all with the same operationId. Imports are NOT product creations.
  await addEvent(t, { user: alice, action: 'EXCEL_IMPORT', at: '2026-03-10T09:10:00Z', operationId: 'a-import', method: 'IMPORT', countSessionId: s });
  await addEvent(t, { user: alice, action: 'IMPORT_PRODUCT_CREATE', at: '2026-03-10T09:10:00Z', operationId: 'a-import', method: 'IMPORT', countSessionId: s, productId: halva.id, barcode: halva.primaryBarcode });
  await addEvent(t, { user: alice, action: 'IMPORT_PRODUCT_CREATE', at: '2026-03-10T09:10:00Z', operationId: 'a-import', method: 'IMPORT', countSessionId: s, productId: jam.id, barcode: jam.primaryBarcode });
  // A session clone is SESSION_CREATE (never PRODUCT_CREATE).
  await addEvent(t, { user: alice, action: 'SESSION_CREATE', at: '2026-03-10T09:20:00Z', operationId: 'a-clone', method: 'COPY', countSessionId: s, meta: { copiedFromId: 'older' } });
  await addEvent(t, { user: alice, action: 'BARCODE_SCAN', at: '2026-03-10T22:30:00Z', operationId: 'a-scan-2', method: 'MANUAL', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode });

  // --- Bob ---------------------------------------------------------------------------------------------------
  await addEvent(t, { user: bob, action: 'BARCODE_SCAN', at: '2026-03-11T09:00:00Z', operationId: 'b-scan-1', method: 'MANUAL', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode });
  await addEvent(t, { user: bob, action: 'QTY_ADD', at: '2026-03-11T09:00:10Z', operationId: 'b-add-1', method: 'MANUAL', countSessionId: s, productId: olive.id, barcode: olive.primaryBarcode, qtyBefore: 15, qtyDelta: 10, qtyAfter: 25 });
  await addEvent(t, { user: bob, action: 'QTY_ADD', at: '2026-03-11T09:05:00Z', operationId: 'b-add-2', method: 'MANUAL', countSessionId: s, productId: tahini.id, barcode: tahini.primaryBarcode, qtyBefore: 5, qtyDelta: 2, qtyAfter: 7 });
  await addEvent(t, { user: bob, action: 'PRICE_CHANGE', at: '2026-03-11T10:00:00Z', operationId: 'b-price', method: 'MANUAL', countSessionId: s, productId: tahini.id, barcode: tahini.primaryBarcode, priceBeforeAgorot: 500, priceAfterAgorot: 600 });

  return { admin, alice, bob, carol, session, products: { olive, tahini, halva, jam } };
}

export type Scenario = Awaited<ReturnType<typeof buildScenario>>;
