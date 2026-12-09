/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUserAndLogin, opId } from './helpers/fixtures.js';

describe('CountSessions API', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await createUserAndLogin(t, { username: 'owner', displayName: 'Owner' });
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED', endedAt: new Date() } });
    t.clearEvents();
  });

  const create = (body: Record<string, unknown>) => admin.agent.post('/api/count-sessions').send({ clientOpId: opId(), ...body });

  it('creates an ACTIVE session, audits SESSION_CREATE and broadcasts session:status', async () => {
    const res = await create({ name: 'Warehouse A' });
    expect(res.status).toBe(201);
    expect(res.body.session).toMatchObject({
      name: 'Warehouse A',
      status: 'ACTIVE',
      createdById: admin.user.id,
      createdByName: 'Owner',
      endedAt: null,
      copiedFromId: null,
      totals: { productCount: 0, unitCount: 0, valueAgorot: 0 },
    });
    const events = await t.prisma.auditEvent.findMany({ where: { action: 'SESSION_CREATE', countSessionId: res.body.session.id } });
    expect(events).toHaveLength(1);
    expect(events[0]!.userId).toBe(admin.user.id);
    expect(t.events).toContainEqual(expect.objectContaining({ type: 'session:status', payload: { session: expect.objectContaining({ id: res.body.session.id, status: 'ACTIVE' }) } }));
  });

  it('refuses a second ACTIVE session (409) and rolls everything back', async () => {
    const first = await create({ name: 'First' });
    const before = await t.prisma.countSession.count();
    const second = await create({ name: 'Second' });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('ACTIVE_SESSION_EXISTS');
    expect(second.body.error.details.activeSessionId).toBe(first.body.session.id);
    expect(await t.prisma.countSession.count()).toBe(before);
  });

  it('is idempotent: the same clientOpId returns the first session once', async () => {
    const clientOpId = opId();
    const a = await admin.agent.post('/api/count-sessions').send({ clientOpId, name: 'Once' });
    const b = await admin.agent.post('/api/count-sessions').send({ clientOpId, name: 'Once' });
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body.replayed).toBe(true);
    expect(b.body.session.id).toBe(a.body.session.id);
    expect(await t.prisma.countSession.count({ where: { name: 'Once' } })).toBe(1);
  });

  it('computes totals from the products (35.90 x 15 = 538.50)', async () => {
    const session = await createCountSession(t, admin.user.id, { name: 'Totals' });
    await createProduct(t, { countSessionId: session.id, userId: admin.user.id, quantity: 15, unitPriceAgorot: 3590 });
    await createProduct(t, { countSessionId: session.id, userId: admin.user.id, quantity: 4, unitPriceAgorot: 250 });
    const res = await admin.agent.get(`/api/count-sessions/${session.id}`);
    expect(res.status).toBe(200);
    expect(res.body.session.totals).toEqual({ productCount: 2, unitCount: 19, valueAgorot: 53850 + 1000 });

    const active = await admin.agent.get('/api/count-sessions/active');
    expect(active.body.session.id).toBe(session.id);
    const list = await admin.agent.get('/api/count-sessions?status=ACTIVE');
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0].totals.productCount).toBe(2);
    expect((await admin.agent.get('/api/count-sessions/unknown-id')).status).toBe(404);
  });

  it('reports no active session as null', async () => {
    const res = await admin.agent.get('/api/count-sessions/active');
    expect(res.status).toBe(200);
    expect(res.body.session).toBeNull();
  });

  it('completes, blocks reopening while another session is ACTIVE, then reopens and archives', async () => {
    const first = (await create({ name: 'Cycle 1' })).body.session;
    const done = await admin.agent.post(`/api/count-sessions/${first.id}/complete`).send({ clientOpId: opId(), reason: 'all counted' });
    expect(done.status).toBe(200);
    expect(done.body.session).toMatchObject({ status: 'COMPLETED' });
    expect(done.body.session.endedAt).not.toBeNull();

    const again = await admin.agent.post(`/api/count-sessions/${first.id}/complete`).send({ clientOpId: opId() });
    expect(again.status).toBe(409);

    const second = (await create({ name: 'Cycle 2' })).body.session;
    const blocked = await admin.agent.post(`/api/count-sessions/${first.id}/reopen`).send({ clientOpId: opId() });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('ACTIVE_SESSION_EXISTS');

    await admin.agent.post(`/api/count-sessions/${second.id}/complete`).send({ clientOpId: opId() });
    const reopened = await admin.agent.post(`/api/count-sessions/${first.id}/reopen`).send({ clientOpId: opId() });
    expect(reopened.status).toBe(200);
    expect(reopened.body.session).toMatchObject({ status: 'ACTIVE', endedAt: null });

    expect((await admin.agent.post(`/api/count-sessions/${first.id}/archive`).send({ clientOpId: opId() })).status).toBe(409);
    await admin.agent.post(`/api/count-sessions/${first.id}/complete`).send({ clientOpId: opId() });
    const archived = await admin.agent.post(`/api/count-sessions/${first.id}/archive`).send({ clientOpId: opId() });
    expect(archived.body.session.status).toBe('ARCHIVED');

    const actions = (
      await t.prisma.auditEvent.findMany({ where: { countSessionId: first.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
    ).map((e) => e.action);
    expect(actions).toEqual(['SESSION_CREATE', 'SESSION_COMPLETE', 'SESSION_REOPEN', 'SESSION_COMPLETE', 'SESSION_ARCHIVE']);
    const complete = await t.prisma.auditEvent.findFirstOrThrow({ where: { countSessionId: first.id, action: 'SESSION_COMPLETE' }, orderBy: { createdAt: 'asc' } });
    expect(complete.reason).toBe('all counted');
    expect(JSON.parse(complete.prevValue ?? '{}').status).toBe('ACTIVE');
  });

  it('only allows writes into the ACTIVE session', async () => {
    const closed = await createCountSession(t, admin.user.id, { status: 'COMPLETED' });
    const product = await createProduct(t, { countSessionId: closed.id, userId: admin.user.id, quantity: 3 });
    const active = await createCountSession(t, admin.user.id);

    const createInClosed = await admin.agent
      .post('/api/products')
      .send({ clientOpId: opId(), countSessionId: closed.id, barcode: '7291111111111', name: 'Nope', unitPriceAgorot: 100 });
    expect(createInClosed.status).toBe(409);
    expect(createInClosed.body.error.code).toBe('SESSION_NOT_ACTIVE');

    const addInClosed = await admin.agent
      .post(`/api/products/${product.id}/quantity`)
      .send({ clientOpId: opId(), op: 'ADD', amount: 1 });
    expect(addInClosed.status).toBe(409);
    expect(addInClosed.body.error.code).toBe('SESSION_NOT_ACTIVE');
    expect((await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).quantity).toBe(3);

    // with no countSessionId the ACTIVE session is used
    const ok = await admin.agent
      .post('/api/products')
      .send({ clientOpId: opId(), barcode: '7291111111112', name: 'Fine', unitPriceAgorot: 100 });
    expect(ok.status).toBe(201);
    expect(ok.body.product.countSessionId).toBe(active.id);
  });

  describe('clone (copyFromSessionId)', () => {
    it('copies products and barcodes with quantity 0 in one SESSION_CREATE event and no PRODUCT_CREATE events', async () => {
      const source = await createCountSession(t, admin.user.id, { name: 'Source' });
      const olive = await createProduct(t, { countSessionId: source.id, userId: admin.user.id, barcode: '7292000000001', name: 'Olive Oil', unitPriceAgorot: 3590, quantity: 15 });
      const beer = await createProduct(t, {
        countSessionId: source.id,
        userId: admin.user.id,
        barcode: '7292000000002',
        name: 'Beer',
        unitPriceAgorot: 490,
        quantity: 24,
        packLinks: [{ barcode: '7292000000003', unitsPerScan: 6, label: '6-pack' }],
      });
      await createProduct(t, { countSessionId: source.id, userId: admin.user.id, barcode: '7292000000004', name: 'Cola 6-pack', unitPriceAgorot: 2700, kind: 'PACK', packSize: 6, quantity: 2 });
      await t.prisma.countSession.update({ where: { id: source.id }, data: { status: 'COMPLETED', endedAt: new Date() } });
      const auditBefore = await t.prisma.auditEvent.count();
      t.clearEvents();

      const res = await create({ name: 'Copy of Source', copyFromSessionId: source.id });
      expect(res.status).toBe(201);
      const copy = res.body.session;
      expect(copy).toMatchObject({ copiedFromId: source.id, status: 'ACTIVE' });
      expect(copy.totals).toEqual({ productCount: 3, unitCount: 0, valueAgorot: 0 });

      const products = await t.prisma.product.findMany({ where: { countSessionId: copy.id }, include: { barcodes: true }, orderBy: { primaryBarcode: 'asc' } });
      expect(products.map((p) => [p.name, p.quantity, p.version, p.source, p.unitPriceAgorot])).toEqual([
        ['Olive Oil', 0, 0, 'COPY', 3590],
        ['Beer', 0, 0, 'COPY', 490],
        ['Cola 6-pack', 0, 0, 'COPY', 2700],
      ]);
      expect(products[2]).toMatchObject({ kind: 'PACK', packSize: 6 });
      const clonedBeer = products[1]!;
      expect(clonedBeer.id).not.toBe(beer.id);
      expect(clonedBeer.barcodes.map((b) => [b.barcode, b.unitsPerScan, b.label]).sort()).toEqual([
        ['7292000000002', 1, null],
        ['7292000000003', 6, '6-pack'],
      ]);

      // exactly ONE audit event for the whole clone, and it carries the meta
      expect(await t.prisma.auditEvent.count()).toBe(auditBefore + 1);
      const events = await t.prisma.auditEvent.findMany({ where: { countSessionId: copy.id } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ action: 'SESSION_CREATE', method: 'COPY' });
      expect(JSON.parse(events[0]!.meta ?? '{}')).toEqual({ copiedFromId: source.id, productCount: 3, barcodeCount: 4 });
      expect(await t.prisma.auditEvent.count({ where: { action: 'PRODUCT_CREATE', countSessionId: copy.id } })).toBe(0);
      expect(t.events.filter((e) => e.type === 'product:created')).toHaveLength(0);

      // the source is untouched and the same barcode lives in both sessions
      expect((await t.prisma.product.findUniqueOrThrow({ where: { id: olive.id } })).quantity).toBe(15);
      expect(await t.prisma.productBarcode.count({ where: { barcode: '7292000000001' } })).toBe(2);
    });

    it('rolls back completely when the source session does not exist', async () => {
      const before = await t.prisma.countSession.count();
      const res = await create({ name: 'Broken copy', copyFromSessionId: 'missing-session' });
      expect(res.status).toBe(404);
      expect(await t.prisma.countSession.count()).toBe(before);
    });
  });
});
