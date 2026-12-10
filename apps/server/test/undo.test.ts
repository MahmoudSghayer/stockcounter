/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUserAndLogin, opId, postQuantity } from './helpers/fixtures.js';

/**
 * UNDO of the last count: an ordinary opposite ADD/REMOVE that carries `undoOf` (the clientOpId of the count it reverses).
 * The server checks the rules and stores the original event's id as `meta.undoOf`; analytics net out by themselves.
 */
describe('undo of the last count', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const PACK_BARCODE = '7290000099991';

  async function setup(quantity = 10) {
    const { user: admin } = await createUserAndLogin(t, { username: `admin-${opId('a')}` });
    const session = await createCountSession(t, admin.id);
    const product = await createProduct(t, { countSessionId: session.id, userId: admin.id, quantity, packLinks: [{ barcode: PACK_BARCODE, unitsPerScan: 6, label: '6-pack' }] });
    const alice = await createUserAndLogin(t, { username: `alice-${opId('w')}`, role: 'WORKER', displayName: 'Alice' });
    const bob = await createUserAndLogin(t, { username: `bob-${opId('w')}`, role: 'WORKER', displayName: 'Bob' });
    return { product, alice, bob };
  }
  const quantityOf = async (id: string) => (await t.prisma.product.findUniqueOrThrow({ where: { id } })).quantity;

  it('ADD n is undone by REMOVE n: the audit event points at the original and belongs to the same worker', async () => {
    const { product, alice } = await setup(10);
    const original = opId('orig');
    const add = await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: original, op: 'ADD', amount: 4, method: 'CAMERA' });
    expect(add.status).toBe(200);
    expect(await quantityOf(product.id)).toBe(14);

    const undo = await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId('undo'), op: 'REMOVE', amount: 4, method: 'CAMERA', undoOf: original });
    expect(undo.status).toBe(200);
    expect(undo.body.product.quantity).toBe(10);
    expect(undo.body.event).toMatchObject({ action: 'QTY_REMOVE', qtyBefore: 14, qtyDelta: -4, qtyAfter: 10, userId: alice.user.id });
    expect(undo.body.event.meta).toMatchObject({ undoOf: add.body.event.id as string });
    // an ordinary event in the log (not a special action), so the totals net out: +4 and -4
    const events = await t.prisma.auditEvent.findMany({ where: { productId: product.id, action: { in: ['QTY_ADD', 'QTY_REMOVE'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    expect(events.map((e) => [e.action, e.qtyDelta, e.userId])).toEqual([
      ['QTY_ADD', 4, alice.user.id],
      ['QTY_REMOVE', -4, alice.user.id],
    ]);
    expect(JSON.parse(events[1]!.meta ?? '{}')).toMatchObject({ op: 'REMOVE', undoOf: events[0]!.id });
    expect(JSON.parse(events[0]!.meta ?? '{}')).not.toHaveProperty('undoOf');
  });

  it('REMOVE n is undone by ADD n', async () => {
    const { product, alice } = await setup(10);
    const original = opId('orig');
    await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: original, op: 'REMOVE', amount: 3, method: 'MANUAL' });
    const undo = await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId('undo'), op: 'ADD', amount: 3, method: 'MANUAL', undoOf: original });
    expect(undo.status).toBe(200);
    expect(undo.body.product.quantity).toBe(10);
    expect(undo.body.event).toMatchObject({ action: 'QTY_ADD', qtyDelta: 3 });
  });

  it('a pack count (packs + barcodeUsed) is undone with the same packs', async () => {
    const { product, alice } = await setup(0);
    const original = opId('orig');
    const add = await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: original, op: 'ADD', packs: 2, barcodeUsed: PACK_BARCODE, method: 'CAMERA' });
    expect(add.body.product.quantity).toBe(12);
    const undo = await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId('undo'), op: 'REMOVE', packs: 2, barcodeUsed: PACK_BARCODE, method: 'CAMERA', undoOf: original });
    expect(undo.status).toBe(200);
    expect(undo.body.product.quantity).toBe(0);
    expect(undo.body.event.meta).toMatchObject({ undoOf: add.body.event.id as string });
  });

  it("refuses to undo another worker's count (403) and changes nothing", async () => {
    const { product, alice, bob } = await setup(10);
    const original = opId('orig');
    await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: original, op: 'ADD', amount: 2, method: 'MANUAL' });
    const undo = await bob.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId('undo'), op: 'REMOVE', amount: 2, method: 'MANUAL', undoOf: original });
    expect(undo.status).toBe(403);
    expect(await quantityOf(product.id)).toBe(12);
  });

  it('if somebody else changed the quantity so that it would go negative: 422 NEGATIVE_QUANTITY, nothing happens, no event is written', async () => {
    const { product, alice, bob } = await setup(0);
    const original = opId('orig');
    await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: original, op: 'ADD', amount: 3, method: 'MANUAL' });
    await bob.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId('bob'), op: 'REMOVE', amount: 2, method: 'MANUAL' }); // 3 -> 1
    const before = await t.prisma.auditEvent.count({ where: { productId: product.id } });

    const undo = await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId('undo'), op: 'REMOVE', amount: 3, method: 'MANUAL', undoOf: original });
    expect(undo.status).toBe(422);
    expect(undo.body.error.code).toBe('NEGATIVE_QUANTITY');
    expect(undo.body.error.details.current.quantity).toBe(1);
    expect(await quantityOf(product.id)).toBe(1);
    expect(await t.prisma.auditEvent.count({ where: { productId: product.id } })).toBe(before);
  });

  it('a count can be undone once only (409), and a retry of the same undo is idempotent', async () => {
    const { product, alice } = await setup(10);
    const original = opId('orig');
    await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: original, op: 'ADD', amount: 5, method: 'MANUAL' });
    const body = { clientOpId: opId('undo'), op: 'REMOVE', amount: 5, method: 'MANUAL', undoOf: original };
    expect((await alice.agent.post(`/api/products/${product.id}/quantity`).send(body)).status).toBe(200);
    const retry = await alice.agent.post(`/api/products/${product.id}/quantity`).send(body);
    expect(retry.status).toBe(200);
    expect(retry.body.replayed).toBe(true);
    const again = await alice.agent.post(`/api/products/${product.id}/quantity`).send({ ...body, clientOpId: opId('undo2') });
    expect(again.status).toBe(409);
    expect(await quantityOf(product.id)).toBe(10);
  });

  it('must be the exact opposite on the same product: another amount, the same direction, another product or an unknown count are refused', async () => {
    const { product, alice } = await setup(10);
    const other = await createProduct(t, { countSessionId: product.countSessionId, userId: alice.user.id, quantity: 10 });
    const original = opId('orig');
    await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: original, op: 'ADD', amount: 5, method: 'MANUAL' });
    const send = (productId: string, body: Record<string, unknown>) => alice.agent.post(`/api/products/${productId}/quantity`).send({ clientOpId: opId('u'), method: 'MANUAL', ...body });

    expect((await send(product.id, { op: 'REMOVE', amount: 4, undoOf: original })).status).toBe(422); // not the same amount
    expect((await send(product.id, { op: 'ADD', amount: 5, undoOf: original })).status).toBe(422); // same direction
    expect((await send(other.id, { op: 'REMOVE', amount: 5, undoOf: original })).status).toBe(422); // another product
    expect((await send(product.id, { op: 'REMOVE', amount: 5, undoOf: 'never-sent-op-id' })).status).toBe(422); // unknown
    expect(await quantityOf(product.id)).toBe(15);
    expect(await quantityOf(other.id)).toBe(10);
  });

  it('SET and CORRECT cannot be undone (they have their own flow)', async () => {
    const { product, alice } = await setup(10);
    const setOp = opId('set');
    const set = await postQuantity(alice.agent, product.id, { clientOpId: setOp, op: 'SET', quantity: 20, expectedVersion: 0 });
    expect(set.status).toBe(200);
    const undo = await alice.agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId('undo'), op: 'REMOVE', amount: 10, method: 'MANUAL', undoOf: setOp });
    expect(undo.status).toBe(422);
    expect(await quantityOf(product.id)).toBe(20);
  });
});
