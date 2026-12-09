import { screen, waitFor, within, act } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatILS } from '@stockcounter/shared';
import DashboardPage from '../src/features/dashboard/DashboardPage';
import { fetchTodayStats } from '../src/features/dashboard/MyTodayCard';
import i18n from '../src/i18n';
import { currentSocket, resetSockets } from './helpers/fake-socket';
import { makeEvent, makeSession, page, toActivity } from './helpers/factories';
import { FakeServer, renderLive, serverFor } from './helpers/harness';
import type { RecordedCall } from './helpers/harness';
import type { Role } from '@stockcounter/shared';

vi.mock('socket.io-client', async () => {
  const fake = await import('./helpers/fake-socket');
  return { io: fake.fakeIo };
});

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

beforeEach(() => {
  resetSockets();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function auditAnswer({ query }: RecordedCall) {
  const action = query.get('action') ?? '';
  if (action === 'BARCODE_SCAN') return page([], { total: 7, pageSize: 1 }); // 7 scans today
  if (action.startsWith('QTY_')) {
    return page(
      [
        makeEvent({ id: 'q1', qtyDelta: 5 }),
        makeEvent({ id: 'q2', action: 'QTY_REMOVE', qtyDelta: -2 }),
        makeEvent({ id: 'q3', action: 'QTY_SET', qtyDelta: 12 }),
      ],
      { pageSize: 200 },
    );
  }
  // The recent-activity feed: two events of the active session.
  return page([
    makeEvent({ id: 'r1', createdAt: '2026-12-07T09:00:00.000Z', productName: 'Milk 3%' }),
    makeEvent({ id: 'r2', createdAt: '2026-12-07T08:00:00.000Z', productName: 'Tahini', action: 'PRODUCT_CREATE', qtyBefore: null, qtyDelta: null, qtyAfter: null }),
  ]);
}

function dashboardServer(role: Role = 'ADMIN', activeSession: ReturnType<typeof makeSession> | null = makeSession()): FakeServer {
  const server = serverFor(role);
  server.on('GET', '/api/count-sessions/active', { session: activeSession });
  server.on('GET', '/api/audit', auditAnswer);
  return server;
}

describe('dashboard with an active session', () => {
  it("shows the session's totals (products, units, value) and the big Scan and Products actions", async () => {
    dashboardServer();
    renderLive(<DashboardPage />);
    expect(await screen.findByRole('heading', { name: 'December count', level: 2 })).toBeTruthy();
    const card = within(screen.getByRole('region', { name: 'December count' }));
    expect(card.getByText('2')).toBeTruthy(); // products
    expect(card.getByText('15')).toBeTruthy(); // units
    expect(card.getByText(formatILS(5230, 'en'))).toBeTruthy(); // value ₪52.30
    expect(screen.getByRole('link', { name: /Scan/ }).getAttribute('href')).toBe('/scanner');
    expect(screen.getByRole('link', { name: /Products/ }).getAttribute('href')).toBe('/products');
    expect(await screen.findByText('Hello, Dana Levi')).toBeTruthy();
  });

  it("shows the user's own day from the audit API: scans, quantity operations and units added", async () => {
    const server = dashboardServer();
    renderLive(<DashboardPage />);
    const today = await screen.findByRole('region', { name: 'Your activity today' });
    await waitFor(() => expect(within(today).getByText('7')).toBeTruthy()); // scans
    expect(within(today).getByText('3')).toBeTruthy(); // operations
    expect(within(today).getByText('17')).toBeTruthy(); // 5 + 12 added (the removal of 2 is not "added")

    const scans = server.calls.find((c) => c.path === '/api/audit' && c.query.get('action') === 'BARCODE_SCAN');
    expect(scans?.query.get('userId')).toBe('u1'); // the signed-in user, never someone else
    expect(scans?.query.get('hideDeletedSessions')).toBe('true'); // nothing from sessions in the trash
    expect(scans?.query.get('from')).toMatch(/Z$/); // from the start of today
  });

  it('lists the latest events and puts a live one on top the moment it happens', async () => {
    dashboardServer();
    renderLive(<DashboardPage />);
    const feed = await screen.findByRole('region', { name: /Recent activity/ });
    expect(await within(feed).findByText('Milk 3%')).toBeTruthy();
    expect(within(feed).getByText('Tahini')).toBeTruthy();

    act(() => {
      currentSocket().trigger('activity:new', {
        countSessionId: 's1',
        event: toActivity(makeEvent({ id: 'live1', productName: 'Olive oil', displayName: 'Avi Cohen', createdAt: '2026-12-07T10:00:00.000Z' })),
      });
    });
    const items = within(feed).getAllByRole('listitem');
    expect(items[0]?.textContent).toContain('Olive oil');
    expect(items[0]?.textContent).toContain('Avi Cohen');
    expect(items).toHaveLength(3);

    // An event of another session is not shown; a duplicate is not shown twice.
    act(() => {
      currentSocket().trigger('activity:new', {
        countSessionId: 's7',
        event: toActivity(makeEvent({ id: 'other', countSessionId: 's7', productName: 'Elsewhere', createdAt: '2026-12-07T10:05:00.000Z' })),
      });
      currentSocket().trigger('activity:new', {
        countSessionId: 's1',
        event: toActivity(makeEvent({ id: 'live1', productName: 'Olive oil', createdAt: '2026-12-07T10:00:00.000Z' })),
      });
    });
    expect(within(feed).queryByText('Elsewhere')).toBeNull();
    expect(within(feed).getAllByRole('listitem')).toHaveLength(3);
    expect(within(feed).getAllByRole('link')[1]?.getAttribute('href')).toBe('/activity?event=live1');
  });

  it('shows only live events (no audit calls) to a user who is not an administrator', async () => {
    const server = dashboardServer('COUNTER');
    renderLive(<DashboardPage />);
    const feed = await screen.findByRole('region', { name: /Recent activity/ });
    expect(within(feed).getByText('No activity yet')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Your activity today' })).toBeNull();

    act(() => {
      currentSocket().trigger('activity:new', {
        countSessionId: 's1',
        event: toActivity(makeEvent({ id: 'live2', productName: 'Honey', createdAt: '2026-12-07T10:00:00.000Z' })),
      });
    });
    expect(within(feed).getByText('Honey')).toBeTruthy();
    expect(within(feed).queryByRole('link')).toBeNull(); // the activity log is admin-only
    expect(server.to('GET', '/api/audit')).toHaveLength(0);
  });
});

describe('dashboard without an active session', () => {
  it('shows a clear empty state with a way to start one, and no feed', async () => {
    dashboardServer('ADMIN', null);
    renderLive(<DashboardPage />);
    expect(await screen.findByText('No active session')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Start a session' }).getAttribute('href')).toBe('/sessions?new=1');
    expect(screen.getByRole('link', { name: 'All sessions' }).getAttribute('href')).toBe('/sessions');
    expect(screen.queryByRole('region', { name: /Recent activity/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Scan/ })).toBeNull();
  });
});

describe('fetchTodayStats', () => {
  function stubAudit(pages: number): FakeServer {
    const server = new FakeServer();
    server.on('GET', '/api/audit', ({ query }) => {
      if (query.get('action') === 'BARCODE_SCAN') return page([], { total: 3, pageSize: 1 });
      const current = Number(query.get('page') ?? '1');
      const full = Array.from({ length: 200 }, (_, i) => makeEvent({ id: `p${current}-${i}`, qtyDelta: 1 }));
      const items = current < pages ? full : full.slice(0, 50);
      return page(items, { total: (pages - 1) * 200 + 50, page: current, pageSize: 200 });
    });
    server.install();
    return server;
  }

  it('adds up every page of quantity operations', async () => {
    const server = stubAudit(2);
    const stats = await fetchTodayStats('u1', new Date('2026-12-07T12:00:00.000Z'));
    expect(stats).toEqual({ scans: 3, operations: 250, unitsAdded: 250, unitsRemoved: 0, truncated: false });
    const qty = server.calls.filter((c) => c.query.get('action')?.startsWith('QTY_'));
    expect(qty).toHaveLength(2);
    expect(qty[0]?.query.get('from')).toBe('2026-12-06T22:00:00.000Z'); // 00:00 on Dec 7 in Jerusalem
  });

  it('flags totals as a lower bound when there are too many operations to read', async () => {
    stubAudit(40);
    const stats = await fetchTodayStats('u1', new Date('2026-12-07T12:00:00.000Z'));
    expect(stats.truncated).toBe(true);
    expect(stats.operations).toBe(2000); // 10 pages of 200
  });
});
