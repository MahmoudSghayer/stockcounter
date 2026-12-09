/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addEvent } from './helpers/audit-fixtures.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUser, createUserAndLogin, opId, postQuantity } from './helpers/fixtures.js';

/**
 * Admin vs Worker (role COUNTER). The permission matrix is in docs/HANDOFF-C.md; this file is its executable form.
 */

describe('permission matrix: a Worker (COUNTER) against the admin-only routes', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
  let worker: Awaited<ReturnType<typeof createUserAndLogin>>;
  let sessionId: string;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await createUserAndLogin(t, { username: 'boss', displayName: 'The Boss' });
    worker = await createUserAndLogin(t, { username: 'worker1', displayName: 'Worker One', role: 'COUNTER' });
    sessionId = (await createCountSession(t, admin.user.id, { name: 'Matrix count' })).id;
  });
  afterAll(async () => {
    await t.close();
  });

  it('answers 403 FORBIDDEN on every admin-only route (and changes nothing)', async () => {
    const id = admin.user.id;
    const auditRow = await t.prisma.auditEvent.findFirstOrThrow({ where: { userId: id } });
    const sessionsBefore = await t.prisma.countSession.count();
    const eventsBefore = await t.prisma.auditEvent.count({ where: { action: { not: 'LOGIN' } } });
    const body = { clientOpId: opId() };

    const routes: Array<[method: 'get' | 'post' | 'patch', path: string, payload?: Record<string, unknown>]> = [
      // users
      ['get', '/api/users'],
      ['post', '/api/users', { username: 'sneaky', displayName: 'Sneaky', password: 'Sneaky-Passw0rd!', role: 'ADMIN' }],
      ['get', `/api/users/${id}`],
      ['patch', `/api/users/${id}`, { role: 'COUNTER' }],
      ['post', `/api/users/${id}/reset-password`, { newPassword: 'Another-Passw0rd!' }],
      ['post', `/api/users/${id}/deactivate`],
      ['post', `/api/users/${id}/activate`],
      ['get', `/api/users/${id}/login-history`],
      ['get', `/api/users/${id}/sessions`],
      // analytics
      ['get', '/api/analytics/kpis'],
      ['get', '/api/analytics/users'],
      ['get', '/api/analytics/charts'],
      ['get', `/api/analytics/users/${id}`],
      ['get', `/api/analytics/users/${id}/timeline`],
      ['get', '/api/analytics/exports/audit-log'],
      // the full activity log
      ['get', '/api/audit'],
      ['get', `/api/audit/${auditRow.id}`],
      // settings, backups, Excel
      ['get', '/api/settings/ping'],
      ['get', '/api/backup/ping'],
      ['get', '/api/excel/ping'],
      ['post', '/api/excel/import'],
      ['get', '/api/excel/export'],
      // reference data: sources, status and sync
      ['get', '/api/reference/sources'],
      ['get', '/api/reference/status'],
      ['post', '/api/reference/sync'],
      // inventory sessions: create, complete, reopen, archive
      ['post', '/api/count-sessions', { ...body, name: 'Worker session' }],
      ['post', `/api/count-sessions/${sessionId}/complete`, body],
      ['post', `/api/count-sessions/${sessionId}/reopen`, body],
      ['post', `/api/count-sessions/${sessionId}/archive`, body],
    ];
    for (const [method, path, payload] of routes) {
      const request = worker.agent[method](path);
      const res = await (method === 'get' ? request : request.send(payload ?? {}));
      expect(res.status, `${method.toUpperCase()} ${path}`).toBe(403);
      expect(res.body.error.code, path).toBe('FORBIDDEN');
    }

    // nothing happened: the same session count, the session is still ACTIVE, no new users, no new business events
    expect(await t.prisma.countSession.count()).toBe(sessionsBefore);
    expect((await t.prisma.countSession.findUniqueOrThrow({ where: { id: sessionId } })).status).toBe('ACTIVE');
    expect(await t.prisma.user.findFirst({ where: { username: 'sneaky' } })).toBeNull();
    expect((await t.prisma.user.findUniqueOrThrow({ where: { id } })).role).toBe('ADMIN');
    expect(await t.prisma.auditEvent.count({ where: { action: { not: 'LOGIN' } } })).toBe(eventsBefore);
  });

  it('lets an admin through the same routes (so the 403s above are about the role)', async () => {
    for (const path of ['/api/users', '/api/analytics/kpis', '/api/audit', '/api/settings/ping', '/api/backup/ping', '/api/excel/ping', '/api/reference/status']) {
      const res = await admin.agent.get(path);
      expect(res.status, path).toBe(200);
    }
  });

  it('a Worker CAN log in, view products, the active session and the sessions list (read-only)', async () => {
    const me = await worker.agent.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ username: 'worker1', role: 'COUNTER' });
    const list = await worker.agent.get('/api/count-sessions');
    expect(list.status).toBe(200);
    expect(list.body.items.map((s: { name: string }) => s.name)).toContain('Matrix count');
    expect((await worker.agent.get('/api/count-sessions/active')).body.session.id).toBe(sessionId);
    expect((await worker.agent.get(`/api/count-sessions/${sessionId}`)).status).toBe(200);
    expect((await worker.agent.get('/api/products')).status).toBe(200);
    expect((await worker.agent.get('/api/scan/ping')).status).toBe(200);
    expect((await worker.agent.get('/api/reference/lookup/4006381333931')).status).toBe(200); // lookups are for everyone
    expect((await worker.agent.get('/api/reference/search?q=milk')).status).toBe(200);
  });

  it('a Worker CAN create products with a price and a pack link, edit names and prices, and do every quantity operation', async () => {
    // create (price included)
    const created = await worker.agent
      .post('/api/products')
      .send({ clientOpId: opId(), barcode: '7290001000011', name: 'Olive Oil 1L', unitPriceAgorot: 3590 });
    expect(created.status).toBe(201);
    expect(created.body.product).toMatchObject({ name: 'Olive Oil 1L', unitPriceAgorot: 3590, createdById: worker.user.id });
    const productId = created.body.product.id as string;

    // a pack link (a 6-pack barcode that adds 6 units per scan)
    const linked = await worker.agent
      .post(`/api/products/${productId}/barcodes`)
      .send({ clientOpId: opId(), barcode: '7290001000028', unitsPerScan: 6, label: '6-pack' });
    expect(linked.status).toBe(201);

    // quantity: ADD, a pack ADD, REMOVE, SET and CORRECT
    expect((await postQuantity(worker.agent, productId, { op: 'ADD', amount: 10 })).status).toBe(200);
    const pack = await postQuantity(worker.agent, productId, { op: 'ADD', packs: 2, barcodeUsed: '7290001000028' });
    expect(pack.status).toBe(200);
    expect(pack.body.qtyDelta).toBe(12);
    expect((await postQuantity(worker.agent, productId, { op: 'REMOVE', amount: 2 })).status).toBe(200);
    let current = (await worker.agent.get(`/api/products/${productId}`)).body.product;
    expect(current.quantity).toBe(20);
    const set = await postQuantity(worker.agent, productId, { op: 'SET', quantity: 25, expectedVersion: current.version });
    expect(set.status).toBe(200);
    current = set.body.product;
    const correct = await postQuantity(worker.agent, productId, { op: 'CORRECT', quantity: 24, expectedVersion: current.version, reason: 'recount' });
    expect(correct.status).toBe(200);
    current = correct.body.product;
    expect(current.quantity).toBe(24);

    // edit the name and the price
    const edited = await worker.agent
      .patch(`/api/products/${productId}`)
      .send({ clientOpId: opId(), expectedVersion: current.version, name: 'Olive Oil 1L (extra virgin)', unitPriceAgorot: 3790 });
    expect(edited.status).toBe(200);
    expect(edited.body.product).toMatchObject({ name: 'Olive Oil 1L (extra virgin)', unitPriceAgorot: 3790, updatedById: worker.user.id });

    // every one of those is attributed to the Worker in the audit log
    const actions = (await t.prisma.auditEvent.findMany({ where: { userId: worker.user.id, productId } })).map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining(['PRODUCT_CREATE', 'PACK_LINK_ADD', 'QTY_ADD', 'QTY_REMOVE', 'QTY_SET', 'QTY_CORRECTION', 'PRODUCT_NAME_CHANGE', 'PRICE_CHANGE']),
    );
  });

  it('answers 401 without a login on every route a Worker is allowed to use', async () => {
    for (const path of ['/api/audit/mine', '/api/count-sessions', '/api/products']) {
      expect((await t.agent().get(path)).status, path).toBe(401);
    }
  });
});

