/* eslint-disable @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LiveCountResponse, LiveWorker } from '@stockcounter/shared';
import { addEvent } from './helpers/audit-fixtures.js';
import type { FixtureUser } from './helpers/audit-fixtures.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUser, createUserAndLogin } from './helpers/fixtures.js';

/**
 * GET /api/analytics/live from hand-built events. "Now" is pinned to 2026-03-10 12:00:00 UTC = 14:00 in Asia/Jerusalem
 * (winter time, UTC+2). The session started three hours earlier.
 *
 *  ALICE   09:00 scan olive (+10) · 11:30 scan tahini (+5) · 11:55 scan olive (+2) · 11:56 remove 1 olive ·
 *          11:58 scan halva (+4; the scan wrote TWO rows of one operation)
 *          → 4 scans, 3 lines, units 21 - 1 = 20; last 10 min: 2 scans; last 30 min: 3 scans = 6/h; active
 *  BOB     11:40 scan jam (+6) · 11:45 scan jam (+3)            → 2 scans, 1 line, 9 units; last 30 min = 4/h; idle (15 min)
 *  CAROL   11:59 quantity SET +7 on tahini, never scanned       → 0 scans, 1 line, 7 units; idle, no last scan
 *  DAVE    only a LOGIN event                                    → not a worker of the session
 *  An older session and a trashed session hold events that must never leak into the numbers.
 */
const NOW = '2026-03-10T12:00:00Z';

let t: TestApp;
let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
let worker: Awaited<ReturnType<typeof createUserAndLogin>>;
let sessionId: string;
let trashedId: string;
let oldId: string;

const live = (query: Record<string, string> = {}) => admin.agent.get('/api/analytics/live').query(query);

beforeAll(async () => {
  t = await createTestApp();
  t.clock.set(new Date(NOW));
  admin = await createUserAndLogin(t, { username: 'boss', displayName: 'The Boss' });
  worker = await createUserAndLogin(t, { username: 'worker', displayName: 'Plain Worker', role: 'COUNTER' });
  const fx = async (username: string, displayName: string): Promise<FixtureUser> =>
    (await createUser(t, { username, displayName, role: 'COUNTER' })).user;
  const alice = await fx('alice', 'Alice Cohen');
  const bob = await fx('bob', 'Bob Levi');
  const carol = await fx('carol', 'Carol Mizrahi');
  const dave = await fx('dave', 'Dave Katz');

  // An older COMPLETED session and a trashed one (created first: only one session can be ACTIVE).
  const old = await createCountSession(t, admin.user.id, { name: 'Old count', status: 'COMPLETED' });
  oldId = old.id;
  const trashed = await createCountSession(t, admin.user.id, { name: 'Trashed count', status: 'COMPLETED' });
  trashedId = trashed.id;
  await t.prisma.countSession.update({ where: { id: trashed.id }, data: { deletedAt: new Date(NOW) } });
  const session = await createCountSession(t, admin.user.id, { name: 'March count' });
  sessionId = session.id;
  await t.prisma.countSession.update({ where: { id: session.id }, data: { startedAt: new Date('2026-03-10T09:00:00Z') } });

  const mk = (countSessionId: string, barcode: string, name: string) =>
    createProduct(t, { countSessionId, userId: admin.user.id, barcode, name });
  const olive = await mk(sessionId, '7290000000011', 'Olive Oil 1L');
  const tahini = await mk(sessionId, '7290000000028', 'Tahini');
  const halva = await mk(sessionId, '7290000000035', 'Halva');
  const jam = await mk(sessionId, '7290000000042', 'Jam');
  const oldProduct = await mk(oldId, '7290000000059', 'Old Product');
  const trashedProduct = await mk(trashedId, '7290000000066', 'Trashed Product');

  const scan = (user: FixtureUser, at: string, product: { id: string; primaryBarcode: string }, extra: Record<string, unknown> = {}) =>
    addEvent(t, { user, action: 'BARCODE_SCAN', at, method: 'CAMERA', countSessionId: sessionId, productId: product.id, barcode: product.primaryBarcode, ...extra });
  const qty = (user: FixtureUser, action: 'QTY_ADD' | 'QTY_REMOVE' | 'QTY_SET', at: string, product: { id: string; primaryBarcode: string }, delta: number) =>
    addEvent(t, { user, action, at, method: 'MANUAL', countSessionId: sessionId, productId: product.id, barcode: product.primaryBarcode, qtyBefore: 0, qtyDelta: delta, qtyAfter: delta });

  await scan(alice, '2026-03-10T09:00:00Z', olive);
  await qty(alice, 'QTY_ADD', '2026-03-10T09:00:05Z', olive, 10);
  await scan(alice, '2026-03-10T11:30:00Z', tahini);
  await qty(alice, 'QTY_ADD', '2026-03-10T11:30:05Z', tahini, 5);
  await scan(alice, '2026-03-10T11:55:00Z', olive);
  await qty(alice, 'QTY_ADD', '2026-03-10T11:55:05Z', olive, 2);
  await qty(alice, 'QTY_REMOVE', '2026-03-10T11:56:00Z', olive, -1);
  await scan(alice, '2026-03-10T11:58:00Z', halva, { operationId: 'alice-halva' });
  await scan(alice, '2026-03-10T11:58:00Z', halva, { operationId: 'alice-halva' }); // same operation: still ONE scan
  await qty(alice, 'QTY_ADD', '2026-03-10T11:58:05Z', halva, 4);

  await scan(bob, '2026-03-10T11:40:00Z', jam);
  await qty(bob, 'QTY_ADD', '2026-03-10T11:40:05Z', jam, 6);
  await scan(bob, '2026-03-10T11:45:00Z', jam);
  await qty(bob, 'QTY_ADD', '2026-03-10T11:45:05Z', jam, 3);

  await qty(carol, 'QTY_SET', '2026-03-10T11:59:00Z', tahini, 7);
  await addEvent(t, { user: dave, action: 'LOGIN', at: '2026-03-10T11:50:00Z' });

  // Noise that must not count: other sessions, and non-counting actions of this one.
  await addEvent(t, { user: alice, action: 'BARCODE_SCAN', at: '2026-03-10T11:59:00Z', method: 'CAMERA', countSessionId: oldId, productId: oldProduct.id, barcode: oldProduct.primaryBarcode });
  await addEvent(t, { user: alice, action: 'QTY_ADD', at: '2026-03-10T11:59:05Z', method: 'MANUAL', countSessionId: oldId, productId: oldProduct.id, barcode: oldProduct.primaryBarcode, qtyBefore: 0, qtyDelta: 99, qtyAfter: 99 });
  await addEvent(t, { user: dave, action: 'BARCODE_SCAN', at: '2026-03-10T11:59:00Z', method: 'CAMERA', countSessionId: trashedId, productId: trashedProduct.id, barcode: trashedProduct.primaryBarcode });
  await addEvent(t, { user: bob, action: 'PRICE_CHANGE', at: '2026-03-10T11:59:00Z', countSessionId: sessionId, productId: jam.id, priceBeforeAgorot: 100, priceAfterAgorot: 200 });
});
afterAll(async () => {
  await t.close();
});

