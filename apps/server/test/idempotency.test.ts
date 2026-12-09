/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalJson, requestFingerprint } from '../src/db/idempotency.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, opId, setupInventory } from './helpers/fixtures.js';

describe('idempotency is bound to the request (scope + target + validated body)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const quantityOf = async (id: string) => (await t.prisma.product.findUniqueOrThrow({ where: { id } })).quantity;

  it('rejects a reused clientOpId for a DIFFERENT PRODUCT (409) and does not apply the new operation', async () => {
    const { agent, product, session, user } = await setupInventory(t, { quantity: 10 });
    const other = await createProduct(t, { countSessionId: session.id, userId: user.id, quantity: 100 });
    const clientOpId = opId('shared');

    const first = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 5 });
    expect(first.status).toBe(200);

    const wrongProduct = await agent.post(`/api/products/${other.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 5 });
    expect(wrongProduct.status).toBe(409);
    expect(wrongProduct.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await quantityOf(other.id)).toBe(100); // the second operation was NOT applied...
    expect(await quantityOf(product.id)).toBe(15); // ...and the first one was not touched either
    expect(await t.prisma.auditEvent.count({ where: { productId: other.id } })).toBe(0);

    // the original request still replays
    const replay = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 5 });
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.event.id).toBe(first.body.event.id);
  });

  it('rejects a reused clientOpId for a DIFFERENT OP on the same product (409)', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 10 });
    const clientOpId = opId('shared');
    expect((await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 5 })).status).toBe(200);

    const differentOp = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'REMOVE', amount: 5 });
    expect(differentOp.status).toBe(409);
    expect(differentOp.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await quantityOf(product.id)).toBe(15);
    expect(await t.prisma.auditEvent.count({ where: { productId: product.id, action: 'QTY_REMOVE' } })).toBe(0);
  });

  it('rejects a reused clientOpId with a DIFFERENT BODY (amount, reason) but replays an identical one', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 10 });
    const clientOpId = opId('shared');
    const first = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 5, reason: 'delivery' });
    expect(first.status).toBe(200);

    expect((await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 6, reason: 'delivery' })).status).toBe(409);
    expect((await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId, op: 'ADD', amount: 5, reason: 'other' })).status).toBe(409);
    expect(await quantityOf(product.id)).toBe(15);

    // Same operation: key order and an explicit default (`method: 'MANUAL'`) do not matter, the VALIDATED body is compared.
    const same = await agent
      .post(`/api/products/${product.id}/quantity`)
      .send({ reason: 'delivery', method: 'MANUAL', amount: 5, op: 'ADD', clientOpId });
    expect(same.status).toBe(200);
    expect(same.body.replayed).toBe(true);
    expect(await quantityOf(product.id)).toBe(15);
  });

  it('rejects reuse across other mutations: product edit on another product, session transition on another session', async () => {
    const { agent, product, session, user } = await setupInventory(t, { name: 'First' });
    const second = await createProduct(t, { countSessionId: session.id, userId: user.id, name: 'Second' });

    const editId = opId('edit');
    expect((await agent.patch(`/api/products/${product.id}`).send({ clientOpId: editId, name: 'First renamed', expectedVersion: 0 })).status).toBe(200);
    const wrongEdit = await agent.patch(`/api/products/${second.id}`).send({ clientOpId: editId, name: 'First renamed', expectedVersion: 0 });
    expect(wrongEdit.status).toBe(409);
    expect(wrongEdit.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await t.prisma.product.findUniqueOrThrow({ where: { id: second.id } })).name).toBe('Second');

    const completeId = opId('complete');
    expect((await agent.post(`/api/count-sessions/${session.id}/complete`).send({ clientOpId: completeId })).status).toBe(200);
    const otherSession = await createCountSession(t, user.id, { name: 'Other' });
    const wrongTransition = await agent.post(`/api/count-sessions/${otherSession.id}/complete`).send({ clientOpId: completeId });
    expect(wrongTransition.status).toBe(409);
    expect(wrongTransition.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await t.prisma.countSession.findUniqueOrThrow({ where: { id: otherSession.id } })).status).toBe('ACTIVE');
  });

  it('rejects a reused clientOpId for a different pack link target', async () => {
    const { agent, product, session, user } = await setupInventory(t, {});
    const other = await createProduct(t, { countSessionId: session.id, userId: user.id });
    const clientOpId = opId('link');
    expect((await agent.post(`/api/products/${product.id}/barcodes`).send({ clientOpId, barcode: '7291230000011', unitsPerScan: 6 })).status).toBe(201);
    const res = await agent.post(`/api/products/${other.id}/barcodes`).send({ clientOpId, barcode: '7291230000011', unitsPerScan: 6 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await t.prisma.productBarcode.count({ where: { productId: other.id, unitsPerScan: 6 } })).toBe(0);
  });
});

describe('requestFingerprint', () => {
  const base = { scope: 'product.quantity', target: 'p1', body: { clientOpId: 'a', op: 'ADD', amount: 5, method: 'MANUAL' } };

  it('ignores clientOpId and key order, and treats undefined like a missing key', () => {
    const same = { scope: 'product.quantity', target: 'p1', body: { method: 'MANUAL', amount: 5, op: 'ADD', clientOpId: 'zzz', reason: undefined } };
    expect(requestFingerprint(same)).toBe(requestFingerprint(base));
  });

  it('changes with the scope, the target and any body value', () => {
    const f = requestFingerprint(base);
    expect(requestFingerprint({ ...base, scope: 'product.update' })).not.toBe(f);
    expect(requestFingerprint({ ...base, target: 'p2' })).not.toBe(f);
    expect(requestFingerprint({ ...base, target: null })).not.toBe(f);
    expect(requestFingerprint({ ...base, body: { ...base.body, amount: 6 } })).not.toBe(f);
    expect(requestFingerprint({ ...base, body: { ...base.body, op: 'REMOVE' } })).not.toBe(f);
  });

  it('canonicalises nested objects and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}');
  });
});