describe('GET /api/audit/mine (any logged-in user: their OWN recent actions)', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
  let worker: Awaited<ReturnType<typeof createUserAndLogin>>;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await createUserAndLogin(t, { username: 'boss', displayName: 'The Boss' });
    worker = await createUserAndLogin(t, { username: 'worker1', displayName: 'Worker One', role: 'COUNTER' });
    const other = (await createUser(t, { username: 'worker2', displayName: 'Worker Two', role: 'COUNTER' })).user;
    const session = await createCountSession(t, admin.user.id);
    const product = await createProduct(t, { countSessionId: session.id, userId: admin.user.id, name: 'Olive Oil 1L', barcode: '7290001000011', quantity: 5 });
    const common = { countSessionId: session.id, productId: product.id, barcode: '7290001000011' };
    // hand-built rows at known times; the worker's carry meta that must never leave the server
    for (let i = 1; i <= 4; i += 1) {
      await addEvent(t, { user: worker.user, action: 'QTY_ADD', at: `2026-03-10T08:0${i}:00Z`, ...common, qtyBefore: i, qtyDelta: 1, qtyAfter: i + 1, meta: { op: 'ADD', secret: 'x' } });
    }
    await addEvent(t, { user: other, action: 'QTY_ADD', at: '2026-03-10T09:00:00Z', ...common, qtyDelta: 99 });
    await addEvent(t, { user: admin.user, action: 'QTY_REMOVE', at: '2026-03-10T09:05:00Z', ...common, qtyDelta: -1 });
  });
  afterAll(async () => {
    await t.close();
  });

  it("returns only the caller's events, newest first, with the product name", async () => {
    const res = await worker.agent.get('/api/audit/mine');
    expect(res.status).toBe(200);
    const items = res.body.items as Array<{ userId: string; action: string; createdAt: string; productName: string | null; qtyDelta: number | null }>;
    expect(items.length).toBeGreaterThanOrEqual(5); // 4 hand-built + the worker's own LOGIN
    expect(items.every((e) => e.userId === worker.user.id)).toBe(true);
    const times = items.map((e) => e.createdAt);
    expect(times).toEqual([...times].sort().reverse()); // newest first
    expect(items.find((e) => e.action === 'QTY_ADD')).toMatchObject({ productName: 'Olive Oil 1L', qtyDelta: 1 });
    // nobody else's rows
    expect(items.some((e) => e.qtyDelta === 99 || e.qtyDelta === -1)).toBe(false);
    expect(Object.keys(res.body)).toEqual(['items']);
  });

  it('is the sanitized activity DTO: no ip, deviceId, authSessionId or meta', async () => {
    // the stored LOGIN row of this worker has an ip and a login session id
    const stored = await t.prisma.auditEvent.findFirstOrThrow({ where: { userId: worker.user.id, action: 'LOGIN' } });
    expect(stored.ip).toBeTruthy();
    expect(stored.authSessionId).toBeTruthy();

    const res = await worker.agent.get('/api/audit/mine');
    for (const item of res.body.items as Array<Record<string, unknown>>) {
      for (const key of ['ip', 'deviceId', 'authSessionId', 'meta', 'userAgent']) expect(item, key).not.toHaveProperty(key);
    }
    expect((res.body.items as Array<{ action: string }>).some((e) => e.action === 'LOGIN')).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain(stored.authSessionId as string);
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('honours limit (default 50, 1..200) and ignores any attempt to name another user', async () => {
    expect((await worker.agent.get('/api/audit/mine?limit=2')).body.items).toHaveLength(2);
    const newest = (await worker.agent.get('/api/audit/mine?limit=1')).body.items[0];
    expect(newest.userId).toBe(worker.user.id);
    for (const bad of ['limit=0', 'limit=201', 'limit=abc']) {
      const res = await worker.agent.get(`/api/audit/mine?${bad}`);
      expect(res.status, bad).toBe(400);
    }
    const sneaky = await worker.agent.get(`/api/audit/mine?userId=${admin.user.id}&limit=200`);
    expect(sneaky.status).toBe(200);
    expect((sneaky.body.items as Array<{ userId: string }>).every((e) => e.userId === worker.user.id)).toBe(true);
  });

  it("shows an admin their own events too (never the workers')", async () => {
    const res = await admin.agent.get('/api/audit/mine');
    expect(res.status).toBe(200);
    expect((res.body.items as Array<{ userId: string }>).every((e) => e.userId === admin.user.id)).toBe(true);
    expect((res.body.items as Array<{ action: string }>).some((e) => e.action === 'QTY_REMOVE')).toBe(true);
  });

  it('is read-only and does not open the rest of the audit log to a worker', async () => {
    expect((await worker.agent.post('/api/audit/mine').send({})).status).toBe(403);
    expect((await worker.agent.get('/api/audit')).status).toBe(403);
    expect((await worker.agent.get('/api/audit/mine/anything')).status).toBe(403);
    expect((await t.agent().get('/api/audit/mine')).status).toBe(401);
  });
});

