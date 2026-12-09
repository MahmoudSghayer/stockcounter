/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { TEST_PASSWORD, createCountSession, createProduct, createUser, loginAs, opId, setupInventory } from './helpers/fixtures.js';

/**
 * What the offline scanner relies on at the server: the snapshot it keeps on the phone, `countedAt` stored in the audit meta
 * (and only there), and the idempotent resend of a queued count (the same clientOpId + body twice is counted once).
 */
describe('offline scanning: the server side', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const metaOf = (json: string | null): Record<string, unknown> => JSON.parse(json ?? '{}') as Record<string, unknown>;

  it('GET /api/products/snapshot returns every product of the ACTIVE session, with barcodes and versions', async () => {
    const { agent, session, user } = await setupInventory(t, { quantity: 4 });
    await createProduct(t, { countSessionId: session.id, userId: user.id, packLinks: [{ barcode: '7290000099991', unitsPerScan: 6 }] });
    const res = await agent.get('/api/products/snapshot');
    expect(res.status).toBe(200);
    expect(res.body.countSessionId).toBe(session.id);
    expect(res.body.products).toHaveLength(2);
    const products = res.body.products as Array<{ barcodes: Array<{ unitsPerScan: number }> }>;
    const withPack = products.find((p) => p.barcodes.length === 2);
    expect(withPack?.barcodes.map((b) => b.unitsPerScan).sort()).toEqual([1, 6]);
    expect(typeof res.body.products[0].version).toBe('number');
    expect(typeof res.body.generatedAt).toBe('string');
  });

  it('the snapshot needs a login and is empty while no session is active', async () => {
    expect((await t.agent().get('/api/products/snapshot')).status).toBe(401);
    const { user } = await createUser(t);
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED', endedAt: new Date() } });
    const agent = await loginAs(t, { username: user.username, password: TEST_PASSWORD });
    const res = await agent.get('/api/products/snapshot');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ countSessionId: null, products: [] });
  });

  it('stores countedAt in the audit meta and leaves createdAt as the server time', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 0 });
    const countedAt = new Date(t.clock.now().getTime() - 3 * 60 * 60 * 1000).toISOString(); // counted three hours ago
    const res = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId(), op: 'ADD', amount: 2, method: 'CAMERA', countedAt });
    expect(res.status).toBe(200);
    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { productId: product.id, action: 'QTY_ADD' } });
    expect(metaOf(event.meta)).toMatchObject({ op: 'ADD', countedAt });
    // the event is dated by the SERVER when it was applied (not 3 hours ago): every existing metric and filter is unchanged
    expect(Math.abs(event.createdAt.getTime() - t.clock.now().getTime())).toBeLessThan(60_000);
  });

  it('keeps a wild phone clock as text (countedAtRejected) but still applies the count', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 0 });
    const future = new Date(t.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString();
    const res = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId(), op: 'ADD', amount: 1, countedAt: future });
    expect(res.status).toBe(200);
    expect(res.body.product.quantity).toBe(1);
    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { productId: product.id, action: 'QTY_ADD' } });
    const meta = metaOf(event.meta);
    expect(meta.countedAtRejected).toBe(future);
    expect(meta.countedAt).toBeUndefined();
  });

  it('rejects a countedAt that is not a date', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 0 });
    const res = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId(), op: 'ADD', amount: 1, countedAt: 'yesterday' });
    expect(res.status).toBe(400);
  });

  it('a queued count sent twice (same clientOpId and body) is counted once', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 10 });
    const body = { clientOpId: opId('queued'), op: 'ADD', amount: 3, method: 'CAMERA', countedAt: t.clock.now().toISOString() };
    const first = await agent.post(`/api/products/${product.id}/quantity`).send(body);
    const second = await agent.post(`/api/products/${product.id}/quantity`).send(body);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect((await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).quantity).toBe(13);
    expect(await t.prisma.auditEvent.count({ where: { productId: product.id, action: 'QTY_ADD' } })).toBe(1);
  });

  it('two phones that counted the same product offline add up correctly when both send', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 20 });
    const { user: other } = await createUser(t);
    const agentB = await loginAs(t, { username: other.username, password: TEST_PASSWORD });
    const countedAt = t.clock.now().toISOString();
    // phone A queued +5 and +1, phone B queued +7 and a -2 while both were offline; they come back in a mixed order
    const a = [5, 1].map((amount) => ({ clientOpId: opId('a'), op: 'ADD', amount, countedAt }));
    const b = [
      { clientOpId: opId('b'), op: 'ADD', amount: 7, countedAt },
      { clientOpId: opId('b'), op: 'REMOVE', amount: 2, countedAt },
    ];
    const results = await Promise.all([
      ...b.map((body) => agentB.post(`/api/products/${product.id}/quantity`).send(body)),
      ...a.map((body) => agent.post(`/api/products/${product.id}/quantity`).send(body)),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect((await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).quantity).toBe(20 + 5 + 1 + 7 - 2);
  });

  it('a count queued for a session that is no longer active is refused (409) and nothing changes', async () => {
    const { agent, product, session, user } = await setupInventory(t, { quantity: 4 });
    await t.prisma.countSession.update({ where: { id: session.id }, data: { status: 'COMPLETED', endedAt: new Date() } });
    await createCountSession(t, user.id);
    const res = await agent.post(`/api/products/${product.id}/quantity`).send({ clientOpId: opId(), op: 'ADD', amount: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SESSION_NOT_ACTIVE');
    expect((await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).quantity).toBe(4);
  });

  it('a scan that waited offline keeps its countedAt in the BARCODE_SCAN meta', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 0 });
    const countedAt = new Date(t.clock.now().getTime() - 60_000).toISOString();
    const res = await agent.post('/api/scan').send({ clientOpId: opId('scan'), barcode: product.primaryBarcode, method: 'CAMERA', countedAt });
    expect(res.status).toBe(200);
    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { productId: product.id, action: 'BARCODE_SCAN' } });
    expect(metaOf(event.meta)).toMatchObject({ result: 'FOUND', countedAt });
  });
});
