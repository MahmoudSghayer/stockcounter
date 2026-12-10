/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUserAndLogin, opId, postQuantity } from './helpers/fixtures.js';

/**
 * The double-count warning at the server. Per-worker sums come from the QTY_* events (a worker's quantity = the sum of THEIR
 * OWN qtyDelta, the count book's definition). They ride on the scan answer and the offline snapshot; the admin gets the list and
 * the "reviewed" toggle. Nothing here changes a quantity.
 */
describe('double-count warning', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
  let dana: Awaited<ReturnType<typeof createUserAndLogin>>;
  let yossi: Awaited<ReturnType<typeof createUserAndLogin>>;
  let sessionId: string;
  let both: { id: string; primaryBarcode: string };
  let onlyDana: { id: string; primaryBarcode: string };
  let net: { id: string; primaryBarcode: string };

  const scan = (agent: typeof admin.agent, barcode: string) => agent.post('/api/scan').send({ clientOpId: opId('scan'), barcode, method: 'CAMERA' });
  const add = async (agent: typeof admin.agent, productId: string, amount: number) => {
    t.clock.advance(1000);
    const res = await postQuantity(agent, productId, { op: 'ADD', amount });
    expect(res.status).toBe(200);
    return res;
  };
  const list = () => admin.agent.get(`/api/count-sessions/${sessionId}/double-counts`);
  const review = (agent: typeof admin.agent, productId: string, reviewed: boolean, clientOpId = opId('review')) =>
    agent.post(`/api/count-sessions/${sessionId}/double-counts/${productId}/review`).send({ clientOpId, reviewed });
  const reviewEvents = () => t.prisma.auditEvent.findMany({ where: { action: 'DOUBLE_COUNT_REVIEWED' }, orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    t = await createTestApp();
    admin = await createUserAndLogin(t, { username: 'boss', displayName: 'Boss' });
    dana = await createUserAndLogin(t, { username: 'dana', displayName: 'Dana Cohen', role: 'COUNTER' });
    yossi = await createUserAndLogin(t, { username: 'yossi', displayName: 'Yossi Levi', role: 'COUNTER' });
    sessionId = (await createCountSession(t, admin.user.id, { name: 'Stock take' })).id;
    both = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Olive oil' });
    onlyDana = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Rice' });
    net = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Beans' });

    await add(dana.agent, both.id, 20);
    await add(yossi.agent, both.id, 12);
    await add(dana.agent, both.id, 4); // Dana: 24 in two taps
    await add(dana.agent, onlyDana.id, 6);
    await add(yossi.agent, net.id, 3); // Yossi adds 3 and takes 3 off again: net 0, not a second counter
    t.clock.advance(1000);
    expect((await postQuantity(yossi.agent, net.id, { op: 'REMOVE', amount: 3 })).status).toBe(200);
    await add(dana.agent, net.id, 5);
  });
  afterAll(() => t.close());

  describe('per-worker sums on the scan answer', () => {
    it("lists every worker's own sum of the product (two taps of one worker are one sum)", async () => {
      const res = await scan(yossi.agent, both.primaryBarcode);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('FOUND');
      expect(res.body.workerCounts).toEqual([
        expect.objectContaining({ userId: dana.user.id, name: 'Dana Cohen', quantity: 24 }),
        expect.objectContaining({ userId: yossi.user.id, name: 'Yossi Levi', quantity: 12 }),
      ]);
      expect(typeof res.body.workerCounts[0].lastAt).toBe('string');
    });

    it('shows only the workers who counted: one worker is one entry, nobody is an empty list', async () => {
      const single = await scan(yossi.agent, onlyDana.primaryBarcode);
      expect(single.body.workerCounts).toEqual([expect.objectContaining({ userId: dana.user.id, quantity: 6 })]);

      const fresh = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Untouched' });
      const none = await scan(yossi.agent, fresh.primaryBarcode);
      expect(none.body.workerCounts).toEqual([]);
    });

    it('leaves out a worker whose net is 0', async () => {
      const res = await scan(dana.agent, net.primaryBarcode);
      expect(res.body.workerCounts).toEqual([expect.objectContaining({ userId: dana.user.id, quantity: 5 })]);
    });

    it('changes no quantity by scanning', async () => {
      const before = await t.prisma.product.findUniqueOrThrow({ where: { id: both.id } });
      await scan(dana.agent, both.primaryBarcode);
      const after = await t.prisma.product.findUniqueOrThrow({ where: { id: both.id } });
      expect(after.quantity).toBe(before.quantity);
      expect(after.quantity).toBe(36);
    });
  });

  describe('per-worker sums in the offline snapshot', () => {
    it('adds the sums of the counted products (and only those)', async () => {
      const res = await dana.agent.get('/api/products/snapshot');
      expect(res.status).toBe(200);
      expect(res.body.workerCounts[both.id].map((w: { name: string; quantity: number }) => [w.name, w.quantity])).toEqual([
        ['Dana Cohen', 24],
        ['Yossi Levi', 12],
      ]);
      expect(res.body.workerCounts[onlyDana.id]).toHaveLength(1);
      expect(res.body.workerCounts[net.id]).toHaveLength(1); // Yossi's net 0 is left out
      expect(Object.keys(res.body.workerCounts)).toHaveLength(3); // the products nobody counted are not in it
    });
  });

  describe('GET /api/count-sessions/:id/double-counts (admin)', () => {
    it('lists the products two or more workers counted: each worker, the total, the last count time', async () => {
      const res = await list();
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      const [row] = res.body.items;
      expect(row).toMatchObject({ productId: both.id, name: 'Olive oil', barcode: both.primaryBarcode, total: 36, reviewed: false, reviewedByName: null, reviewedAt: null });
      expect(row.workers.map((w: { name: string; quantity: number }) => [w.name, w.quantity])).toEqual([
        ['Dana Cohen', 24],
        ['Yossi Levi', 12],
      ]);
      const lastDana = await t.prisma.auditEvent.findFirstOrThrow({ where: { productId: both.id, userId: dana.user.id, action: 'QTY_ADD' }, orderBy: { createdAt: 'desc' } });
      expect(row.lastCountedAt).toBe(lastDana.createdAt.toISOString());
      expect(res.body.pendingCount).toBe(1);
    });

    it("is not fooled by an admin correcting somebody else's count downward", async () => {
      const product = await t.prisma.product.findUniqueOrThrow({ where: { id: onlyDana.id } });
      t.clock.advance(1000);
      const res = await postQuantity(admin.agent, onlyDana.id, { op: 'CORRECT', quantity: 5, expectedVersion: product.version, reason: 'recount' });
      expect(res.status).toBe(200);
      const items = (await list()).body.items;
      expect(items.map((i: { productId: string }) => i.productId)).toEqual([both.id]); // Rice: Dana 6, Boss -1: still one counter
      const quantities = (await scan(dana.agent, onlyDana.primaryBarcode)).body.workerCounts.map((w: { quantity: number }) => w.quantity);
      expect(quantities.sort()).toEqual([-1, 6]);
    });

    it('a worker gets 403, nobody logged in gets 401, an unknown session is 404', async () => {
      expect((await dana.agent.get(`/api/count-sessions/${sessionId}/double-counts`)).status).toBe(403);
      expect((await t.agent().get(`/api/count-sessions/${sessionId}/double-counts`)).status).toBe(401);
      expect((await admin.agent.get('/api/count-sessions/nope/double-counts')).status).toBe(404);
    });
  });

  describe('the reviewed toggle', () => {
    const QTY = ['QTY_ADD', 'QTY_REMOVE', 'QTY_SET', 'QTY_CORRECTION'];

    it('marks a product reviewed, audits it (who, before/after) and changes no quantity', async () => {
      const quantityBefore = (await t.prisma.product.findUniqueOrThrow({ where: { id: both.id } })).quantity;
      const qtyEventsBefore = await t.prisma.auditEvent.count({ where: { action: { in: QTY } } });

      const res = await review(admin.agent, both.id, true);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ productId: both.id, reviewed: true, replayed: false });

      const events = await reviewEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ userId: admin.user.id, countSessionId: sessionId, productId: both.id, method: 'MANUAL' });
      expect(JSON.parse(events[0]!.prevValue ?? 'null')).toEqual({ reviewed: false });
      expect(JSON.parse(events[0]!.newValue ?? 'null')).toEqual({ reviewed: true });

      expect((await t.prisma.product.findUniqueOrThrow({ where: { id: both.id } })).quantity).toBe(quantityBefore);
      expect(await t.prisma.auditEvent.count({ where: { action: { in: QTY } } })).toBe(qtyEventsBefore);

      const after = (await list()).body;
      expect(after.items[0]).toMatchObject({ reviewed: true, reviewedByName: 'Boss' });
      expect(after.pendingCount).toBe(0);
    });

    it('takes the mark away again with a second audit event', async () => {
      t.clock.advance(1000);
      expect((await review(admin.agent, both.id, false)).status).toBe(200);
      const events = await reviewEvents();
      expect(events).toHaveLength(2);
      expect(JSON.parse(events[1]!.prevValue ?? 'null')).toEqual({ reviewed: true });
      expect(JSON.parse(events[1]!.newValue ?? 'null')).toEqual({ reviewed: false });
      const after = (await list()).body;
      expect(after.items[0]).toMatchObject({ reviewed: false, reviewedByName: null });
      expect(after.pendingCount).toBe(1);
    });

    it('a retry with the same clientOpId writes one event', async () => {
      t.clock.advance(1000);
      const id = opId('same');
      expect((await review(admin.agent, both.id, true, id)).body.replayed).toBe(false);
      const again = await review(admin.agent, both.id, true, id);
      expect(again.status).toBe(200);
      expect(again.body.replayed).toBe(true);
      expect(await reviewEvents()).toHaveLength(3);
    });

    it('a worker gets 403 and writes nothing', async () => {
      const before = (await reviewEvents()).length;
      expect((await review(dana.agent, both.id, true)).status).toBe(403);
      expect((await reviewEvents()).length).toBe(before);
    });

    it('a product that only one worker counted (or an unknown one) cannot be reviewed', async () => {
      expect((await review(admin.agent, net.id, true)).status).toBe(409);
      expect((await review(admin.agent, 'missing', true)).status).toBe(404);
    });
  });
});