describe('roles in the users API', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await createUserAndLogin(t, { username: 'boss', displayName: 'The Boss' });
  });
  afterAll(async () => {
    await t.close();
  });

  it('creates Workers by default and Admins only on purpose; rejects an unknown role', async () => {
    const worker = await admin.agent.post('/api/users').send({ username: 'dana', displayName: 'Dana Levi', password: 'Dana-Passw0rd!' });
    expect(worker.status).toBe(201);
    expect(worker.body.user.role).toBe('COUNTER');
    const boss = await admin.agent.post('/api/users').send({ username: 'noa', displayName: 'Noa Bar', password: 'Noa-Passw0rd!', role: 'ADMIN' });
    expect(boss.body.user.role).toBe('ADMIN');
    expect((await admin.agent.post('/api/users').send({ username: 'bad', displayName: 'Bad', password: 'Bad-Passw0rd!!', role: 'OWNER' })).status).toBe(400);
    const created = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'USER_CREATE', meta: { contains: worker.body.user.id } } });
    expect(JSON.parse(created.newValue ?? '{}')).toMatchObject({ role: 'COUNTER' });
  });

  it('changes a role, records USER_UPDATE with the old and new role, and takes effect on the very next request', async () => {
    const { user, agent } = await createUserAndLogin(t, { username: 'promoted', displayName: 'Promoted', role: 'COUNTER' });
    expect((await agent.get('/api/users')).status).toBe(403);

    const promote = await admin.agent.patch(`/api/users/${user.id}`).send({ role: 'ADMIN' });
    expect(promote.status).toBe(200);
    expect(promote.body.user.role).toBe('ADMIN');
    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'USER_UPDATE', meta: { contains: user.id }, newValue: { contains: 'role' } } });
    expect(event.userId).toBe(admin.user.id);
    expect(JSON.parse(event.prevValue ?? '{}')).toEqual({ role: 'COUNTER' });
    expect(JSON.parse(event.newValue ?? '{}')).toEqual({ role: 'ADMIN' });
    // no new login needed: the same session is an admin now...
    expect((await agent.get('/api/users')).status).toBe(200);

    // ...and a Worker again straight after the demotion
    const demote = await admin.agent.patch(`/api/users/${user.id}`).send({ role: 'COUNTER' });
    expect(demote.body.user.role).toBe('COUNTER');
    expect((await agent.get('/api/users')).status).toBe(403);
  });

  it('a change that changes nothing writes no event, and a name change next to a role change is ONE event', async () => {
    const { user } = await createUser(t, { username: 'steady', displayName: 'Steady', role: 'COUNTER' });
    const before = await t.prisma.auditEvent.count({ where: { action: 'USER_UPDATE' } });
    expect((await admin.agent.patch(`/api/users/${user.id}`).send({ role: 'COUNTER' })).status).toBe(200);
    expect(await t.prisma.auditEvent.count({ where: { action: 'USER_UPDATE' } })).toBe(before);

    const both = await admin.agent.patch(`/api/users/${user.id}`).send({ role: 'ADMIN', displayName: 'Steady Eddie' });
    expect(both.status).toBe(200);
    expect(await t.prisma.auditEvent.count({ where: { action: 'USER_UPDATE' } })).toBe(before + 1);
    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'USER_UPDATE' }, orderBy: { createdAt: 'desc' } });
    expect(JSON.parse(event.prevValue ?? '{}')).toEqual({ role: 'COUNTER', displayName: 'Steady' });
    expect(JSON.parse(event.newValue ?? '{}')).toEqual({ role: 'ADMIN', displayName: 'Steady Eddie' });
  });
});

