/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_PRICE_AGOROT, MAX_QUANTITY, MAX_UNITS_PER_SCAN } from '@stockcounter/shared';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createProduct, opId, postQuantity, setupInventory } from './helpers/fixtures.js';

describe('quantity ceilings (A3)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const row = (id: string) => t.prisma.product.findUniqueOrThrow({ where: { id } });

  it('caps the RESULT of an ADD at MAX_QUANTITY inside the atomic guard (exact boundary allowed)', async () => {
    const { agent, product } = await setupInventory(t, { quantity: MAX_QUANTITY - 5 });
    const over = await postQuantity(agent, product.id, { op: 'ADD', amount: 6 });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('UNPROCESSABLE');
    expect(over.body.error.details).toMatchObject({ max: MAX_QUANTITY, attemptedQuantity: MAX_QUANTITY + 1 });
    expect(await row(product.id)).toMatchObject({ quantity: MAX_QUANTITY - 5, version: 0 });
    expect(await t.prisma.auditEvent.count({ where: { productId: product.id } })).toBe(0);

    const exact = await postQuantity(agent, product.id, { op: 'ADD', amount: 5 });
    expect(exact.status).toBe(200);
    expect(exact.body.product.quantity).toBe(MAX_QUANTITY);
    expect((await postQuantity(agent, product.id, { op: 'ADD', amount: 1 })).status).toBe(422);
    expect((await row(product.id)).quantity).toBe(MAX_QUANTITY);
  });

  it('holds the ceiling under concurrency: 20 simultaneous +100,000 from 0 land exactly 10 times', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 0 });
    const results = await Promise.all(Array.from({ length: 20 }, () => postQuantity(agent, product.id, { op: 'ADD', amount: 100_000 })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(10);
    expect(results.filter((r) => r.status === 422)).toHaveLength(10);
    expect((await row(product.id)).quantity).toBe(MAX_QUANTITY);
    expect(await t.prisma.auditEvent.count({ where: { productId: product.id, action: 'QTY_ADD' } })).toBe(10);
  });

  it('caps the resolved delta of packs x unitsPerScan + singles', async () => {
    const PACK = '7291110000028';
    const { agent, product } = await setupInventory(t, {
      quantity: 0,
      barcode: '7291110000011',
      packLinks: [{ barcode: PACK, unitsPerScan: MAX_UNITS_PER_SCAN }],
    });
    const tooMany = await postQuantity(agent, product.id, { op: 'ADD', packs: 2000, barcodeUsed: PACK });
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.error.details).toMatchObject({ max: MAX_QUANTITY, requested: 2_000_000 });
    expect((await row(product.id)).quantity).toBe(0);

    const boundary = await postQuantity(agent, product.id, { op: 'ADD', packs: 1000, barcodeUsed: PACK });
    expect(boundary.status).toBe(200);
    expect(boundary.body.qtyDelta).toBe(MAX_QUANTITY);
    expect((await postQuantity(agent, product.id, { op: 'ADD', singles: 1, packs: 0 })).status).toBe(422);
  });

  it('caps SET / CORRECT (resolved from packs) and rejects out-of-range numbers at the schema', async () => {
    const PACK = '7291120000028';
    const { agent, product } = await setupInventory(t, {
      quantity: 5,
      barcode: '7291120000011',
      packLinks: [{ barcode: PACK, unitsPerScan: MAX_UNITS_PER_SCAN }],
    });
    const set = await postQuantity(agent, product.id, { op: 'SET', packs: 1001, barcodeUsed: PACK, expectedVersion: 0 });
    expect(set.status).toBe(422);
    expect((await postQuantity(agent, product.id, { op: 'SET', quantity: MAX_QUANTITY + 1, expectedVersion: 0 })).status).toBe(400);
    expect((await postQuantity(agent, product.id, { op: 'ADD', amount: MAX_QUANTITY + 1 })).status).toBe(400);
    expect((await row(product.id)).quantity).toBe(5);
    const ok = await postQuantity(agent, product.id, { op: 'SET', packs: 1000, barcodeUsed: PACK, expectedVersion: 0 });
    expect(ok.status).toBe(200);
    expect(ok.body.product.quantity).toBe(MAX_QUANTITY);
  });

  it('bounds negative stock too when allowNegative is on', async () => {
    const { agent, product } = await setupInventory(t, { quantity: -MAX_QUANTITY + 2 });
    await t.prisma.appSetting.upsert({
      where: { key: 'inventory.allowNegative' },
      create: { key: 'inventory.allowNegative', value: 'true' },
      update: { value: 'true' },
    });
    try {
      expect((await postQuantity(agent, product.id, { op: 'REMOVE', amount: 3 })).status).toBe(422);
      expect((await postQuantity(agent, product.id, { op: 'REMOVE', amount: 2 })).status).toBe(200);
      expect((await row(product.id)).quantity).toBe(-MAX_QUANTITY);
      expect((await postQuantity(agent, product.id, { op: 'SET', quantity: -MAX_QUANTITY - 1, expectedVersion: 1 })).status).toBe(400);
    } finally {
      await t.prisma.appSetting.delete({ where: { key: 'inventory.allowNegative' } });
    }
  });

  it('rejects unitsPerScan above MAX_UNITS_PER_SCAN when linking a pack (and accepts the maximum)', async () => {
    const { agent, product } = await setupInventory(t, {});
    const tooBig = await agent
      .post(`/api/products/${product.id}/barcodes`)
      .send({ clientOpId: opId(), barcode: '7291130000011', unitsPerScan: MAX_UNITS_PER_SCAN + 1 });
    expect(tooBig.status).toBe(400);
    const max = await agent
      .post(`/api/products/${product.id}/barcodes`)
      .send({ clientOpId: opId(), barcode: '7291130000028', unitsPerScan: MAX_UNITS_PER_SCAN });
    expect(max.status).toBe(201);
  });

  it('keeps session totals safe: max qty x max price is exact, and an absurd session cannot 500', async () => {
    const { agent, session, user } = await setupInventory(t, { quantity: MAX_QUANTITY, unitPriceAgorot: MAX_PRICE_AGOROT });
    const one = await agent.get(`/api/count-sessions/${session.id}`);
    expect(one.status).toBe(200);
    expect(one.body.session.totals.valueAgorot).toBe(MAX_QUANTITY * MAX_PRICE_AGOROT); // 1e14, exact in a double

    // 100 more products at both maxima: the SQL sum (1.01e16) is past 2^53, so the API must clamp instead of failing.
    await t.prisma.product.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({
        countSessionId: session.id,
        primaryBarcode: `729999000${String(i).padStart(4, '0')}`,
        name: `Max ${i}`,
        unitPriceAgorot: MAX_PRICE_AGOROT,
        quantity: MAX_QUANTITY,
        createdById: user.id,
        updatedById: user.id,
      })),
    });
    const huge = await agent.get(`/api/count-sessions/${session.id}`);
    expect(huge.status).toBe(200);
    expect(huge.body.session.totals.valueAgorot).toBe(Number.MAX_SAFE_INTEGER);
    expect(huge.body.session.totals.productCount).toBe(101);
    expect((await agent.get('/api/count-sessions')).status).toBe(200);
  });
});

