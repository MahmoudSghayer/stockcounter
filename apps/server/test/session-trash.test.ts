/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { asBinary, downloadExport, readWorkbook } from './helpers/excel.js';
import { createProduct, createUserAndLogin, opId, postQuantity } from './helpers/fixtures.js';

/**
 * "Delete" an inventory session = move it to the trash. Three sessions, in this order: "Real count" (completed),
 * "Test run" (completed: the one that gets deleted) and "Current" (ACTIVE). The `it`s build on each other.
 */
describe('inventory sessions in the trash', () => {
  const TEST_BARCODE = '7290000000015';
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
  let worker: Awaited<ReturnType<typeof createUserAndLogin>>;
  let realId: string;
  let testId: string;
  let currentId: string;
  let testProductId: string;
  let before: { unitsAdded: number; scans: number; sessionsParticipated: number };

  const start = async (name: string, extra: Record<string, unknown> = {}): Promise<string> => {
    t.clock.advance(60_000);
    const res = await admin.agent.post('/api/count-sessions').send({ clientOpId: opId(), name, ...extra });
    expect(res.status).toBe(201);
    return res.body.session.id;
  };
  const act = (id: string, kind: string, body: Record<string, unknown> = {}, agent = admin.agent) =>
    agent.post(`/api/count-sessions/${id}/${kind}`).send({ clientOpId: opId(), ...body });
  const count = async (countSessionId: string, amount: number, barcode?: string) => {
    const product = await createProduct(t, { countSessionId, userId: admin.user.id, ...(barcode ? { barcode } : {}) });
    expect((await postQuantity(admin.agent, product.id, { op: 'ADD', amount })).status).toBe(200);
    return product;
  };
  const scan = (barcode: string) => admin.agent.post('/api/scan').send({ clientOpId: opId(), barcode, method: 'CAMERA' });
  const kpis = async (query: Record<string, string> = {}) => {
    const res = await admin.agent.get('/api/analytics/kpis').query(query);
    expect(res.status).toBe(200);
    return res.body;
  };
  const listIds = async (query: Record<string, string> = {}) =>
    (await admin.agent.get('/api/count-sessions').query(query)).body.items.map((s: { id: string }) => s.id);

  beforeAll(async () => {
    t = await createTestApp();
    admin = await createUserAndLogin(t, { username: 'owner', displayName: 'The Owner' });
    worker = await createUserAndLogin(t, { username: 'counter', role: 'COUNTER' });

    realId = await start('Real count');
    await count(realId, 7);
    await act(realId, 'complete');

    testId = await start('Test run');
    testProductId = (await count(testId, 20, TEST_BARCODE)).id;
    expect((await scan(TEST_BARCODE)).body.status).toBe('FOUND');
    await act(testId, 'complete');

    currentId = await start('Current');
    await count(currentId, 3);
  });
  afterAll(async () => {
    await t.close();
  });

  it('refuses to delete an ACTIVE session (409) and writes nothing', async () => {
    const res = await act(currentId, 'delete');
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ status: 'ACTIVE' });
    expect(await t.prisma.auditEvent.count({ where: { action: 'SESSION_DELETE' } })).toBe(0);
    expect((await t.prisma.countSession.findUniqueOrThrow({ where: { id: currentId } })).deletedAt).toBeNull();
  });

  it('is for administrators only: a worker gets 403 on delete, restore and the trash list', async () => {
    expect((await act(testId, 'delete', {}, worker.agent)).status).toBe(403);
    expect((await act(testId, 'restore', {}, worker.agent)).status).toBe(403);
    expect((await worker.agent.get('/api/count-sessions?deleted=1')).status).toBe(403);
    expect((await worker.agent.get('/api/count-sessions')).status).toBe(200);
    expect(await t.prisma.auditEvent.count({ where: { action: { in: ['SESSION_DELETE', 'SESSION_RESTORE'] } } })).toBe(0);
  });

  it('moves a completed session to the trash: audited, idempotent, broadcast, and no history is lost', async () => {
    before = (await kpis()).metrics;
    expect((await scan(TEST_BARCODE)).body.suggestions.history).toMatchObject({ sessionName: 'Test run' });
    before = (await kpis()).metrics;
    const events = await t.prisma.auditEvent.count();
    t.clearEvents();

    const clientOpId = opId();
    const res = await admin.agent.post(`/api/count-sessions/${testId}/delete`).send({ clientOpId });
    expect(res.status).toBe(200);
    expect(res.body.session).toMatchObject({ id: testId, status: 'COMPLETED', deletedByName: 'The Owner' });
    expect(res.body.session.deletedAt).toEqual(expect.any(String));

    const replay = await admin.agent.post(`/api/count-sessions/${testId}/delete`).send({ clientOpId });
    expect(replay.body.replayed).toBe(true);
    expect((await act(testId, 'delete')).status).toBe(404);

    const written = await t.prisma.auditEvent.findMany({ where: { action: 'SESSION_DELETE' } });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ countSessionId: testId, userId: admin.user.id });
    expect(await t.prisma.auditEvent.count()).toBe(events + 1);
    expect(t.events.map((e) => e.type)).toEqual(['session:status']);
    expect((await t.prisma.countSession.findUniqueOrThrow({ where: { id: testId } })).deletedById).toBe(admin.user.id);
  });

  it('hides it from the lists, the detail, the transitions and cloning; the trash list has it', async () => {
    expect(await listIds()).toEqual([currentId, realId]);
    expect(await listIds({ status: 'COMPLETED' })).toEqual([realId]);
    expect(await listIds({ deleted: '1' })).toEqual([testId]);
    expect((await admin.agent.get(`/api/count-sessions/${testId}`)).status).toBe(404);
    expect((await admin.agent.get('/api/count-sessions/active')).body.session.id).toBe(currentId);
    for (const kind of ['complete', 'reopen', 'archive']) expect((await act(testId, kind)).status).toBe(404);

    await act(currentId, 'complete');
    const clone = await admin.agent.post('/api/count-sessions').send({ clientOpId: opId(), name: 'Clone', copyFromSessionId: testId });
    expect(clone.status).toBe(404);
    await act(currentId, 'reopen');
  });

  it('hides its products and does not suggest them from history', async () => {
    const list = await admin.agent.get('/api/products').query({ countSessionId: testId });
    expect(list.body).toMatchObject({ items: [], total: 0 });
    expect((await admin.agent.get(`/api/products/${testProductId}`)).status).toBe(404);
    expect((await admin.agent.get(`/api/products/by-barcode/${TEST_BARCODE}`).query({ countSessionId: testId })).status).toBe(404);
    const unknown = await scan(TEST_BARCODE);
    expect(unknown.body.status).toBe('UNKNOWN');
    expect(unknown.body.suggestions.history).toBeNull();
  });

  it('leaves it out of analytics unless includeDeleted=true; events without a session stay', async () => {
    const without = (await kpis()).metrics;
    const included = (await kpis({ includeDeleted: 'true' })).metrics;
    expect(without.unitsAdded).toBe(before.unitsAdded - 20);
    expect(included.unitsAdded).toBe(before.unitsAdded);
    expect(without.sessionsParticipated).toBe(before.sessionsParticipated - 1);
    expect(included.sessionsParticipated).toBe(before.sessionsParticipated);
    expect(included.scans - without.scans).toBe(1); // the one scan made inside "Test run"

    expect((await kpis({ countSessionId: testId })).inventory).toBeNull();
    expect((await kpis({ countSessionId: testId, includeDeleted: 'true' })).inventory).toMatchObject({ countSessionName: 'Test run', units: 20 });

    const detail = await admin.agent.get(`/api/analytics/users/${admin.user.id}`);
    expect(detail.body.metrics.unitsAdded).toBe(without.unitsAdded);

    const timeline = await admin.agent.get(`/api/analytics/users/${admin.user.id}/timeline`).query({ pageSize: '200' });
    expect(timeline.body.items.filter((e: { countSessionId: string | null }) => e.countSessionId === testId)).toEqual([]);
    expect(timeline.body.items.map((e: { action: string }) => e.action)).toContain('LOGIN');
    const full = await admin.agent.get(`/api/analytics/users/${admin.user.id}/timeline`).query({ pageSize: '200', includeDeleted: 'true' });
    expect(full.body.total).toBeGreaterThan(timeline.body.total as number);

    const sessionsInExport = async (query: Record<string, string>): Promise<Set<string>> => {
      const res = await asBinary(admin.agent.get('/api/analytics/exports/audit-log').query({ lang: 'en', ...query }));
      expect(res.status).toBe(200);
      const sheet = (await readWorkbook(res.body as Buffer)).getWorksheet('Audit log')!;
      const column = (sheet.getRow(1).values as unknown[]).indexOf('Inventory session');
      const names = new Set<string>();
      sheet.eachRow((row) => names.add(row.getCell(column).text));
      return names;
    };
    expect(await sessionsInExport({})).not.toContain('Test run');
    expect(await sessionsInExport({ includeDeleted: 'true' })).toContain('Test run');
  });

  it("keeps it out of the caller's recent actions and the dashboard query, not out of the full activity log", async () => {
    const mine = await admin.agent.get('/api/audit/mine?limit=200');
    expect(mine.body.items.filter((e: { countSessionId: string | null }) => e.countSessionId === testId)).toEqual([]);
    expect(mine.body.items.map((e: { action: string }) => e.action)).toContain('LOGIN');

    const all = await admin.agent.get('/api/audit').query({ countSessionId: testId });
    expect(all.body.items.map((e: { action: string }) => e.action)).toEqual(
      expect.arrayContaining(['SESSION_CREATE', 'QTY_ADD', 'BARCODE_SCAN', 'SESSION_COMPLETE', 'SESSION_DELETE']),
    );
    const dashboard = await admin.agent.get('/api/audit').query({ countSessionId: testId, hideDeletedSessions: 'true' });
    expect(dashboard.body.total).toBe(0);
    const logins = await admin.agent.get('/api/audit').query({ action: 'LOGIN', hideDeletedSessions: 'true' });
    expect(logins.body.total).toBeGreaterThan(0);
  });

  it('cannot be exported to Excel, and no default picks a deleted session', async () => {
    expect((await downloadExport(admin.agent, { countSessionId: testId })).res.status).toBe(404);
    expect((await downloadExport(admin.agent)).res.status).toBe(200);

    // With no ACTIVE session the analytics inventory falls back to the newest one that is not in the trash.
    await act(currentId, 'complete');
    await act(currentId, 'delete');
    expect((await downloadExport(admin.agent)).res.status).toBe(404);
    expect((await kpis()).inventory.countSessionName).toBe('Real count');
    expect((await act(currentId, 'restore')).status).toBe(200);
    expect((await act(currentId, 'reopen')).status).toBe(200);
  });

  it('restores it with everything back, and only a deleted session can be restored', async () => {
    t.clearEvents();
    const res = await act(testId, 'restore');
    expect(res.status).toBe(200);
    expect(res.body.session).toMatchObject({ id: testId, status: 'COMPLETED' });
    expect(res.body.session.deletedAt).toBeUndefined();
    expect(await t.prisma.auditEvent.count({ where: { action: 'SESSION_RESTORE', countSessionId: testId } })).toBe(1);
    expect(t.events.map((e) => e.type)).toContain('session:status');

    expect(await listIds()).toEqual([currentId, testId, realId]);
    expect(await listIds({ deleted: '1' })).toEqual([]);
    expect((await admin.agent.get(`/api/products/${testProductId}`)).status).toBe(200);
    expect((await kpis()).metrics.unitsAdded).toBe(before.unitsAdded);
    expect((await scan(TEST_BARCODE)).body.suggestions.history).toMatchObject({ sessionName: 'Test run' });

    expect((await act(testId, 'restore')).status).toBe(409);
    expect((await act('no-such-session', 'restore')).status).toBe(404);
  });

  it('also deletes an ARCHIVED session, which is still archived after a restore', async () => {
    expect((await act(realId, 'archive')).status).toBe(200);
    expect((await act(realId, 'delete')).status).toBe(200);
    expect((await act(realId, 'restore')).body.session.status).toBe('ARCHIVED');
  });
});
