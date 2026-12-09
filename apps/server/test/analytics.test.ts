/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyticsFilterSchema, describeAuditEvent } from '@stockcounter/shared';
import type { AnalyticsMetrics, UserComparisonRow } from '@stockcounter/shared';
import type { AppContext } from '../src/context.js';
import { resolveFilter } from '../src/modules/analytics/filter.js';
import { getCharts, getKpis } from '../src/modules/analytics/service.js';
import { resolveRange, startOfLocalDay } from '../src/modules/analytics/time.js';
import { addEvent } from './helpers/audit-fixtures.js';
import { RANGE, buildScenario } from './helpers/analytics-scenario.js';
import type { Scenario } from './helpers/analytics-scenario.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createUser, createUserAndLogin } from './helpers/fixtures.js';

let t: TestApp;
let s: Scenario;

beforeAll(async () => {
  t = await createTestApp();
  s = await buildScenario(t);
});
afterAll(async () => {
  await t.close();
});

const api = (path: string, query: Record<string, string | number> = {}) =>
  s.admin.agent.get(`/api/analytics${path}`).query(query);

const metricsOf = async (query: Record<string, string>): Promise<AnalyticsMetrics> => {
  const res = await api('/kpis', query);
  expect(res.status).toBe(200);
  return res.body.metrics as AnalyticsMetrics;
};

/** The service called with a pinned clock (presets depend on "now"), without HTTP or a login session. */
const ctxAt = (iso: string): AppContext => ({ ...t.ctx, now: () => new Date(iso) });