describe('pack contract (A4): amount is rejected next to a pack barcode', () => {
  let t: TestApp;
  const PACK = '7291140000028';
  const OWN = '7291140000011';
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const setup = () => setupInventory(t, { quantity: 10, barcode: OWN, packLinks: [{ barcode: PACK, unitsPerScan: 6, label: '6-pack' }] });

  it('400 VALIDATION_ERROR for amount (ADD/REMOVE) or quantity (SET/CORRECT) with a pack barcodeUsed, nothing changes', async () => {
    const { agent, product } = await setup();
    for (const body of [
      { op: 'ADD', amount: 1, barcodeUsed: PACK },
      { op: 'REMOVE', amount: 1, barcodeUsed: PACK },
      { op: 'SET', quantity: 20, barcodeUsed: PACK, expectedVersion: 0 },
      { op: 'CORRECT', quantity: 20, barcodeUsed: PACK, expectedVersion: 0, reason: 'recount' },
    ]) {
      const res = await postQuantity(agent, product.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.body.error.details)).toContain('packs and singles');
    }
    expect(await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ quantity: 10, version: 0 });
    expect(await t.prisma.auditEvent.count({ where: { productId: product.id } })).toBe(0);
  });

  it('with the product\'s own (unit) barcode, amount works and the audit row is consistent (unitsPerScan 1)', async () => {
    const { agent, product } = await setup();
    const res = await postQuantity(agent, product.id, { op: 'ADD', amount: 3, barcodeUsed: OWN });
    expect(res.status).toBe(200);
    expect(res.body.event).toMatchObject({ qtyDelta: 3, unitsPerScan: 1, barcode: OWN });
  });

  it('packs/singles with the pack barcode is the supported path: "Add 1" = 1 pack = N units', async () => {
    const { agent, product } = await setup();
    const res = await postQuantity(agent, product.id, { op: 'ADD', packs: 1, barcodeUsed: PACK });
    expect(res.status).toBe(200);
    expect(res.body.event).toMatchObject({ qtyDelta: 6, unitsPerScan: 6, barcode: PACK });
    expect(res.body.product.quantity).toBe(16);
  });

  it('plain amount without any barcode still works for a product that has pack links', async () => {
    const { agent, product, session, user } = await setup();
    const other = await createProduct(t, { countSessionId: session.id, userId: user.id, quantity: 0 });
    expect((await postQuantity(agent, product.id, { op: 'ADD', amount: 2 })).status).toBe(200);
    expect((await postQuantity(agent, other.id, { op: 'ADD', amount: 2 })).status).toBe(200);
  });
});
