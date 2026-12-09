/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUserAndLogin, opId } from './helpers/fixtures.js';

describe('Products API', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
  let sessionId: string;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await createUserAndLogin(t, { username: 'counter1', displayName: 'Counter One' });
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    sessionId = (await createCountSession(t, admin.user.id)).id;
    t.clearEvents();
  });

  const post = (body: Record<string, unknown>) =>
    admin.agent.post('/api/products').send({ clientOpId: opId(), barcode: '7290001000011', name: 'Olive Oil 1L', unitPriceAgorot: 3590, ...body });

  describe('create', () => {
    it('creates a UNIT product with its own barcode, quantity 0 and a PRODUCT_CREATE event', async () => {
      const res = await post({ source: 'SCAN', method: 'CAMERA' });
      expect(res.status).toBe(201);
      expect(res.body.product).toMatchObject({
        countSessionId: sessionId,
        primaryBarcode: '7290001000011',
        name: 'Olive Oil 1L',
        unitPriceAgorot: 3590,
        quantity: 0,
        valueAgorot: 0,
        kind: 'UNIT',
        packSize: null,
        version: 0,
        source: 'SCAN',
        createdById: admin.user.id,
        updatedById: admin.user.id,
      });
      expect(res.body.product.barcodes).toEqual([
        expect.objectContaining({ barcode: '7290001000011', unitsPerScan: 1, label: null }),
      ]);

      const events = await t.prisma.auditEvent.findMany({ where: { productId: res.body.product.id } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: 'PRODUCT_CREATE',
        userId: admin.user.id,
        username: 'counter1',
        displayName: 'Counter One',
        countSessionId: sessionId,
        barcode: '7290001000011',
        method: 'CAMERA',
        qtyAfter: 0,
        priceAfterAgorot: 3590,
      });
      expect(JSON.parse(events[0]!.newValue ?? '{}')).toMatchObject({ name: 'Olive Oil 1L', unitPriceAgorot: 3590 });

      expect(t.events.map((e) => e.type)).toEqual(['product:created', 'activity:new']);
    });

    it('every new product is a plain UNIT product: kind and packSize are no longer accepted (400, nothing written)', async () => {
      const plain = await post({ barcode: '7290001000028', name: 'Cola 6-pack', unitPriceAgorot: 2700, unitLabel: '1/6' });
      expect(plain.status).toBe(201);
      expect(plain.body.product).toMatchObject({ kind: 'UNIT', packSize: null, unitPriceAgorot: 2700, unitLabel: '1/6' });

      for (const [i, extra] of [{ kind: 'PACK' }, { kind: 'UNIT' }, { packSize: 6 }, { kind: 'PACK', packSize: 6 }].entries()) {
        const res = await post({ barcode: `72900010350${i}`, ...extra });
        expect(res.status, JSON.stringify(extra)).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
      expect(await t.prisma.product.count({ where: { countSessionId: sessionId } })).toBe(1);
    });

    it('rejects a duplicate barcode with 409 and writes nothing', async () => {
      await post({});
      const eventsBefore = await t.prisma.auditEvent.count();
      const productsBefore = await t.prisma.product.count({ where: { countSessionId: sessionId } });
      const dup = await post({ name: 'Another name' });
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe('DUPLICATE_BARCODE');
      expect(await t.prisma.auditEvent.count()).toBe(eventsBefore);
      expect(await t.prisma.product.count({ where: { countSessionId: sessionId } })).toBe(productsBefore);
    });

    it('also rejects a barcode that is already a linked pack of another product', async () => {
      await createProduct(t, {
        countSessionId: sessionId,
        userId: admin.user.id,
        barcode: '7290002000011',
        packLinks: [{ barcode: '7290002000028', unitsPerScan: 6 }],
      });
      const res = await post({ barcode: '7290002000028' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('DUPLICATE_BARCODE');
    });

    it('lets exactly one of many concurrent creates with the same barcode win', async () => {
      const results = await Promise.all(Array.from({ length: 10 }, () => post({ barcode: '7290003000011' })));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 409)).toHaveLength(9);
      expect(await t.prisma.product.count({ where: { countSessionId: sessionId, primaryBarcode: '7290003000011' } })).toBe(1);
      expect(await t.prisma.auditEvent.count({ where: { action: 'PRODUCT_CREATE', barcode: '7290003000011' } })).toBe(1);
    });

    it('allows the same barcode in a different session', async () => {
      await post({ barcode: '7290004000011' });
      await t.prisma.countSession.update({ where: { id: sessionId }, data: { status: 'COMPLETED' } });
      const other = await createCountSession(t, admin.user.id);
      const res = await post({ barcode: '7290004000011' });
      expect(res.status).toBe(201);
      expect(res.body.product.countSessionId).toBe(other.id);
    });

    it('validates input and refuses writes when no session is ACTIVE', async () => {
      expect((await post({ name: '' })).status).toBe(400);
      expect((await post({ unitPriceAgorot: -5 })).status).toBe(400);
      expect((await post({ unitPriceAgorot: 12.5 })).status).toBe(400);
      expect((await post({ barcode: 'has space' })).status).toBe(400);
      expect((await admin.agent.post('/api/products').send({ barcode: '729', name: 'x', unitPriceAgorot: 1 })).status).toBe(400); // no clientOpId
      await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED' } });
      const res = await post({ barcode: '7290005000011' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SESSION_NOT_ACTIVE');
    });

    it('is idempotent: retrying with the same clientOpId creates one product and one event', async () => {
      const clientOpId = opId();
      const a = await post({ clientOpId, barcode: '7290006000011' });
      const b = await post({ clientOpId, barcode: '7290006000011' });
      expect(a.status).toBe(201);
      expect(b.status).toBe(200);
      expect(b.body.replayed).toBe(true);
      expect(b.body.product.id).toBe(a.body.product.id);
      expect(await t.prisma.product.count({ where: { primaryBarcode: '7290006000011' } })).toBe(1);
      expect(await t.prisma.auditEvent.count({ where: { action: 'PRODUCT_CREATE', barcode: '7290006000011' } })).toBe(1);
    });
  });

  describe('read and search', () => {
    it('gets a product with its barcodes, and 404s for unknown ids', async () => {
      const product = await createProduct(t, {
        countSessionId: sessionId,
        userId: admin.user.id,
        barcode: '7290007000011',
        packLinks: [{ barcode: '7290007000028', unitsPerScan: 6, label: '6-pack' }],
      });
      const res = await admin.agent.get(`/api/products/${product.id}`);
      expect(res.status).toBe(200);
      expect(res.body.product.barcodes).toEqual([
        expect.objectContaining({ barcode: '7290007000011', unitsPerScan: 1 }),
        expect.objectContaining({ barcode: '7290007000028', unitsPerScan: 6, label: '6-pack' }),
      ]);
      expect((await admin.agent.get('/api/products/missing')).status).toBe(404);
    });

    it('resolves a barcode to (product, unitsPerScan), pack barcodes included', async () => {
      await createProduct(t, {
        countSessionId: sessionId,
        userId: admin.user.id,
        barcode: '7290008000011',
        name: 'Beer',
        packLinks: [{ barcode: '7290008000028', unitsPerScan: 6 }],
      });
      const single = await admin.agent.get('/api/products/by-barcode/7290008000011');
      expect(single.body).toMatchObject({ unitsPerScan: 1, matchedBarcode: '7290008000011', product: { name: 'Beer' } });
      const pack = await admin.agent.get('/api/products/by-barcode/7290008000028');
      expect(pack.body).toMatchObject({ unitsPerScan: 6, matchedBarcode: '7290008000028', product: { name: 'Beer' } });
      expect((await admin.agent.get('/api/products/by-barcode/0000000000000')).status).toBe(404);
    });

    it('searches by name or barcode prefix, filters, sorts and paginates', async () => {
      const mk = (name: string, barcode: string, qty: number, price: number, extra: object = {}) =>
        createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name, barcode, quantity: qty, unitPriceAgorot: price, ...extra });
      await mk('Olive Oil 1L', '7290010000011', 15, 3590);
      await mk('Olive Spread', '7290010000028', 2, 1500);
      await mk('Milk 3%', '7290020000011', 24, 650);
      await mk('שמן זית', '7290030000011', 3, 4000, { packLinks: [{ barcode: '7290030000028', unitsPerScan: 12 }] });
      await mk('Cola 6-pack', '7290040000011', 1, 2700, { kind: 'PACK', packSize: 6 });

      const byName = await admin.agent.get('/api/products?q=olive');
      expect(byName.body.items.map((p: { name: string }) => p.name).sort()).toEqual(['Olive Oil 1L', 'Olive Spread']);
      const byBarcode = await admin.agent.get('/api/products?q=72900200');
      expect(byBarcode.body.items.map((p: { name: string }) => p.name)).toEqual(['Milk 3%']);
      const byPackBarcode = await admin.agent.get('/api/products?q=7290030000028');
      expect(byPackBarcode.body.items.map((p: { name: string }) => p.name)).toEqual(['שמן זית']);
      const byHebrew = await admin.agent.get(`/api/products?q=${encodeURIComponent('זית')}`);
      expect(byHebrew.body.total).toBe(1);

      // The kind filter is gone: an old client's ?kind= is ignored and lists everything.
      const ignored = await admin.agent.get('/api/products?kind=PACK');
      expect(ignored.status).toBe(200);
      expect(ignored.body.total).toBe(5);

      const byQty = await admin.agent.get('/api/products?sort=quantity&order=desc');
      expect(byQty.body.items.map((p: { quantity: number }) => p.quantity)).toEqual([24, 15, 3, 2, 1]);
      const byValue = await admin.agent.get('/api/products?sort=value&order=desc');
      expect(byValue.body.items.map((p: { name: string }) => p.name)).toEqual(['Olive Oil 1L', 'Milk 3%', 'שמן זית', 'Olive Spread', 'Cola 6-pack']);
      expect(byValue.body.items[0].valueAgorot).toBe(15 * 3590);

      const page2 = await admin.agent.get('/api/products?sort=name&pageSize=2&page=2');
      expect(page2.body).toMatchObject({ total: 5, page: 2, pageSize: 2 });
      expect(page2.body.items).toHaveLength(2);
    });

    it('returns an empty page when there is no ACTIVE session', async () => {
      await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED' } });
      const res = await admin.agent.get('/api/products');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ items: [], total: 0 });
    });
  });

  describe('edit name and price', () => {
    it('writes PRODUCT_NAME_CHANGE and PRICE_CHANGE with before/after values under one operationId', async () => {
      const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Milk', unitPriceAgorot: 650, quantity: 5 });
      const res = await admin.agent
        .patch(`/api/products/${product.id}`)
        .send({ clientOpId: opId(), name: 'Milk 3%', unitPriceAgorot: 700, reason: 'supplier change', expectedVersion: 0 });
      expect(res.status).toBe(200);
      expect(res.body.product).toMatchObject({ name: 'Milk 3%', unitPriceAgorot: 700, version: 1, quantity: 5, valueAgorot: 3500 });

      const events = await t.prisma.auditEvent.findMany({ where: { productId: product.id }, orderBy: { createdAt: 'asc' } });
      expect(events.map((e) => e.action).sort()).toEqual(['PRICE_CHANGE', 'PRODUCT_NAME_CHANGE']);
      expect(new Set(events.map((e) => e.operationId)).size).toBe(1);
      const price = events.find((e) => e.action === 'PRICE_CHANGE')!;
      expect(price).toMatchObject({ priceBeforeAgorot: 650, priceAfterAgorot: 700, reason: 'supplier change', userId: admin.user.id });
      const name = events.find((e) => e.action === 'PRODUCT_NAME_CHANGE')!;
      expect(JSON.parse(name.prevValue ?? '{}')).toEqual({ name: 'Milk' });
      expect(JSON.parse(name.newValue ?? '{}')).toEqual({ name: 'Milk 3%' });
      expect(t.events.filter((e) => e.type === 'product:updated')).toHaveLength(1);
    });

    it('writes only the event for what changed, and nothing for a no-op', async () => {
      const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Tea', unitPriceAgorot: 900 });
      await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), unitPriceAgorot: 950, expectedVersion: 0 });
      const noop = await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), name: 'Tea', unitPriceAgorot: 950, expectedVersion: 1 });
      expect(noop.status).toBe(200);
      expect(noop.body.product.version).toBe(1);
      const events = await t.prisma.auditEvent.findMany({ where: { productId: product.id } });
      expect(events.map((e) => e.action)).toEqual(['PRICE_CHANGE']);
      expect((await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), expectedVersion: 1 })).status).toBe(400);
    });

    it('REQUIRES expectedVersion (400 without it) and does not touch the product', async () => {
      const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Salt', unitPriceAgorot: 300 });
      const res = await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), name: 'Sea salt' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.body.error.details)).toContain('expectedVersion');
      const row = await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } });
      expect(row).toMatchObject({ name: 'Salt', version: 0 });
    });

    it('rejects a stale expectedVersion with 409 and the current product', async () => {
      const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Sugar', unitPriceAgorot: 500 });
      await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), name: 'Sugar 1kg', expectedVersion: 0 });
      const res = await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), name: 'Other', expectedVersion: 0 });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('VERSION_CONFLICT');
      expect(res.body.error.details.current).toMatchObject({ name: 'Sugar 1kg', version: 1 });
      expect(res.body.error.details.lastChange).toMatchObject({ username: 'counter1', action: 'PRODUCT_NAME_CHANGE' });
    });
  });

  describe('pack links', () => {
    it('adds a pack link (PACK_LINK_ADD with unitsPerScan), resolves it, and removes it (PACK_LINK_REMOVE)', async () => {
      const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, barcode: '7290050000011', name: 'Beer' });
      const add = await admin.agent
        .post(`/api/products/${product.id}/barcodes`)
        .send({ clientOpId: opId(), barcode: '7290050000028', unitsPerScan: 6, label: '6-pack' });
      expect(add.status).toBe(201);
      expect(add.body.product.version).toBe(1);
      const link = add.body.product.barcodes.find((b: { barcode: string }) => b.barcode === '7290050000028');
      expect(link).toMatchObject({ unitsPerScan: 6, label: '6-pack' });

      const addEvent = await t.prisma.auditEvent.findFirstOrThrow({ where: { productId: product.id, action: 'PACK_LINK_ADD' } });
      expect(addEvent).toMatchObject({ unitsPerScan: 6, barcode: '7290050000028', userId: admin.user.id });
      expect(JSON.parse(addEvent.newValue ?? '{}')).toEqual({ barcode: '7290050000028', unitsPerScan: 6, label: '6-pack' });
      expect((await admin.agent.get('/api/products/by-barcode/7290050000028')).body.unitsPerScan).toBe(6);

      const dup = await admin.agent.post(`/api/products/${product.id}/barcodes`).send({ clientOpId: opId(), barcode: '7290050000028', unitsPerScan: 12 });
      expect(dup.status).toBe(409);
      expect((await admin.agent.post(`/api/products/${product.id}/barcodes`).send({ clientOpId: opId(), barcode: '7290050000035', unitsPerScan: 1 })).status).toBe(400);

      const remove = await admin.agent.delete(`/api/products/${product.id}/barcodes/${link.id}`).send({ clientOpId: opId() });
      expect(remove.status).toBe(200);
      expect(remove.body.product.barcodes).toHaveLength(1);
      const removeEvent = await t.prisma.auditEvent.findFirstOrThrow({ where: { productId: product.id, action: 'PACK_LINK_REMOVE' } });
      expect(removeEvent.unitsPerScan).toBe(6);
      expect(JSON.parse(removeEvent.prevValue ?? '{}')).toMatchObject({ barcode: '7290050000028', unitsPerScan: 6 });
      expect((await admin.agent.get('/api/products/by-barcode/7290050000028')).status).toBe(404);
    });

    it("refuses to remove the product's own barcode", async () => {
      const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id });
      const own = product.barcodes.find((b) => b.unitsPerScan === 1)!;
      const res = await admin.agent.delete(`/api/products/${product.id}/barcodes/${own.id}`).send({ clientOpId: opId() });
      expect(res.status).toBe(422);
      expect(await t.prisma.productBarcode.count({ where: { productId: product.id } })).toBe(1);
    });
  });
});
