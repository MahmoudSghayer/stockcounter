/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUserAndLogin, opId, postQuantity } from './helpers/fixtures.js';

/**
 * Integration contract between session B's dashboard ("My recent actions": `GET /api/audit/mine?limit=20`, then live
 * `activity:new` events prepended to that list) and session C's endpoint. `roles.test.ts` covers the endpoint with
 * hand-built rows; this drives it with a real scan and a real count through the API.
 */

// The fields of `ActivityEventDto` (packages/shared/src/audit.ts): what the dashboard renders, and nothing more.
const ACTIVITY_KEYS = [
  'action',
  'barcode',
  'countSessionId',
  'createdAt',
  'displayName',
  'id',
  'method',
  'newValue',
  'operationId',
  'prevValue',
  'priceAfterAgorot',
  'priceBeforeAgorot',
  'productId',
  'productName',
  'qtyAfter',
  'qtyBefore',
  'qtyDelta',
  'reason',
  'unitsPerScan',
  'userId',
  'username',
];

describe("dashboard 'My recent actions' (B's screen against C's GET /api/audit/mine)", () => {
  let t: TestApp;
  let worker: Awaited<ReturnType<typeof createUserAndLogin>>;
  let other: Awaited<ReturnType<typeof createUserAndLogin>>;
  let product: Awaited<ReturnType<typeof createProduct>>;

  beforeAll(async () => {
    t = await createTestApp();
    const admin = await createUserAndLogin(t, { username: 'boss', displayName: 'The Boss' });
    worker = await createUserAndLogin(t, { username: 'worker1', displayName: 'Worker One', role: 'COUNTER' });
    other = await createUserAndLogin(t, { username: 'worker2', displayName: 'Worker Two', role: 'COUNTER' });
    const session = await createCountSession(t, admin.user.id);
    product = await createProduct(t, { countSessionId: session.id, userId: admin.user.id, name: 'Olive Oil 1L', barcode: '7290001000011', quantity: 10 });
  });
  afterAll(async () => {
    await t.close();
  });

  it("lists a worker's real scan and count, newest first, as exactly the live activity row (limit=20 as the dashboard asks)", async () => {
    expect((await worker.agent.post('/api/scan').send({ clientOpId: opId(), barcode: '7290001000011', method: 'MANUAL' })).status).toBe(200);
    expect((await postQuantity(worker.agent, product.id, { op: 'ADD', amount: 3 })).status).toBe(200);
    // somebody else's work must not show up in this worker's list
    expect((await postQuantity(other.agent, product.id, { op: 'ADD', amount: 7 })).status).toBe(200);

    const res = await worker.agent.get('/api/audit/mine?limit=20');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['items']);
    const items = res.body.items as Array<Record<string, unknown>>;

    const add = items.find((e) => e.action === 'QTY_ADD');
    const scan = items.find((e) => e.action === 'BARCODE_SCAN');
    expect(add).toMatchObject({ userId: worker.user.id, productId: product.id, productName: 'Olive Oil 1L', qtyBefore: 10, qtyDelta: 3, qtyAfter: 13 });
    expect(scan).toMatchObject({ userId: worker.user.id, barcode: '7290001000011', method: 'MANUAL' });
    expect(items.every((e) => e.userId === worker.user.id)).toBe(true);
    expect(items.some((e) => e.qtyDelta === 7)).toBe(false);

    const times = items.map((e) => e.createdAt as string);
    expect(times).toEqual([...times].sort().reverse());

    // the same row, field for field, as the `activity:new` broadcast the dashboard prepends to this list
    const live = t.events.flatMap((e) => (e.type === 'activity:new' && e.payload.event.id === add?.id ? [e.payload.event] : []));
    expect(live).toHaveLength(1);
    expect(add).toEqual(JSON.parse(JSON.stringify(live[0])));

    for (const item of items) expect(Object.keys(item).sort()).toEqual(ACTIVITY_KEYS);
  });

  it('answers a signed-out dashboard with 401 (the screen hides the card instead of breaking)', async () => {
    expect((await t.agent().get('/api/audit/mine?limit=20')).status).toBe(401);
  });
});