const byName = (body: LiveCountResponse, name: string): LiveWorker => {
  const found = body.workers.find((w) => w.user.username === name);
  if (!found) throw new Error(`no worker ${name}`);
  return found;
};

describe('GET /api/analytics/live', () => {
  it('describes the active session and its elapsed time', async () => {
    const res = await live();
    expect(res.status).toBe(200);
    const body = res.body as LiveCountResponse;
    expect(body.session).toMatchObject({ id: sessionId, name: 'March count', status: 'ACTIVE', startedAt: '2026-03-10T09:00:00.000Z', endedAt: null });
    expect(body.generatedAt).toBe('2026-03-10T12:00:00.000Z');
    expect(body.timezone).toBe('Asia/Jerusalem');
    expect(body.elapsedSeconds).toBe(3 * 3600);
  });

  it('top KPIs: distinct lines, net units, scans, active workers, scans in the last 10 minutes', async () => {
    const { kpis } = (await live()).body as LiveCountResponse;
    expect(kpis).toEqual({ lines: 4, units: 20 + 9 + 7, scans: 6, workersActive: 1, workersTotal: 3, scansLast10Min: 2 });
  });

  it('lists only the workers who counted in the session, active first, then the busiest', async () => {
    const body = (await live()).body as LiveCountResponse;
    expect(body.workers.map((w) => w.user.username)).toEqual(['alice', 'bob', 'carol']); // dave only logged in
  });

  it('Alice: lines, units, scans, rates, status, last products (one operation of two rows = one scan)', async () => {
    const alice = byName((await live()).body, 'alice');
    expect(alice).toMatchObject({
      status: 'active',
      lines: 3,
      units: 20,
      unitsAdded: 21,
      unitsRemoved: 1,
      scans: 4,
      scansLast10: 2,
      scansPerHourLast30: 6, // 3 scans in the last 30 minutes (the one at exactly 11:30:00 included) x 2
      scansPerHourSession: 1.3, // 4 scans over 3 h (first scan 09:00 until now)
      firstScanAt: '2026-03-10T09:00:00.000Z',
      lastScanAt: '2026-03-10T11:58:00.000Z',
    });
    expect(alice.lastProducts.map((p) => [p.name, p.barcode, p.scannedAt])).toEqual([
      ['Halva', '7290000000035', '2026-03-10T11:58:00.000Z'],
      ['Olive Oil 1L', '7290000000011', '2026-03-10T11:55:00.000Z'], // olive scanned twice: ONE line, its latest scan
      ['Tahini', '7290000000028', '2026-03-10T11:30:00.000Z'],
    ]);
  });

  it('Bob is idle 15 minutes after his last scan; his rate stops at his last scan (span floored at 10 min)', async () => {
    const bob = byName((await live()).body, 'bob');
    expect(bob).toMatchObject({ status: 'idle', lines: 1, units: 9, scans: 2, scansLast10: 0, scansPerHourLast30: 4, scansPerHourSession: 12 });
    expect(bob.lastProducts.map((p) => p.name)).toEqual(['Jam']); // two scans of the same product = one line
    expect(bob.lastScanAt).toBe('2026-03-10T11:45:00.000Z');
  });

  it('a worker who only changed quantities has units and a line, but no scan, no rate and is idle', async () => {
    const carol = byName((await live()).body, 'carol');
    expect(carol).toMatchObject({ status: 'idle', lines: 1, units: 7, scans: 0, scansPerHourSession: null, scansPerHourLast30: 0, firstScanAt: null, lastScanAt: null, lastProducts: [] });
  });

  it('chart: twelve 10-minute buckets of the last two hours, labelled in Asia/Jerusalem (UTC+2), aligned per worker', async () => {
    const body = (await live()).body as LiveCountResponse;
    expect(body.buckets).toHaveLength(12);
    expect(body.buckets[0]).toEqual({ start: '2026-03-10T10:10:00.000Z', label: '12:10' });
    expect(body.buckets[11]).toEqual({ start: '2026-03-10T12:00:00.000Z', label: '14:00' });
    // alice: tahini 11:30 -> bucket 8; olive 11:55 + halva 11:58 -> bucket 10. The 09:00 scan is older than two hours.
    expect(byName(body, 'alice').series).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 2, 0]);
    expect(byName(body, 'bob').series).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0]);
    expect(byName(body, 'carol').series).toEqual(new Array<number>(12).fill(0));
  });

  it('numbers are plain JSON numbers (no BigInt leaks) and nothing from other sessions counts', async () => {
    const res = await live();
    expect(JSON.stringify(res.body)).not.toMatch(/"\d+n"/);
    const body = res.body as LiveCountResponse;
    expect(body.workers.every((w) => typeof w.scans === 'number' && typeof w.units === 'number' && typeof w.lines === 'number')).toBe(true);
    expect(JSON.stringify(body)).not.toContain('Old Product');
    expect(JSON.stringify(body)).not.toContain('Trashed Product');
  });

  it('reads a finished session when asked for it by id', async () => {
    const res = await live({ sessionId: oldId });
    expect(res.status).toBe(200);
    const body = res.body as LiveCountResponse;
    expect(body.session?.id).toBe(oldId);
    expect(body.kpis).toMatchObject({ lines: 1, units: 99, scans: 1 });
  });

  it('refuses a session in the trash or an unknown one (404)', async () => {
    expect((await live({ sessionId: trashedId })).status).toBe(404);
    expect((await live({ sessionId: 'does-not-exist' })).status).toBe(404);
  });
});

