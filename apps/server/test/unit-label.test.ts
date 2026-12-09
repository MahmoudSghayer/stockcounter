/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UNIT_LABEL_PRESETS, defaultUnitLabel, unitLabelSchema } from '@stockcounter/shared';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUserAndLogin, opId } from './helpers/fixtures.js';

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

  it('the quick choices are יחידה / מארז / קרטון, and a default exists per kind of product', () => {
    expect([...UNIT_LABEL_PRESETS]).toEqual(['יחידה', 'מארז', 'קרטון']);
    expect(defaultUnitLabel('UNIT')).toBe('יחידה');
    expect(defaultUnitLabel('PACK')).toBe('מארז');
    expect(unitLabelSchema.safeParse('  ק"ג ').data).toBe('ק"ג');
    expect(unitLabelSchema.safeParse('   ').success).toBe(false);
    expect(unitLabelSchema.safeParse('x'.repeat(21)).success).toBe(false);
  });

  it('is stored on create (and recorded in PRODUCT_CREATE), and is null when a client leaves it out', async () => {
    const withUnit = await create(admin.agent, { unitLabel: 'קרטון' });
    expect(withUnit.status).toBe(201);
    expect(withUnit.body.product.unitLabel).toBe('קרטון');
    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'PRODUCT_CREATE', productId: withUnit.body.product.id } });
    expect(JSON.parse(event.newValue ?? '{}')).toMatchObject({ unitLabel: 'קרטון' });

    const without = await create(admin.agent, { barcode: '7290001000028' });
    expect(without.body.product.unitLabel).toBeNull();
  });

  it('a PATCH sets it and writes ONE PRODUCT_EDIT with the unit before and after', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Rice' });
    const res = await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), unitLabel: 'שק', expectedVersion: 0 });
    expect(res.status).toBe(200);
    expect(res.body.product).toMatchObject({ unitLabel: 'שק', version: 1 });

    const again = await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), unitLabel: 'קרטון', expectedVersion: 1 });
    expect(again.status).toBe(200);

    const events = await t.prisma.auditEvent.findMany({ where: { productId: product.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    expect(events.map((e) => e.action)).toEqual(['PRODUCT_EDIT', 'PRODUCT_EDIT']);
    expect(events.map((e) => [JSON.parse(e.prevValue ?? 'null') as unknown, JSON.parse(e.newValue ?? 'null') as unknown])).toEqual([
      [{ unitLabel: null }, { unitLabel: 'שק' }],
      [{ unitLabel: 'שק' }, { unitLabel: 'קרטון' }],
    ]);
    expect(events[0]?.userId).toBe(admin.user.id);
  });

  it('a worker (COUNTER) may set it too', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id });
    const res = await counter.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), unitLabel: 'מארז', expectedVersion: 0 });
    expect(res.status).toBe(200);
    expect(res.body.product.unitLabel).toBe('מארז');
    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'PRODUCT_EDIT', productId: product.id } });
    expect(event.userId).toBe(counter.user.id);
  });

  it('setting the same unit again is a no-op: no event, no version bump', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id });
    await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), unitLabel: 'יחידה', expectedVersion: 0 });
    const noop = await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), unitLabel: 'יחידה', expectedVersion: 1 });
    expect(noop.status).toBe(200);
    expect(noop.body.product.version).toBe(1);
    expect(await t.prisma.auditEvent.count({ where: { action: 'PRODUCT_EDIT', productId: product.id } })).toBe(1);
  });

  it('can change with a name or price in one edit, each with its own event', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id, name: 'Tea', unitPriceAgorot: 500 });
    const res = await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), name: 'Green tea', unitLabel: 'קרטון', expectedVersion: 0 });
    expect(res.status).toBe(200);
    const events = await t.prisma.auditEvent.findMany({ where: { productId: product.id } });
    expect(events.map((e) => e.action).sort()).toEqual(['PRODUCT_EDIT', 'PRODUCT_NAME_CHANGE']);
    expect(new Set(events.map((e) => e.operationId)).size).toBe(1);
  });

  it('rejects an empty or over-long unit, and still needs expectedVersion', async () => {
    const product = await createProduct(t, { countSessionId: sessionId, userId: admin.user.id });
    for (const unitLabel of ['', '   ', 'x'.repeat(21)]) {
      const res = await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), unitLabel, expectedVersion: 0 });
      expect(res.status).toBe(400);
    }
    expect((await admin.agent.patch(`/api/products/${product.id}`).send({ clientOpId: opId(), unitLabel: 'שק' })).status).toBe(400);
    expect((await create(admin.agent, { barcode: '7290001000035', unitLabel: '' })).status).toBe(400);
  });

  it('copying a session into a new one keeps the unit', async () => {
    const source = await createCountSession(t, admin.user.id, { status: 'COMPLETED' });
    await createProduct(t, { countSessionId: source.id, userId: admin.user.id, barcode: '7290001000042', name: 'Salt' });
    await t.prisma.product.updateMany({ where: { countSessionId: source.id }, data: { unitLabel: 'ק"ג' } });
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED', endedAt: new Date() } });
    const res = await admin.agent.post('/api/count-sessions').send({ clientOpId: opId(), name: 'Copy', copyFromSessionId: source.id });
    expect(res.status).toBe(201);
    const copied = await t.prisma.product.findMany({ where: { countSessionId: res.body.session.id } });
    expect(copied.map((p) => p.unitLabel)).toEqual(['ק"ג']);
  });
});