describe('the last active administrator is protected', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('the only admin can neither demote nor deactivate themselves', async () => {
    const solo = await createUserAndLogin(t, { username: 'solo', displayName: 'Solo Admin' });
    const demote = await solo.agent.patch(`/api/users/${solo.user.id}`).send({ role: 'COUNTER' });
    expect(demote.status).toBe(422);
    expect(demote.body.error.details).toEqual({ reason: 'LAST_ADMIN' });
    const deactivate = await solo.agent.post(`/api/users/${solo.user.id}/deactivate`);
    expect(deactivate.status).toBe(422);
    const after = await t.prisma.user.findUniqueOrThrow({ where: { id: solo.user.id } });
    expect([after.role, after.isActive]).toEqual(['ADMIN', true]);
    expect(await t.prisma.auditEvent.count({ where: { action: { in: ['USER_UPDATE', 'USER_DEACTIVATE'] }, userId: solo.user.id } })).toBe(0);
    expect((await solo.agent.get('/api/users')).status).toBe(200); // still an admin, still logged in
  });

  it('a deactivated admin does not count: the one ACTIVE admin still cannot demote themselves', async () => {
    const a = await createUserAndLogin(t, { username: 'active-admin', displayName: 'Active Admin' });
    await createUser(t, { username: 'sleeping-admin', displayName: 'Sleeping Admin', role: 'ADMIN', isActive: false });
    // retire the admin of the previous test so exactly one admin is active
    await t.prisma.user.updateMany({ where: { username: 'solo' }, data: { isActive: false } });
    const res = await a.agent.patch(`/api/users/${a.user.id}`).send({ role: 'COUNTER' });
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual({ reason: 'LAST_ADMIN' });
  });

  it('with a second active admin, demoting works (even yourself), and then the remaining admin is protected', async () => {
    const first = await createUserAndLogin(t, { username: 'first-admin', displayName: 'First Admin' });
    const second = await createUserAndLogin(t, { username: 'second-admin', displayName: 'Second Admin' });
    // retire every other admin of this test file so exactly these two are active
    await t.prisma.user.updateMany({ where: { role: 'ADMIN', id: { notIn: [first.user.id, second.user.id] } }, data: { isActive: false } });

    // the first demotes THEMSELVES: allowed because the second is still an active admin
    const selfDemote = await first.agent.patch(`/api/users/${first.user.id}`).send({ role: 'COUNTER' });
    expect(selfDemote.status).toBe(200);
    expect(selfDemote.body.user.role).toBe('COUNTER');
    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'USER_UPDATE', userId: first.user.id } });
    expect(JSON.parse(event.prevValue ?? '{}')).toEqual({ role: 'ADMIN' });
    expect(JSON.parse(event.newValue ?? '{}')).toEqual({ role: 'COUNTER' });
    expect((await first.agent.get('/api/users')).status).toBe(403); // now a Worker

    // the second is the LAST admin now: neither demotion nor deactivation is possible
    expect((await second.agent.patch(`/api/users/${second.user.id}`).send({ role: 'COUNTER' })).status).toBe(422);
    expect((await second.agent.post(`/api/users/${second.user.id}/deactivate`)).status).toBe(422);
    expect((await second.agent.get('/api/users')).status).toBe(200);

    // promoting the first one again makes the second demotable again
    expect((await second.agent.patch(`/api/users/${first.user.id}`).send({ role: 'ADMIN' })).status).toBe(200);
    expect((await second.agent.patch(`/api/users/${second.user.id}`).send({ role: 'COUNTER' })).status).toBe(200);
  });
});