describe('metric definitions (hand-built event fixtures)', () => {
  it('Alice: every metric matches the hand-computed value', async () => {
    const m = await metricsOf({ ...RANGE, userId: s.alice.id });
    expect(m).toMatchObject({
      scans: 2,
      cameraScans: 1,
      manualScans: 1,
      quantityOperations: 4, // +20, +5, -3, correction -2
      unitsAdded: 25, // 20 + 5
      unitsRemoved: 5, // 3 + 2 (a positive magnitude)
      netUnits: 20,
      productsCreated: 1, // only the PRODUCT_CREATE: the import and the clone are not creations
      corrections: 1,
      priceChanges: 1, // the name+price edit wrote 3 rows (one an exact duplicate) in ONE operation
      totalActions: 11, // distinct operationIds
      totalEvents: 15, // raw audit rows
      productsHandled: 4, // Olive Oil, Tahini + the two imported products
      sessionsParticipated: 1,
      activeHours: 4, // UTC hours 07, 08, 09 and 22
      avgScansPerHour: 0.5, // 2 scans / 4 active hours
      firstActivityAt: '2026-03-10T07:55:00.000Z',
      lastActivityAt: '2026-03-10T22:30:00.000Z',
    });
  });

  it('Bob: every metric matches the hand-computed value', async () => {
    const m = await metricsOf({ ...RANGE, userId: s.bob.id });
    expect(m).toMatchObject({
      scans: 1,
      manualScans: 1,
      cameraScans: 0,
      quantityOperations: 2,
      unitsAdded: 12,
      unitsRemoved: 0,
      productsCreated: 0,
      corrections: 0,
      priceChanges: 1,
      totalActions: 4,
      totalEvents: 4,
      productsHandled: 2,
      activeHours: 2,
      avgScansPerHour: 0.5,
    });
  });

  it('a scan followed by "add 20" is 1 scan, 1 quantity operation and 20 units (SPEC §11H)', async () => {
    const { user } = await createUser(t, { username: 'scan20', displayName: 'Scan Twenty' });
    await addEvent(t, { user, action: 'BARCODE_SCAN', at: '2026-02-02T08:00:00Z', method: 'CAMERA', countSessionId: s.session.id, productId: s.products.olive.id, barcode: '7290000000011' });
    await addEvent(t, { user, action: 'QTY_ADD', at: '2026-02-02T08:00:05Z', method: 'CAMERA', countSessionId: s.session.id, productId: s.products.olive.id, barcode: '7290000000011', qtyBefore: 0, qtyDelta: 20, qtyAfter: 20 });
    const m = await metricsOf({ from: '2026-02-02', to: '2026-02-02', userId: user.id });
    expect(m).toMatchObject({ scans: 1, quantityOperations: 1, unitsAdded: 20, unitsRemoved: 0, productsCreated: 0, totalActions: 2 });
  });

  it('imports, session clones and AI do not count as products created; only PRODUCT_CREATE does', async () => {
    const m = await metricsOf({ ...RANGE, action: 'IMPORT_PRODUCT_CREATE,IMPORT_PRODUCT_UPDATE,EXCEL_IMPORT,SESSION_CREATE,AI_RECOGNITION' });
    expect(m.productsCreated).toBe(0);
    expect(m.totalEvents).toBe(4); // 3 rows of the import + the clone
    expect(m.totalActions).toBe(2); // ...but only 2 operations
    const created = await metricsOf({ ...RANGE, action: 'PRODUCT_CREATE' });
    expect(created.productsCreated).toBe(1);
  });

  it('never double counts rows that share an operationId (or repeat the same action in one operation)', async () => {
    const { user } = await createUser(t, { username: 'dupes', displayName: 'Dupes' });
    // ONE operation that wrote two identical BARCODE_SCAN rows and two identical PRICE_CHANGE rows.
    for (let i = 0; i < 2; i += 1) {
      await addEvent(t, { user, action: 'BARCODE_SCAN', at: '2026-02-03T08:00:00Z', operationId: 'dup-op', method: 'CAMERA', productId: s.products.olive.id });
    }
    await addEvent(t, { user, action: 'PRICE_CHANGE', at: '2026-02-03T08:00:00Z', operationId: 'dup-op', productId: s.products.olive.id });
    await addEvent(t, { user, action: 'PRICE_CHANGE', at: '2026-02-03T08:00:00Z', operationId: 'dup-op', productId: s.products.olive.id });
    const m = await metricsOf({ from: '2026-02-03', to: '2026-02-03', userId: user.id });
    expect(m.scans).toBe(1);
    expect(m.cameraScans).toBe(1);
    expect(m.priceChanges).toBe(1);
    expect(m.totalActions).toBe(1);
    expect(m.totalEvents).toBe(4);
    expect(m.productsHandled).toBe(1);
  });

  it('keeps an operation whose rows straddle an hour boundary in ONE time bucket', async () => {
    const { user } = await createUser(t, { username: 'straddle', displayName: 'Straddle' });
    await addEvent(t, { user, action: 'PRODUCT_NAME_CHANGE', at: '2026-02-04T09:59:59.900Z', operationId: 'straddle-op' });
    await addEvent(t, { user, action: 'PRICE_CHANGE', at: '2026-02-04T10:00:00.100Z', operationId: 'straddle-op' });
    const res = await api('/users/' + user.id, { from: '2026-02-04', to: '2026-02-04' });
    const total = res.body.charts.daily.reduce((n: number, d: { actions: number }) => n + d.actions, 0);
    const heat = res.body.charts.heatmap.reduce((n: number, c: { actions: number }) => n + c.actions, 0);
    const hours = res.body.charts.hourOfDay.reduce((n: number, h: { actions: number }) => n + h.actions, 0);
    expect([total, heat, hours]).toEqual([1, 1, 1]);
    expect(res.body.metrics.totalActions).toBe(1);
  });

  it('global KPIs: additive metrics are the sum of the users, distinct metrics are global', async () => {
    const res = await api('/kpis', RANGE);
    expect(res.status).toBe(200);
    expect(res.body.metrics).toMatchObject({
      scans: 3,
      cameraScans: 1,
      manualScans: 2,
      quantityOperations: 6,
      unitsAdded: 37,
      unitsRemoved: 5,
      netUnits: 32,
      productsCreated: 1,
      corrections: 1,
      priceChanges: 2,
      totalActions: 15,
      totalEvents: 19,
      productsHandled: 4, // the same product touched by two users is ONE product
      sessionsParticipated: 1,
      activeHours: 6, // person-hours: 4 + 2
      avgScansPerHour: 0.5,
    });
    expect(res.body.users).toMatchObject({ withActivity: 2, registered: await t.prisma.user.count() });
    expect(res.body.users.activeAccounts).toBe(res.body.users.registered);
    // Inventory = the CURRENT stock of the active session: 4 products at quantity 0 in the fixture.
    expect(res.body.inventory).toMatchObject({ countSessionName: 'March count', products: 4, units: 0, valueAgorot: 0 });
  });

  it('inventory value is computed in SQL as integers: Σ quantity × unit price (agorot)', async () => {
    await t.prisma.product.update({ where: { id: s.products.olive.id }, data: { quantity: 15, unitPriceAgorot: 3590 } });
    await t.prisma.product.update({ where: { id: s.products.tahini.id }, data: { quantity: 7, unitPriceAgorot: 600 } });
    const res = await api('/kpis', { ...RANGE, countSessionId: s.session.id });
    expect(res.body.inventory).toMatchObject({ products: 4, units: 22, valueAgorot: 15 * 3590 + 7 * 600 });
    await t.prisma.product.update({ where: { id: s.products.olive.id }, data: { quantity: 0, unitPriceAgorot: 1000 } });
    await t.prisma.product.update({ where: { id: s.products.tahini.id }, data: { quantity: 0, unitPriceAgorot: 1000 } });
  });
});