describe('who may read it', () => {
  it('a Worker gets 403 and an anonymous caller 401', async () => {
    const res = await worker.agent.get('/api/analytics/live');
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain('March count');
    expect((await t.agent().get('/api/analytics/live')).status).toBe(401);
  });
});

describe('no active session (the empty state)', () => {
  it('answers 200 with session null, zero KPIs and no workers when the active session is in the trash', async () => {
    await t.prisma.countSession.update({ where: { id: sessionId }, data: { deletedAt: new Date(NOW) } });
    const res = await live();
    expect(res.status).toBe(200);
    const body = res.body as LiveCountResponse;
    expect(body.session).toBeNull();
    expect(body.workers).toEqual([]);
    expect(body.kpis).toEqual({ lines: 0, units: 0, scans: 0, workersActive: 0, workersTotal: 0, scansLast10Min: 0 });
    expect(body.buckets).toHaveLength(12);
    await t.prisma.countSession.update({ where: { id: sessionId }, data: { deletedAt: null } });
  });

  it('...and when the session is completed', async () => {
    await t.prisma.countSession.update({ where: { id: sessionId }, data: { status: 'COMPLETED', endedAt: new Date(NOW) } });
    const body = (await live()).body as LiveCountResponse;
    expect(body.session).toBeNull();
    expect(body.workers).toEqual([]);
  });
});
