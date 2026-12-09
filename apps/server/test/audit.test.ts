/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { driverMessage } from '../src/db/prisma-errors.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createUserAndLogin, opId, postQuantity, setupInventory } from './helpers/fixtures.js';

describe('audit log immutability', () => {
  let t: TestApp;
  let eventId: string;

  beforeAll(async () => {
    t = await createTestApp();
    const { agent, product } = await setupInventory(t, { quantity: 1 });
    const res = await postQuantity(agent, product.id, { op: 'ADD', amount: 2 });
    eventId = res.body.event.id as string;
  });
  afterAll(async () => {
    await t.close();
  });

  const snapshot = () => t.prisma.auditEvent.findUniqueOrThrow({ where: { id: eventId } });

  it('rejects UPDATE through Prisma (model API and raw SQL) with the trigger message', async () => {
    const before = await snapshot();
    await expect(t.prisma.auditEvent.update({ where: { id: eventId }, data: { qtyAfter: 999 } })).rejects.toSatisfy(
      (e) => /append-only/.test(driverMessage(e)),
    );
    await expect(t.prisma.auditEvent.updateMany({ data: { reason: 'tampered' } })).rejects.toSatisfy((e) =>
      /append-only/.test(driverMessage(e)),
    );
    await expect(t.prisma.$executeRaw`UPDATE "AuditEvent" SET "username" = 'mallory' WHERE "id" = ${eventId}`).rejects.toThrow(
      /append-only/,
    );
    expect(await snapshot()).toEqual(before);
  });

  it('rejects DELETE through Prisma (model API and raw SQL) with the trigger message', async () => {
    const count = await t.prisma.auditEvent.count();
    await expect(t.prisma.auditEvent.delete({ where: { id: eventId } })).rejects.toSatisfy((e) =>
      /append-only/.test(driverMessage(e)),
    );
    await expect(t.prisma.auditEvent.deleteMany({})).rejects.toSatisfy((e) => /append-only/.test(driverMessage(e)));
    await expect(t.prisma.$executeRaw`DELETE FROM "AuditEvent"`).rejects.toThrow(/append-only/);
    expect(await t.prisma.auditEvent.count()).toBe(count);
  });

  it('rejects UPDATE and DELETE on a plain second connection too (it is the database, not the app)', () => {
    const db = new Database(t.dbFile);
    try {
      expect(() => db.prepare('UPDATE "AuditEvent" SET "action" = ?').run('LOGIN')).toThrow(/append-only: UPDATE/);
      expect(() => db.prepare('DELETE FROM "AuditEvent"').run()).toThrow(/append-only: DELETE/);
      expect(() => db.prepare('DELETE FROM "AuditEvent" WHERE "id" = ?').run(eventId)).toThrow(/append-only/);
    } finally {
      db.close();
    }
  });

  it('rolls a whole transaction back when it tries to touch the audit log', async () => {
    const { user } = await createUserAndLogin(t);
    const marker = `rollback-${Date.now()}`;
    await expect(
      t.prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: user.id }, data: { displayName: marker } });
        await tx.auditEvent.deleteMany({});
      }),
    ).rejects.toBeTruthy();
    expect((await t.prisma.user.findUniqueOrThrow({ where: { id: user.id } })).displayName).not.toBe(marker);
  });

  it('has no update or delete routes (and no way to create events over HTTP)', async () => {
    const { agent } = await createUserAndLogin(t);
    for (const method of ['put', 'patch', 'delete', 'post'] as const) {
      const res = await agent[method](`/api/audit/${eventId}`).send({ action: 'LOGIN' });
      expect(res.status, `${method} /api/audit/:id`).toBe(404);
    }
    expect((await agent.post('/api/audit').send({ action: 'LOGIN' })).status).toBe(404);
    expect((await agent.delete('/api/audit')).status).toBe(404);
    expect((await agent.put('/api/audit').send({})).status).toBe(404);
    const still = await snapshot();
    expect(still.id).toBe(eventId);
  });
});

