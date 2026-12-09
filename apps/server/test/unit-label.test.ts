/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_UNIT_LABEL, UNIT_LABEL_QUICK, isUnitLabel, unitLabelFromDigits, unitLabelSchema } from '@stockcounter/shared';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUserAndLogin, opId } from './helpers/fixtures.js';

describe('unit of measure label "1/N" (shared contract)', () => {
  it('the quick choices are 1/1, 1/6 and 1/24, with 1/1 as the default', () => {
    expect([...UNIT_LABEL_QUICK]).toEqual(['1/1', '1/6', '1/24']);
    expect(DEFAULT_UNIT_LABEL).toBe('1/1');
  });

  it('accepts exactly ^1/[1-9][0-9]{0,2}$', () => {
    for (const ok of ['1/1', '1/4', '1/6', '1/8', '1/24', '1/99', '1/100', '1/999']) {
      expect(unitLabelSchema.safeParse(ok).success, ok).toBe(true);
      expect(isUnitLabel(ok), ok).toBe(true);
    }
    for (const bad of ['', ' ', '1/0', '1/1000', '1/01', '1/-1', '1/ 4', ' 1/4', '1/4 ', '2/3', '1/a', '1/4a', '1/4.5', '1/', '1', 'יחידה', 'מארז', 'קרטון', 'ק"ג']) {
      expect(unitLabelSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      expect(isUnitLabel(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isUnitLabel(null)).toBe(false);
  });

  it('the custom "1/__" button: digits only, an integer from 1 to 999', () => {
    expect(unitLabelFromDigits('4')).toBe('1/4');
    expect(unitLabelFromDigits('8')).toBe('1/8');
    expect(unitLabelFromDigits('1')).toBe('1/1');
    expect(unitLabelFromDigits('999')).toBe('1/999');
    for (const bad of ['', '0', '00', '1000', '9999', '07', 'a', 'abc', '4a', 'a4', '-1', '+4', '1.5', '1,5', ' 4', '4 ', '٣', '1/4']) {
      expect(unitLabelFromDigits(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('Product.unitLabel (יח מדידה)', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
  let counter: Awaited<ReturnType<typeof createUserAndLogin>>;
  let sessionId: string;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await createUserAndLogin(t, { displayName: 'Admin A' });
    counter = await createUserAndLogin(t, { role: 'COUNTER', displayName: 'Counter C' });
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    sessionId = (await createCountSession(t, admin.user.id)).id;
  });

  const create = (agent: typeof admin.agent, body: Record<string, unknown> = {}) =>
    agent.post('/api/products').send({ clientOpId: opId(), barcode: '7290001000011', name: 'Olive Oil 1L', unitPriceAgorot: 3590, ...body });
  const patch = (agent: typeof admin.agent, id: string, body: Record<string, unknown>) =>
    agent.patch(`/api/products/${id}`).send({ clientOpId: opId(), ...body });

  it('is stored on create exactly as "1/N" (and recorded in PRODUCT_CREATE), and is null when a client leaves it out', async () => {
    for (const [i, unit] of ['1/1', '1/6', '1/24', '1/4', '1/999'].entries()) {
      const res = await create(admin.agent, { barcode: `72900010001${String(i).padStart(2, '0')}`, unitLabel: unit });
      expect(res.status, unit).toBe(201);
      expect(res.body.product.unitLabel).toBe(unit);
      const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'PRODUCT_CREATE', productId: res.body.product.id } });
      expect(JSON.parse(event.newValue ?? '{}')).toMatchObject({ unitLabel: unit });
    }
    const without = await create(admin.agent, { barcode: '7290001000999' });
    expect(without.status).toBe(201);
    expect(without.body.product.unitLabel).toBeNull();
  });

  it('a new write must be 1/N: letters, symbols, 0, 1000 and the old labels are rejected on create', async () => {
    let n = 0;
    for (const unitLabel of ['', '   ', '1/0', '1/1000', '1/a', '1/4a', '1/04', '2/6', 'יחידה', 'מארז', 'קרטון', 'ק"ג', 'x'.repeat(21)]) {
      const res = await create(admin.agent, { barcode: `72900020000${String(n++).padStart(2, '0')}`, unitLabel });
      expect(res.status, JSON.stringify(unitLabel)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(await t.prisma.product.count({ where: { countSessionId: sessionId } })).toBe(0);
  });

  it('a PATCH sets it and writes ONE PRODUCT_EDIT with the unit before and after', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Rice' });
    const res = await patch(admin.agent, product.id, { unitLabel: '1/6', expectedVersion: 0 });
    expect(res.status).toBe(200);
    expect(res.body.product).toMatchObject({ unitLabel: '1/6', version: 1 });

    const again = await patch(admin.agent, product.id, { unitLabel: '1/24', expectedVersion: 1 });
    expect(again.status).toBe(200);

    const events = await t.prisma.auditEvent.findMany({ where: { productId: product.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    expect(events.map((e) => e.action)).toEqual(['PRODUCT_EDIT', 'PRODUCT_EDIT']);
    expect(events.map((e) => [JSON.parse(e.prevValue ?? 'null') as unknown, JSON.parse(e.newValue ?? 'null') as unknown])).toEqual([
      [{ unitLabel: null }, { unitLabel: '1/6' }],
      [{ unitLabel: '1/6' }, { unitLabel: '1/24' }],
    ]);
    expect(events[0]?.userId).toBe(admin.user.id);
  });

  it('a worker (COUNTER) may set it too', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id });
    const res = await patch(counter.agent, product.id, { unitLabel: '1/8', expectedVersion: 0 });
    expect(res.status).toBe(200);
    expect(res.body.product.unitLabel).toBe('1/8');
    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'PRODUCT_EDIT', productId: product.id } });
    expect(event.userId).toBe(counter.user.id);
  });

  it('setting the same unit again is a no-op: no event, no version bump', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id });
    await patch(admin.agent, product.id, { unitLabel: '1/1', expectedVersion: 0 });
    const noop = await patch(admin.agent, product.id, { unitLabel: '1/1', expectedVersion: 1 });
    expect(noop.status).toBe(200);
    expect(noop.body.product.version).toBe(1);
    expect(await t.prisma.auditEvent.count({ where: { action: 'PRODUCT_EDIT', productId: product.id } })).toBe(1);
  });

  it('can change with a name or price in one edit, each with its own event', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Tea', unitPriceAgorot: 500 });
    const res = await patch(admin.agent, product.id, { name: 'Green tea', unitLabel: '1/24', expectedVersion: 0 });
    expect(res.status).toBe(200);
    const events = await t.prisma.auditEvent.findMany({ where: { productId: product.id } });
    expect(events.map((e) => e.action).sort()).toEqual(['PRODUCT_EDIT', 'PRODUCT_NAME_CHANGE']);
    expect(new Set(events.map((e) => e.operationId)).size).toBe(1);
  });

  it('a PATCH rejects anything but 1/N, and still needs expectedVersion', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id });
    for (const unitLabel of ['', '   ', '1/0', '1/1000', '1/x', 'יחידה', 'שק', 'x'.repeat(21)]) {
      const res = await patch(admin.agent, product.id, { unitLabel, expectedVersion: 0 });
      expect(res.status, JSON.stringify(unitLabel)).toBe(400);
    }
    expect((await patch(admin.agent, product.id, { unitLabel: '1/6' })).status).toBe(400);
    expect((await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).unitLabel).toBeNull();
  });

  describe('products that still carry an older label (no data migration)', () => {
    const makeLegacy = async (unitLabel: string, barcode = '7290003000011') => {
      const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, barcode, name: `Legacy ${unitLabel}` });
      await t.prisma.product.update({ where: { id: product.id }, data: { unitLabel } });
      return product;
    };

    it('stay readable exactly as stored (by id, by barcode and in the list)', async () => {
      const a = await makeLegacy('יחידה', '7290003000011');
      await makeLegacy('קרטון', '7290003000028');
      await makeLegacy('ק"ג', '7290003000035');
      expect((await admin.agent.get(`/api/products/${a.id}`)).body.product.unitLabel).toBe('יחידה');
      expect((await admin.agent.get('/api/products/by-barcode/7290003000028')).body.product.unitLabel).toBe('קרטון');
      const list = await admin.agent.get('/api/products?sort=barcode');
      const items = list.body.items as Array<{ unitLabel: string }>;
      expect(items.map((p) => p.unitLabel)).toEqual(['יחידה', 'קרטון', 'ק"ג']);
    });

    it('a count (quantity) on such a product still works, and does not touch the label', async () => {
      const p = await makeLegacy('מארז');
      const res = await admin.agent.post(`/api/products/${p.id}/quantity`).send({ clientOpId: opId(), op: 'ADD', amount: 3 });
      expect(res.status).toBe(200);
      expect(res.body.product).toMatchObject({ quantity: 3, unitLabel: 'מארז' });
    });

    it('a name or price edit keeps the old label as it is', async () => {
      const p = await makeLegacy('קרטון');
      const res = await patch(admin.agent, p.id, { name: 'Renamed', expectedVersion: 0 });
      expect(res.status).toBe(200);
      expect(res.body.product).toMatchObject({ name: 'Renamed', unitLabel: 'קרטון' });
    });

    it('can be replaced by a 1/N, audited from the old label to the new one', async () => {
      const p = await makeLegacy('קרטון');
      const res = await patch(admin.agent, p.id, { unitLabel: '1/24', expectedVersion: 0 });
      expect(res.status).toBe(200);
      expect(res.body.product.unitLabel).toBe('1/24');
      const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'PRODUCT_EDIT', productId: p.id } });
      expect(JSON.parse(event.prevValue ?? 'null')).toEqual({ unitLabel: 'קרטון' });
      expect(JSON.parse(event.newValue ?? 'null')).toEqual({ unitLabel: '1/24' });
    });
  });

  it('is a LABEL only: the quantity and the value math never change with it', async () => {
    const res = await create(admin.agent, { unitLabel: '1/24', unitPriceAgorot: 500 });
    const id = res.body.product.id as string;
    const added = await admin.agent.post(`/api/products/${id}/quantity`).send({ clientOpId: opId(), op: 'ADD', amount: 5 });
    expect(added.body.product).toMatchObject({ quantity: 5, valueAgorot: 2500, unitLabel: '1/24' });
    const set = await admin.agent.post(`/api/products/${id}/quantity`).send({ clientOpId: opId(), op: 'SET', quantity: 7, expectedVersion: added.body.product.version });
    expect(set.body.product).toMatchObject({ quantity: 7, valueAgorot: 3500 });
  });

  it('copying a session into a new one keeps the unit exactly as stored (1/N or an older label)', async () => {
    const source = await createCountSession(t, admin.user.id, { status: 'COMPLETED' });
    await createProduct(t, { countSessionId: source.id, userId: admin.user.id, barcode: '7290001000042', name: 'Salt' });
    await createProduct(t, { countSessionId: source.id, userId: admin.user.id, barcode: '7290001000059', name: 'Pepper' });
    await t.prisma.product.updateMany({ where: { countSessionId: source.id, name: 'Salt' }, data: { unitLabel: 'ק"ג' } });
    await t.prisma.product.updateMany({ where: { countSessionId: source.id, name: 'Pepper' }, data: { unitLabel: '1/6' } });
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED', endedAt: new Date() } });
    const res = await admin.agent.post('/api/count-sessions').send({ clientOpId: opId(), name: 'Copy', copyFromSessionId: source.id });
    expect(res.status).toBe(201);
    const copied = await t.prisma.product.findMany({ where: { countSessionId: res.body.session.id }, orderBy: { name: 'asc' } });
    expect(copied.map((p) => [p.name, p.unitLabel])).toEqual([['Pepper', '1/6'], ['Salt', 'ק"ג']]);
  });
});
