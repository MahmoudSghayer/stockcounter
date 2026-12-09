/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createProduct, createUserAndLogin, opId, postQuantity, setupInventory } from './helpers/fixtures.js';

describe('quantity operations', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const quantityOf = async (id: string) => (await t.prisma.product.findUniqueOrThrow({ where: { id } })).quantity;

  describe('ADD / REMOVE / SET / CORRECT with before/after values and audit events', () => {
    it('applies each operation, bumps the version and records exact before/delta/after', async () => {
      const { user, agent, product } = await setupInventory(t, { quantity: 10, unitPriceAgorot: 3590 });

      const add = await postQuantity(agent, product.id, { op: 'ADD', amount: 5 });
      expect(add.status).toBe(200);
      expect(add.body.product).toMatchObject({ quantity: 15, version: 1, valueAgorot: 15 * 3590 });
      expect(add.body.qtyDelta).toBe(5);
      expect(add.body.event).toMatchObject({
        action: 'QTY_ADD',
        qtyBefore: 10,
        qtyDelta: 5,
        qtyAfter: 15,
        userId: user.id,
        productId: product.id,
        barcode: product.primaryBarcode,
        method: 'MANUAL',
      });

      const remove = await postQuantity(agent, product.id, { op: 'REMOVE', amount: 3, reason: 'damaged' });
      expect(remove.body.product).toMatchObject({ quantity: 12, version: 2 });
      expect(remove.body.event).toMatchObject({ action: 'QTY_REMOVE', qtyBefore: 15, qtyDelta: -3, qtyAfter: 12, reason: 'damaged' });

      const set = await postQuantity(agent, product.id, { op: 'SET', quantity: 20, expectedVersion: 2 });
      expect(set.status).toBe(200);
      expect(set.body.product).toMatchObject({ quantity: 20, version: 3 });
      expect(set.body.event).toMatchObject({ action: 'QTY_SET', qtyBefore: 12, qtyDelta: 8, qtyAfter: 20 });

      const correct = await postQuantity(agent, product.id, { op: 'CORRECT', quantity: 18, expectedVersion: 3, reason: 'recount' });
      expect(correct.body.product).toMatchObject({ quantity: 18, version: 4 });
      expect(correct.body.event).toMatchObject({ action: 'QTY_CORRECTION', qtyBefore: 20, qtyDelta: -2, qtyAfter: 18, reason: 'recount' });

      const stored = await t.prisma.auditEvent.findMany({
        where: { productId: product.id, action: { in: ['QTY_ADD', 'QTY_REMOVE', 'QTY_SET', 'QTY_CORRECTION'] } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      expect(stored.map((e) => [e.action, e.qtyBefore, e.qtyDelta, e.qtyAfter])).toEqual([
        ['QTY_ADD', 10, 5, 15],
        ['QTY_REMOVE', 15, -3, 12],
        ['QTY_SET', 12, 8, 20],
        ['QTY_CORRECTION', 20, -2, 18],
      ]);
      // each event is a chain: the next "before" is the previous "after"
      for (let i = 1; i < stored.length; i += 1) expect(stored[i]!.qtyBefore).toBe(stored[i - 1]!.qtyAfter);
      expect(await quantityOf(product.id)).toBe(18);
    });

    it('requires a reason for CORRECT, a version for SET/CORRECT and valid amounts', async () => {
      const { agent, product } = await setupInventory(t);
      expect((await postQuantity(agent, product.id, { op: 'CORRECT', quantity: 4, expectedVersion: 0 })).status).toBe(400);
      expect((await postQuantity(agent, product.id, { op: 'SET', quantity: 4 })).status).toBe(400);
      expect((await postQuantity(agent, product.id, { op: 'ADD' })).status).toBe(400);
      expect((await postQuantity(agent, product.id, { op: 'ADD', amount: 0 })).status).toBe(400);
      expect((await postQuantity(agent, product.id, { op: 'ADD', amount: 1.5 })).status).toBe(400);
      expect((await postQuantity(agent, product.id, { op: 'MULTIPLY', amount: 2 })).status).toBe(400);
      expect((await postQuantity(agent, 'missing-product', { op: 'ADD', amount: 1 })).status).toBe(404);
      expect(await quantityOf(product.id)).toBe(10);
    });

    it('sets a quantity of zero and records the delta', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 7 });
      const res = await postQuantity(agent, product.id, { op: 'SET', quantity: 0, expectedVersion: 0 });
      expect(res.body.product.quantity).toBe(0);
      expect(res.body.event).toMatchObject({ qtyBefore: 7, qtyDelta: -7, qtyAfter: 0 });
    });
  });

  describe('negative quantities', () => {
    it('blocks REMOVE below zero (422), keeps the quantity and writes no event', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 4 });
      const eventsBefore = await t.prisma.auditEvent.count({ where: { productId: product.id } });
      const res = await postQuantity(agent, product.id, { op: 'REMOVE', amount: 5 });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('NEGATIVE_QUANTITY');
      expect(res.body.error.details.current.quantity).toBe(4);
      expect(res.body.error.details.attemptedQuantity).toBe(-1);
      expect(await quantityOf(product.id)).toBe(4);
      expect((await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).version).toBe(0);
      expect(await t.prisma.auditEvent.count({ where: { productId: product.id } })).toBe(eventsBefore);
    });

    it('removing exactly the remaining quantity is allowed (down to 0)', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 4 });
      const res = await postQuantity(agent, product.id, { op: 'REMOVE', amount: 4 });
      expect(res.status).toBe(200);
      expect(res.body.product.quantity).toBe(0);
    });

    it('blocks SET/CORRECT to a negative number', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 4 });
      const res = await postQuantity(agent, product.id, { op: 'SET', quantity: -1, expectedVersion: 0 });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('NEGATIVE_QUANTITY');
      expect(await quantityOf(product.id)).toBe(4);
    });

    it('allows negative quantities when the allowNegative setting is on', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 2 });
      await t.prisma.appSetting.upsert({
        where: { key: 'inventory.allowNegative' },
        create: { key: 'inventory.allowNegative', value: 'true' },
        update: { value: 'true' },
      });
      try {
        const remove = await postQuantity(agent, product.id, { op: 'REMOVE', amount: 5 });
        expect(remove.status).toBe(200);
        expect(remove.body.product.quantity).toBe(-3);
        expect(remove.body.event).toMatchObject({ qtyBefore: 2, qtyDelta: -5, qtyAfter: -3 });
        const set = await postQuantity(agent, product.id, { op: 'SET', quantity: -10, expectedVersion: 1 });
        expect(set.status).toBe(200);
        expect(set.body.product.quantity).toBe(-10);
      } finally {
        await t.prisma.appSetting.delete({ where: { key: 'inventory.allowNegative' } });
      }
    });

    it('never goes negative under concurrent removals: exactly N succeed, the rest get 422', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 5 });
      const results = await Promise.all(Array.from({ length: 12 }, () => postQuantity(agent, product.id, { op: 'REMOVE', amount: 1 })));
      expect(results.filter((r) => r.status === 200)).toHaveLength(5);
      expect(results.filter((r) => r.status === 422)).toHaveLength(7);
      expect(await quantityOf(product.id)).toBe(0);
      expect(await t.prisma.auditEvent.count({ where: { productId: product.id, action: 'QTY_REMOVE' } })).toBe(5);
    });
  });

  describe('concurrency (no lost updates)', () => {
    it('start at 10, fire +5 and +3 at the same time: the result is 18', async () => {
      const { user, agent, product } = await setupInventory(t, { quantity: 10 });
      const second = await createUserAndLogin(t);
      const [a, b] = await Promise.all([
        postQuantity(agent, product.id, { op: 'ADD', amount: 5 }),
        postQuantity(second.agent, product.id, { op: 'ADD', amount: 3 }),
      ]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      const row = await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } });
      expect(row.quantity).toBe(18);
      expect(row.version).toBe(2);

      const events = await t.prisma.auditEvent.findMany({ where: { productId: product.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
      expect(events).toHaveLength(2);
      // each event is internally consistent, they chain 10 → x → 18, and each is attributed to its own user
      for (const e of events) expect(e.qtyBefore! + e.qtyDelta!).toBe(e.qtyAfter);
      expect(events[0]!.qtyBefore).toBe(10);
      expect(events[0]!.qtyAfter).toBe(events[1]!.qtyBefore);
      expect(events[1]!.qtyAfter).toBe(18);
      expect(new Set(events.map((e) => e.userId))).toEqual(new Set([user.id, second.user.id]));
    });

    it('survives a burst of 200 concurrent +1: exactly +200, no lost update, 200 distinct events', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 10 });
      const results = await Promise.all(Array.from({ length: 200 }, () => postQuantity(agent, product.id, { op: 'ADD', amount: 1 })));
      expect(results.every((r) => r.status === 200)).toBe(true);

      const row = await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } });
      expect(row.quantity).toBe(210);
      expect(row.version).toBe(200);

      const events = await t.prisma.auditEvent.findMany({ where: { productId: product.id, action: 'QTY_ADD' } });
      expect(events).toHaveLength(200);
      // every intermediate value 11..210 was observed exactly once: updates were serialized, none overwritten
      expect(events.map((e) => e.qtyAfter!).sort((x, y) => x - y)).toEqual(Array.from({ length: 200 }, (_, i) => 11 + i));
      expect(new Set(events.map((e) => e.operationId)).size).toBe(200);
    });

    it('handles mixed concurrent adds and removes', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 100 });
      const ops = [
        ...Array.from({ length: 60 }, () => postQuantity(agent, product.id, { op: 'ADD', amount: 2 })),
        ...Array.from({ length: 40 }, () => postQuantity(agent, product.id, { op: 'REMOVE', amount: 1 })),
      ];
      const results = await Promise.all(ops);
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(await quantityOf(product.id)).toBe(100 + 120 - 40);
    });

    it('lets only one of two concurrent SETs with the same expectedVersion win (the other gets 409)', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 10 });
      const [a, b] = await Promise.all([
        postQuantity(agent, product.id, { op: 'SET', quantity: 30, expectedVersion: 0 }),
        postQuantity(agent, product.id, { op: 'SET', quantity: 40, expectedVersion: 0 }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const winner = a.status === 200 ? 30 : 40;
      expect(await quantityOf(product.id)).toBe(winner);
    });
  });

  describe('SET / CORRECT conflicts (expectedVersion)', () => {
    it('returns 409 with the current state and who changed it, then succeeds with the new version', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 10 });
      const other = await createUserAndLogin(t, { username: 'other-counter', displayName: 'Other Counter' });
      await postQuantity(other.agent, product.id, { op: 'ADD', amount: 4 });

      const stale = await postQuantity(agent, product.id, { op: 'SET', quantity: 99, expectedVersion: 0 });
      expect(stale.status).toBe(409);
      expect(stale.body.error.code).toBe('VERSION_CONFLICT');
      expect(stale.body.error.details.current).toMatchObject({ id: product.id, quantity: 14, version: 1 });
      expect(stale.body.error.details.lastChange).toMatchObject({
        username: 'other-counter',
        displayName: 'Other Counter',
        action: 'QTY_ADD',
        userId: other.user.id,
      });
      expect(await quantityOf(product.id)).toBe(14);
      expect(await t.prisma.auditEvent.count({ where: { productId: product.id, action: 'QTY_SET' } })).toBe(0);

      const retry = await postQuantity(agent, product.id, { op: 'SET', quantity: 99, expectedVersion: 1 });
      expect(retry.status).toBe(200);
      expect(retry.body.product.quantity).toBe(99);

      const correctStale = await postQuantity(agent, product.id, { op: 'CORRECT', quantity: 1, expectedVersion: 1, reason: 'oops' });
      expect(correctStale.status).toBe(409);
    });
  });

  describe('pack math', () => {
    const PACK = '7290090000028';
    const setup = () =>
      setupInventory(t, { quantity: 0, barcode: '7290090000011', packLinks: [{ barcode: PACK, unitsPerScan: 6, label: '6-pack' }] });

    it('1 pack x 6 = 6 units: the server computes the units and records unitsPerScan', async () => {
      const { agent, product } = await setup();
      const res = await postQuantity(agent, product.id, { op: 'ADD', packs: 1, barcodeUsed: PACK, method: 'CAMERA' });
      expect(res.status).toBe(200);
      expect(res.body.qtyDelta).toBe(6);
      expect(res.body.product.quantity).toBe(6);
      expect(res.body.event).toMatchObject({ action: 'QTY_ADD', qtyBefore: 0, qtyDelta: 6, qtyAfter: 6, unitsPerScan: 6, barcode: PACK, method: 'CAMERA' });
    });

    it('supports packs + singles for ADD, REMOVE and SET', async () => {
      const { agent, product } = await setup();
      const add = await postQuantity(agent, product.id, { op: 'ADD', packs: 2, singles: 3, barcodeUsed: PACK });
      expect(add.body.product.quantity).toBe(15);
      const remove = await postQuantity(agent, product.id, { op: 'REMOVE', packs: 1, barcodeUsed: PACK });
      expect(remove.body.product.quantity).toBe(9);
      expect(remove.body.event).toMatchObject({ qtyDelta: -6, unitsPerScan: 6 });
      const set = await postQuantity(agent, product.id, { op: 'SET', packs: 3, singles: 2, barcodeUsed: PACK, expectedVersion: 2 });
      expect(set.body.product.quantity).toBe(20);
      expect(set.body.event).toMatchObject({ action: 'QTY_SET', qtyBefore: 9, qtyDelta: 11, qtyAfter: 20 });
      expect(JSON.parse(JSON.stringify(set.body.event.meta))).toMatchObject({ op: 'SET', packs: 3, singles: 2 });
    });

    it('treats the product\'s own barcode as a multiplier of 1 and accepts singles without a barcode', async () => {
      const { agent, product } = await setup();
      const own = await postQuantity(agent, product.id, { op: 'ADD', packs: 4, barcodeUsed: product.primaryBarcode });
      expect(own.body.product.quantity).toBe(4);
      const singles = await postQuantity(agent, product.id, { op: 'ADD', packs: 0, singles: 5 });
      expect(singles.body.product.quantity).toBe(9);
    });

    it('rejects a barcode that does not belong to the product, packs without a barcode, and zero units', async () => {
      const { agent, product, session, user } = await setup();
      const stranger = await createProduct(t, { countSessionId: session.id, userId: user.id, barcode: '7290090000099' });
      const foreign = await postQuantity(agent, product.id, { op: 'ADD', packs: 1, barcodeUsed: stranger.primaryBarcode });
      expect(foreign.status).toBe(422);
      expect((await postQuantity(agent, product.id, { op: 'ADD', packs: 1 })).status).toBe(400);
      expect((await postQuantity(agent, product.id, { op: 'ADD', packs: 0, singles: 0 })).status).toBe(422);
      expect((await postQuantity(agent, product.id, { op: 'ADD', amount: 3, packs: 1, barcodeUsed: PACK })).status).toBe(400);
      expect(await quantityOf(product.id)).toBe(0);
    });

    it('counts a standalone PACK product per pack (no multiplier)', async () => {
      const { agent, session, user } = await setup();
      const cola = await createProduct(t, { countSessionId: session.id, userId: user.id, kind: 'PACK', packSize: 6, unitPriceAgorot: 2700 });
      const res = await postQuantity(agent, cola.id, { op: 'ADD', amount: 3 });
      expect(res.body.product).toMatchObject({ quantity: 3, valueAgorot: 8100, kind: 'PACK' });
    });
  });

  describe('idempotency (clientOpId)', () => {
    it('returns the first result for a retry and applies the change once', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 10 });
      const clientOpId = opId('retry');
      const first = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 5 });
      const second = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 5 });
      expect(first.status).toBe(200);
      expect(first.body.replayed).toBe(false);
      expect(second.status).toBe(200);
      expect(second.body.replayed).toBe(true);
      expect(second.body.event.id).toBe(first.body.event.id);
      expect(second.body.product.quantity).toBe(15);
      expect(await quantityOf(product.id)).toBe(15);
      expect(await t.prisma.auditEvent.count({ where: { productId: product.id, action: 'QTY_ADD' } })).toBe(1);
      expect(await t.prisma.processedOperation.count({ where: { clientOpId } })).toBe(1);
    });

    it('applies once even when the same clientOpId arrives 10 times concurrently', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 0 });
      const clientOpId = opId('burst');
      const results = await Promise.all(
        Array.from({ length: 10 }, () => agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 1 })),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      expect(results.filter((r) => r.body.replayed === false)).toHaveLength(1);
      expect(await quantityOf(product.id)).toBe(1);
      expect(await t.prisma.auditEvent.count({ where: { productId: product.id } })).toBe(1);
    });

    it('lets a failed operation be retried (the marker rolls back with it)', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 1 });
      const clientOpId = opId('retry-after-fail');
      const failed = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'REMOVE', amount: 5 });
      expect(failed.status).toBe(422);
      await postQuantity(agent, product.id, { op: 'ADD', amount: 10 });
      const retried = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'REMOVE', amount: 5 });
      expect(retried.status).toBe(200);
      expect(await quantityOf(product.id)).toBe(6);
    });

    it('rejects a clientOpId reused for a different operation type or by another user (409)', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 1 });
      const clientOpId = opId('shared');
      expect((await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 1 })).status).toBe(200);

      const differentOp = await agent.post('/api/products').send({ clientOpId, barcode: '7290099900011', name: 'X', unitPriceAgorot: 1 });
      expect(differentOp.status).toBe(409);
      expect(differentOp.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

      const other = await createUserAndLogin(t);
      const otherUser = await other.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 1 });
      expect(otherUser.status).toBe(409);
      expect(otherUser.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
      expect(await quantityOf(product.id)).toBe(2);
    });
  });

  describe('realtime events', () => {
    it('emits product:updated (full snapshot) and activity:new only AFTER the transaction commits', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 10 });
      t.clearEvents();

      // a separate read-only connection sees only COMMITTED data: check the DB state at emit time
      const reader = new Database(t.dbFile, { readonly: true });
      const seenAtEmit: number[] = [];
      const realtime = t.ctx.realtime;
      const original = realtime.emitProductUpdated.bind(realtime);
      realtime.emitProductUpdated = (payload) => {
        const row = reader.prepare('SELECT quantity FROM Product WHERE id = ?').get(product.id) as { quantity: number };
        seenAtEmit.push(row.quantity);
        original(payload);
      };
      try {
        const res = await postQuantity(agent, product.id, { op: 'ADD', amount: 5 });
        expect(res.status).toBe(200);
      } finally {
        realtime.emitProductUpdated = original;
        reader.close();
      }
      expect(seenAtEmit).toEqual([15]);

      expect(t.events.map((e) => e.type)).toEqual(['product:updated', 'activity:new']);
      const updated = t.events.find((e) => e.type === 'product:updated');
      expect(updated).toMatchObject({
        payload: { countSessionId: product.countSessionId, product: { id: product.id, quantity: 15, version: 1 } },
      });
      const activity = t.events.find((e) => e.type === 'activity:new');
      expect(activity).toMatchObject({ payload: { countSessionId: product.countSessionId, event: { action: 'QTY_ADD', qtyAfter: 15 } } });
    });

    it('emits nothing when the operation fails', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 1 });
      t.clearEvents();
      expect((await postQuantity(agent, product.id, { op: 'REMOVE', amount: 9 })).status).toBe(422);
      expect((await postQuantity(agent, product.id, { op: 'SET', quantity: 3, expectedVersion: 7 })).status).toBe(409);
      expect(t.events).toEqual([]);
    });

    it('does not re-emit for a replayed retry', async () => {
      const { agent, product } = await setupInventory(t, { quantity: 1 });
      const clientOpId = opId();
      await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 1 });
      t.clearEvents();
      await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 1 });
      expect(t.events).toEqual([]);
    });
  });
});