describe('audit read endpoints', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
  let other: Awaited<ReturnType<typeof createUserAndLogin>>;
  let sessionId: string;
  let productId: string;

  beforeAll(async () => {
    t = await createTestApp();
    const inv = await setupInventory(t, { quantity: 0, name: 'Olive Oil', barcode: '7290700000011' });
    admin = { user: inv.user, password: inv.password, agent: inv.agent };
    other = await createUserAndLogin(t, { username: 'second-user', displayName: 'Second User' });
    sessionId = inv.session.id;
    productId = inv.product.id;

    await postQuantity(admin.agent, productId, { op: 'ADD', amount: 5, reason: 'first delivery' });
    await postQuantity(other.agent, productId, { op: 'ADD', amount: 3 });
    await postQuantity(other.agent, productId, { op: 'REMOVE', amount: 1, reason: 'spilled' });
    await admin.agent
      .patch(`/api/products/${productId}`)
      .send({ clientOpId: opId(), name: 'Olive Oil 1L', unitPriceAgorot: 3590, expectedVersion: 3 }); // three quantity ops came first
  });
  afterAll(async () => {
    await t.close();
  });

  const list = (query: string) => admin.agent.get(`/api/audit?${query}`);

  it('lists newest first with pagination', async () => {
    const all = await list('pageSize=200');
    expect(all.status).toBe(200);
    const times = all.body.items.map((e: { createdAt: string }) => e.createdAt);
    expect([...times].sort().reverse()).toEqual(times);
    const page = await list('pageSize=2&page=2');
    expect(page.body).toMatchObject({ page: 2, pageSize: 2, total: all.body.total });
    expect(page.body.items).toHaveLength(2);
    const oldest = await list('order=asc&pageSize=1');
    expect(oldest.body.items[0].action).toBe('LOGIN');
  });

  it('filters by user, action(s), session, barcode, product and text', async () => {
    const byUser = await list(`userId=${other.user.id}&action=QTY_ADD,QTY_REMOVE`);
    expect(byUser.body.items.map((e: { action: string }) => e.action).sort()).toEqual(['QTY_ADD', 'QTY_REMOVE']);
    expect(byUser.body.items.every((e: { userId: string }) => e.userId === other.user.id)).toBe(true);

    const adds = await list('action=QTY_ADD');
    expect(adds.body.total).toBe(2);
    expect(adds.body.items[0]).toMatchObject({ productName: 'Olive Oil 1L', barcode: '7290700000011', countSessionId: sessionId });

    expect((await list(`countSessionId=${sessionId}&action=PRICE_CHANGE`)).body.total).toBe(1);
    expect((await list('barcode=7290700000011&action=QTY_REMOVE')).body.total).toBe(1);
    expect((await list(`productId=${productId}`)).body.total).toBe(5);
    expect((await list('barcode=0000000000000')).body.total).toBe(0);

    const byText = await list('q=spilled');
    expect(byText.body.items.map((e: { action: string }) => e.action)).toEqual(['QTY_REMOVE']);
    expect((await list('q=second-user&action=QTY_ADD')).body.total).toBe(1);
    expect((await list('q=Olive')).body.total).toBeGreaterThanOrEqual(5);
    expect((await list('action=NOT_AN_ACTION')).status).toBe(400);
  });

  it('filters by date range', async () => {
    const all = (await list('pageSize=200&order=asc')).body.items as { createdAt: string }[];
    const cut = all[Math.floor(all.length / 2)]!.createdAt;
    const from = await list(`from=${encodeURIComponent(cut)}&pageSize=200`);
    const to = await list(`to=${encodeURIComponent(cut)}&pageSize=200`);
    expect(from.body.items.every((e: { createdAt: string }) => e.createdAt >= cut)).toBe(true);
    expect(to.body.items.every((e: { createdAt: string }) => e.createdAt <= cut)).toBe(true);
    expect(from.body.total + to.body.total).toBeGreaterThanOrEqual(all.length);
    const future = await list(`from=${encodeURIComponent(new Date(Date.now() + 86_400_000).toISOString())}`);
    expect(future.body.total).toBe(0);
    expect((await list('from=yesterday')).status).toBe(400);
  });

  it('returns an event with its sibling rows (same operationId) and 404 for unknown ids', async () => {
    const price = (await list('action=PRICE_CHANGE')).body.items[0] as { id: string; operationId: string };
    const detail = await admin.agent.get(`/api/audit/${price.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.event).toMatchObject({ id: price.id, action: 'PRICE_CHANGE', priceBeforeAgorot: 1000, priceAfterAgorot: 3590 });
    expect(detail.body.related.map((e: { action: string }) => e.action)).toEqual(['PRODUCT_NAME_CHANGE']);
    expect(detail.body.related[0].operationId).toBe(price.operationId);
    expect((await admin.agent.get('/api/audit/unknown')).status).toBe(404);
  });
});

describe('user attribution comes from the session, never from the request', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('ignores userId / username / displayName / createdById sent in the body or query', async () => {
    const { user: me, agent, session } = await setupInventory(t, { quantity: 5 });
    const victim = await createUserAndLogin(t, { username: 'victim', displayName: 'Innocent Victim' });
    const forged = {
      userId: victim.user.id,
      username: 'victim',
      displayName: 'Innocent Victim',
      createdById: victim.user.id,
      updatedById: victim.user.id,
      actor: { userId: victim.user.id },
    };

    // quantity operation
    const product = await t.prisma.product.findFirstOrThrow({ where: { countSessionId: session.id } });
    const op = await agent
      .post(`/api/products/${product.id}/quantity?userId=${victim.user.id}`)
      .set('X-User-Id', victim.user.id)
      .send({ clientOpId: opId(), op: 'ADD', amount: 2, ...forged });
    expect(op.status).toBe(200);
    expect(op.body.event).toMatchObject({ userId: me.id, username: me.username, displayName: me.displayName });
    expect((await t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).updatedById).toBe(me.id);

    // product creation
    const created = await agent
      .post('/api/products')
      .send({ clientOpId: opId(), barcode: '7290800000011', name: 'Forged?', unitPriceAgorot: 100, ...forged });
    expect(created.status).toBe(201);
    expect(created.body.product).toMatchObject({ createdById: me.id, updatedById: me.id });

    // session creation
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED' } });
    const newSession = await agent.post('/api/count-sessions').send({ clientOpId: opId(), name: 'Forged session', ...forged });
    expect(newSession.status).toBe(201);
    expect(newSession.body.session.createdById).toBe(me.id);

    // no audit row at all was attributed to the victim by these calls
    expect(await t.prisma.auditEvent.count({ where: { userId: victim.user.id, action: { notIn: ['LOGIN'] } } })).toBe(0);
    const mine = await t.prisma.auditEvent.findMany({ where: { userId: me.id, action: { in: ['QTY_ADD', 'PRODUCT_CREATE', 'SESSION_CREATE'] } } });
    expect(mine.map((e) => e.action).sort()).toEqual(['PRODUCT_CREATE', 'QTY_ADD', 'SESSION_CREATE']);
  });

  it('records the login session and device on each event', async () => {
    const { user, password } = await (async () => {
      const { createUser } = await import('./helpers/fixtures.js');
      return createUser(t);
    })();
    const agent = t.agent();
    await agent.post('/api/auth/login').set('X-Device-Id', 'handheld-0001').send({ username: user.username, password });
    const inv = await setupInventory(t, { quantity: 1 });
    const session = await t.prisma.authSession.findFirstOrThrow({ where: { userId: user.id } });
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'ACTIVE' } });
    const product = inv.product;
    const op = await agent
      .post(`/api/products/${product.id}/quantity`)
      .set('X-Device-Id', 'handheld-0001')
      .send({ clientOpId: opId(), op: 'ADD', amount: 1 });
    expect(op.status).toBe(200);
    expect(op.body.event).toMatchObject({ authSessionId: session.id, deviceId: 'handheld-0001', userId: user.id });
    expect(op.body.event.ip).toBeTruthy();
  });
});