describe('user comparison and user detail', () => {
  it('comparison rows equal each user detail, and their totals equal the global KPIs', async () => {
    const comparison = await api('/users', RANGE);
    expect(comparison.status).toBe(200);
    const rows = comparison.body.rows as UserComparisonRow[];
    expect(rows.map((r) => r.user.username)).toEqual(expect.arrayContaining(['alice', 'bob', 'carol', 'boss']));

    const sum = { scans: 0, unitsAdded: 0, unitsRemoved: 0, corrections: 0, priceChanges: 0, productsCreated: 0, totalActions: 0, totalEvents: 0, quantityOperations: 0 };
    for (const row of rows) {
      const detail = await api(`/users/${row.user.id}`, RANGE);
      expect(detail.status).toBe(200);
      expect(detail.body.metrics, row.user.username).toEqual(row.metrics);
      for (const key of Object.keys(sum) as Array<keyof typeof sum>) sum[key] += row.metrics[key];
    }
    const kpis = await metricsOf(RANGE);
    for (const key of Object.keys(sum) as Array<keyof typeof sum>) expect(sum[key], key).toBe(kpis[key]);
  });

  it('lists users without activity with zeros, and sorts server-side (name, numbers, nulls last)', async () => {
    const byScans = await api('/users', { ...RANGE, sort: 'scans', order: 'desc' });
    expect(byScans.body.rows.slice(0, 2).map((r: UserComparisonRow) => r.user.username)).toEqual(['alice', 'bob']);
    const carol = byScans.body.rows.find((r: UserComparisonRow) => r.user.username === 'carol');
    expect(carol.metrics).toMatchObject({ scans: 0, totalActions: 0, lastActivityAt: null, avgScansPerHour: null });

    const byName = await api('/users', { ...RANGE, sort: 'displayName', order: 'asc' });
    const names = byName.body.rows.map((r: UserComparisonRow) => r.user.displayName);
    expect(names).toEqual([...names].sort((a: string, b: string) => a.localeCompare(b)));

    const byLast = await api('/users', { ...RANGE, sort: 'lastActivityAt', order: 'desc' });
    expect(byLast.body.rows[0].user.username).toBe('bob'); // Wed 11 March beats Tue 10 March
    expect(byLast.body.rows[1].user.username).toBe('alice');
    expect(byLast.body.rows.at(-1).metrics.lastActivityAt).toBeNull();
  });

  it('returns 404 for an unknown user and a readable timeline for a real one', async () => {
    expect((await api('/users/nope', RANGE)).status).toBe(404);
    expect((await api('/users/nope/timeline', RANGE)).status).toBe(404);

    const res = await api(`/users/${s.alice.id}/timeline`, { ...RANGE, order: 'asc', pageSize: 100 });
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(15); // the timeline lists audit ROWS, oldest first
    const entries = res.body.items;
    expect(entries[0]).toMatchObject({ action: 'LOGIN', localDate: '2026-03-10', localTime: '09:55:00' }); // 07:55Z = 09:55 in Israel
    const add = entries.find((e: { operationId: string }) => e.operationId === 'a-add-1');
    expect(add).toMatchObject({ action: 'QTY_ADD', productName: 'Olive Oil 1L', qtyBefore: 0, qtyDelta: 20, qtyAfter: 20, countSessionName: 'March count' });
    expect(describeAuditEvent(add, 'en')).toBe('Increased quantity of “Olive Oil 1L” by 20 (0 → 20)');
    expect(describeAuditEvent(add, 'he')).toContain('הוספת 20 יח׳');
    const rename = entries.find((e: { action: string }) => e.action === 'PRODUCT_NAME_CHANGE');
    expect(describeAuditEvent(rename, 'en')).toBe('Renamed product “Olive Oil” → “Olive Oil 1L”');
    const price = entries.find((e: { action: string }) => e.action === 'PRICE_CHANGE');
    expect(describeAuditEvent(price, 'en')).toBe('Changed price of “Olive Oil 1L”: ₪10.00 → ₪12.00');
    expect(describeAuditEvent(entries.find((e: { action: string }) => e.action === 'BARCODE_SCAN'), 'en')).toBe('Scanned 7290000000011 (Olive Oil 1L)');

    const page = await api(`/users/${s.alice.id}/timeline`, { ...RANGE, order: 'desc', page: 2, pageSize: 5 });
    expect(page.body).toMatchObject({ total: 15, page: 2, pageSize: 5 });
    expect(page.body.items).toHaveLength(5);
    expect(page.body.items[0].at >= page.body.items[4].at).toBe(true); // newest first
  });
});

describe('filters', () => {
  it('filters by user, session, action list and barcode, all combined with AND', async () => {
    expect((await metricsOf({ ...RANGE, userId: s.bob.id })).scans).toBe(1);
    expect((await metricsOf({ ...RANGE, countSessionId: s.session.id })).totalActions).toBe(14); // everything but Alice's login (no session)
    expect((await metricsOf({ ...RANGE, countSessionId: 'another-session' })).totalActions).toBe(0);

    const qty = await metricsOf({ ...RANGE, action: 'QTY_ADD,QTY_REMOVE' });
    expect(qty).toMatchObject({ quantityOperations: 5, unitsAdded: 37, unitsRemoved: 3, scans: 0, totalActions: 5 });

    const byBarcode = await metricsOf({ ...RANGE, barcode: '7290000000028' }); // Tahini
    expect(byBarcode).toMatchObject({ totalActions: 4, productsHandled: 1, unitsAdded: 7 });
    expect(await metricsOf({ ...RANGE, barcode: '7290000000028', userId: s.alice.id, action: 'QTY_ADD' })).toMatchObject({ totalActions: 1, unitsAdded: 5 });
  });

  it('applies every chart to the same filter', async () => {
    const all = await api('/charts', RANGE);
    const onlyBob = await api('/charts', { ...RANGE, userId: s.bob.id });
    const sum = (r: { body: { charts: { daily: Array<{ scans: number }> } } }) => r.body.charts.daily.reduce((n, d) => n + d.scans, 0);
    expect(sum(all)).toBe(3);
    expect(sum(onlyBob)).toBe(1);
    expect(onlyBob.body.charts.scansPerUser).toEqual([expect.objectContaining({ username: 'bob', scans: 1 })]);
    const scansOnly = await api('/charts', { ...RANGE, action: 'BARCODE_SCAN' });
    expect(scansOnly.body.charts.actions).toEqual([{ action: 'BARCODE_SCAN', count: 3 }]);
  });

  it('rejects invalid filters with 400', async () => {
    const bad: Array<Record<string, string>> = [
      { preset: 'last7', from: '2026-03-01' },
      { from: '2026-03-12', to: '2026-03-10' },
      { from: '2026-02-30' },
      { action: 'NOT_AN_ACTION' },
      { preset: 'last90' },
    ];
    for (const query of bad) {
      const res = await api('/kpis', query);
      expect(res.status, JSON.stringify(query)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(analyticsFilterSchema.safeParse({ preset: 'today', userId: 'x', action: 'QTY_ADD,QTY_SET' }).success).toBe(true);
  });

  it('is admin only', async () => {
    const counter = await createUserAndLogin(t, { role: 'COUNTER' });
    for (const path of ['/kpis', '/users', '/charts', `/users/${s.alice.id}`, `/users/${s.alice.id}/timeline`, '/exports/audit-log']) {
      const res = await counter.agent.get(`/api/analytics${path}`);
      expect(res.status, path).toBe(403);
    }
    expect((await t.agent().get('/api/analytics/kpis')).status).toBe(401);
  });
});

describe('time handling (Asia/Jerusalem, DST-safe)', () => {
  it('custom date bounds cover whole local days: Israel midnight edges are exact', async () => {
    const { user } = await createUser(t, { username: 'midnight', displayName: 'Midnight' });
    // Winter time (UTC+2): local midnight between 20 and 21 February is 22:00Z.
    for (const at of ['2026-02-20T21:59:59Z', '2026-02-20T22:00:00Z', '2026-02-21T21:59:59Z', '2026-02-21T22:00:00Z']) {
      await addEvent(t, { user, action: 'BARCODE_SCAN', at, method: 'MANUAL' });
    }
    const only = (q: Record<string, string>) => metricsOf({ ...q, userId: user.id });
    expect((await only({ from: '2026-02-21', to: '2026-02-21' })).scans).toBe(2); // 22:00:00Z and 21:59:59Z next day
    expect((await only({ from: '2026-02-20', to: '2026-02-20' })).scans).toBe(1); // 23:59:59 local on the 20th ...
    expect((await only({ from: '2026-02-22', to: '2026-02-22' })).scans).toBe(1); // ... and 00:00:00 local on the 22nd
    expect((await only({ from: '2026-02-20', to: '2026-02-22' })).scans).toBe(4);
    // exact instants: `from` inclusive, `to` exclusive
    expect((await only({ from: '2026-02-20T22:00:00Z', to: '2026-02-21T22:00:00Z' })).scans).toBe(2);
    expect((await only({ from: '2026-02-20T22:00:01Z', to: '2026-02-21T21:59:59Z' })).scans).toBe(0);
  });

  it('start of a local day is the true midnight on 23-hour, 24-hour and 25-hour days', () => {
    const tz = 'Asia/Jerusalem';
    // Spring forward: Friday 27 March 2026, 02:00 -> 03:00 (a 23-hour day).
    expect(startOfLocalDay('2026-03-26', tz).toISOString()).toBe('2026-03-25T22:00:00.000Z'); // UTC+2
    expect(startOfLocalDay('2026-03-27', tz).toISOString()).toBe('2026-03-26T22:00:00.000Z');
    expect(startOfLocalDay('2026-03-28', tz).toISOString()).toBe('2026-03-27T21:00:00.000Z'); // UTC+3 from here on
    // Fall back: Sunday 25 October 2026, 02:00 -> 01:00 (a 25-hour day).
    expect(startOfLocalDay('2026-10-25', tz).toISOString()).toBe('2026-10-24T21:00:00.000Z'); // UTC+3
    expect(startOfLocalDay('2026-10-26', tz).toISOString()).toBe('2026-10-25T22:00:00.000Z'); // UTC+2
    const hours = (a: string, b: string) => (startOfLocalDay(b, tz).getTime() - startOfLocalDay(a, tz).getTime()) / 3_600_000;
    expect([hours('2026-03-27', '2026-03-28'), hours('2026-10-25', '2026-10-26'), hours('2026-12-06', '2026-12-07')]).toEqual([23, 25, 24]);
  });

  it('presets are calendar days in Israel: today, yesterday, last7, last30 (including the 23-hour day)', () => {
    const tz = 'Asia/Jerusalem';
    const at = (preset: 'today' | 'yesterday' | 'last7' | 'last30', now: string) => {
      const r = resolveRange({ preset }, new Date(now), tz);
      return [r.from?.toISOString(), r.to?.toISOString()];
    };
    // 15:00 on Friday 27 March (the spring-forward day, UTC+3 after 02:00)
    expect(at('today', '2026-03-27T12:00:00Z')).toEqual(['2026-03-26T22:00:00.000Z', '2026-03-27T21:00:00.000Z']);
    expect(at('yesterday', '2026-03-27T12:00:00Z')).toEqual(['2026-03-25T22:00:00.000Z', '2026-03-26T22:00:00.000Z']);
    // 00:30 local on Saturday 28 March is still "Friday" in UTC (21:30Z): the LOCAL date is what counts
    expect(at('today', '2026-03-27T21:30:00Z')).toEqual(['2026-03-27T21:00:00.000Z', '2026-03-28T21:00:00.000Z']);
    // last7 = 7 calendar days incl. today, spanning the clock change: 6 x 24h + 23h = 167h
    const week = resolveRange({ preset: 'last7' }, new Date('2026-03-29T08:00:00Z'), tz);
    expect(week.from?.toISOString()).toBe('2026-03-22T22:00:00.000Z');
    expect(((week.to as Date).getTime() - (week.from as Date).getTime()) / 3_600_000).toBe(167);
    const month = resolveRange({ preset: 'last30' }, new Date('2026-12-07T10:00:00Z'), tz);
    expect(month.from?.toISOString()).toBe('2026-11-07T22:00:00.000Z'); // 8 November 00:00 local is 29 days before 7 December
    expect(month.to?.toISOString()).toBe('2026-12-07T22:00:00.000Z');
  });

  it('counts the right events for today/yesterday/last7 around the spring and autumn clock changes', async () => {
    const { user } = await createUser(t, { username: 'dst', displayName: 'DST' });
    const spring = [
      '2026-03-26T21:59:59Z', // Thu 26 Mar 23:59:59 (UTC+2): yesterday
      '2026-03-26T22:00:00Z', // Fri 27 Mar 00:00:00: today
      '2026-03-27T20:59:59Z', // Fri 27 Mar 23:59:59 (UTC+3): today, the last second of the 23-hour day
      '2026-03-27T21:00:00Z', // Sat 28 Mar 00:00:00: tomorrow
    ];
    for (const instant of spring) await addEvent(t, { user, action: 'BARCODE_SCAN', at: instant, method: 'MANUAL' });

    const scans = async (preset: string, now: string) => {
      const ctx = ctxAt(now);
      const filter = await resolveFilter(ctx, analyticsFilterSchema.parse({ preset, userId: user.id }));
      return (await getKpis(ctx, filter)).metrics.scans;
    };
    expect(await scans('today', '2026-03-27T12:00:00Z')).toBe(2);
    expect(await scans('yesterday', '2026-03-27T12:00:00Z')).toBe(1);
    expect(await scans('today', '2026-03-28T05:00:00Z')).toBe(1); // Saturday morning: only the 00:00:00 event
    expect(await scans('yesterday', '2026-03-28T05:00:00Z')).toBe(2); // the whole 23-hour Friday
    expect(await scans('last7', '2026-03-28T05:00:00Z')).toBe(4);

    // Autumn: Sunday 25 October 2026 has 25 hours (the local hour 01:00-02:00 happens twice).
    const autumn = [
      '2026-10-24T20:59:59Z', // Sat 24 Oct 23:59:59 (UTC+3): yesterday
      '2026-10-24T21:00:00Z', // Sun 25 Oct 00:00:00: today
      '2026-10-24T22:30:00Z', // 01:30 (UTC+3), first time
      '2026-10-24T23:30:00Z', // 01:30 (UTC+2), second time
      '2026-10-25T21:59:59Z', // 23:59:59 (UTC+2): the last second of the 25-hour day
      '2026-10-25T22:00:00Z', // Mon 26 Oct 00:00:00: tomorrow
    ];
    for (const instant of autumn) await addEvent(t, { user, action: 'BARCODE_SCAN', at: instant, method: 'MANUAL' });
    expect(await scans('today', '2026-10-25T12:00:00Z')).toBe(4);
    expect(await scans('yesterday', '2026-10-25T12:00:00Z')).toBe(1);

    // The same 25-hour day as chart series: one local day, local hour 1 holds BOTH 01:30 events.
    const ctx = ctxAt('2026-10-25T12:00:00Z');
    const filter = await resolveFilter(ctx, analyticsFilterSchema.parse({ preset: 'today', userId: user.id }));
    const { charts } = await getCharts(ctx, filter);
    expect(charts.daily).toEqual([expect.objectContaining({ date: '2026-10-25', scans: 4, actions: 4 })]);
    expect(charts.hourOfDay[1]).toEqual({ hour: 1, scans: 2, actions: 2 });
    expect(charts.hourOfDay[0]?.scans).toBe(1);
    expect(charts.hourOfDay[23]?.scans).toBe(1);
    expect(charts.heatmap).toEqual(
      expect.arrayContaining([
        { weekday: 0, hour: 0, actions: 1 }, // 25 October 2026 is a Sunday
        { weekday: 0, hour: 1, actions: 2 },
        { weekday: 0, hour: 23, actions: 1 },
      ]),
    );
  });

  it('buckets UTC hours into local days, hours and weekdays (series, heatmap, scans per hour)', async () => {
    const res = await api('/charts', RANGE);
    expect(res.status).toBe(200);
    const { charts } = res.body;

    // Local days (10 and 11 March), zero-filled across the range.
    expect(charts.daily.map((d: { date: string }) => d.date)).toEqual(['2026-03-10', '2026-03-11']);
    const [tue, wed] = charts.daily;
    expect(tue).toEqual({ date: '2026-03-10', scans: 1, cameraScans: 1, manualScans: 0, quantityOperations: 4, unitsAdded: 25, unitsRemoved: 5, netUnits: 20, actions: 10 });
    // Alice's 22:30Z scan is 00:30 on Wednesday in Israel.
    expect(wed).toEqual({ date: '2026-03-11', scans: 2, cameraScans: 0, manualScans: 2, quantityOperations: 2, unitsAdded: 12, unitsRemoved: 0, netUnits: 12, actions: 5 });

    const tuesday = new Date(Date.UTC(2026, 2, 10)).getUTCDay();
    const wednesday = new Date(Date.UTC(2026, 2, 11)).getUTCDay();
    expect([tuesday, wednesday]).toEqual([2, 3]);
    expect(charts.heatmap).toEqual([
      { weekday: 2, hour: 9, actions: 1 }, //  login 07:55Z
      { weekday: 2, hour: 10, actions: 5 }, // 08:xxZ
      { weekday: 2, hour: 11, actions: 4 }, // 09:xxZ
      { weekday: 3, hour: 0, actions: 1 }, //  22:30Z
      { weekday: 3, hour: 11, actions: 3 }, // Bob 09:xxZ
      { weekday: 3, hour: 12, actions: 1 }, // Bob 10:00Z
    ]);
    expect(charts.heatmap.reduce((n: number, c: { actions: number }) => n + c.actions, 0)).toBe(15); // = total actions
    const scansPerHour = Object.fromEntries(charts.hourOfDay.filter((h: { scans: number }) => h.scans > 0).map((h: { hour: number; scans: number }) => [h.hour, h.scans]));
    expect(scansPerHour).toEqual({ 0: 1, 10: 1, 11: 1 });
    expect(charts.hourOfDay).toHaveLength(24);

    expect(charts.scansPerUser.map((u: { username: string; scans: number }) => [u.username, u.scans])).toEqual([['alice', 2], ['bob', 1]]);
    const distribution = Object.fromEntries(charts.actions.map((a: { action: string; count: number }) => [a.action, a.count]));
    expect(distribution).toEqual({
      BARCODE_SCAN: 3,
      QTY_ADD: 4,
      PRICE_CHANGE: 2, // Alice's edit counted once although it wrote two PRICE_CHANGE rows
      QTY_REMOVE: 1,
      QTY_CORRECTION: 1,
      PRODUCT_CREATE: 1,
      PRODUCT_NAME_CHANGE: 1,
      EXCEL_IMPORT: 1,
      IMPORT_PRODUCT_CREATE: 1,
      SESSION_CREATE: 1,
      LOGIN: 1,
    });
    expect(charts.categories.find((c: { category: string }) => c.category === 'QUANTITY').count).toBe(6);
  });

  it('draws one point per day for a bounded range even when most days are empty', async () => {
    const res = await api('/charts', { from: '2026-03-08', to: '2026-03-12' });
    expect(res.body.charts.daily.map((d: { date: string }) => d.date)).toEqual(['2026-03-08', '2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12']);
    expect(res.body.charts.daily[0].scans).toBe(0);
    expect(res.body.range).toMatchObject({ fromDate: '2026-03-08', toDate: '2026-03-12', timezone: 'Asia/Jerusalem' });
  });
});
