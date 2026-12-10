import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveCountResponse, LiveWorker } from '@stockcounter/shared';
import { useThrottledCallback } from '../src/features/live/throttle';
import { workerScansOption } from '../src/features/live/liveChart';
import i18n from '../src/i18n';
import { createRealtimeClient } from '../src/realtime/socket';
import { makeEvent, toActivity } from './helpers/factories';
import { currentSocket, resetSockets } from './helpers/fake-socket';
import { json, renderApp, stubApi } from './helpers';

// jsdom has no canvas: the chart wrapper is replaced by a stub that exposes the series it was given.
vi.mock('../src/features/analytics/EChart', async () => {
  const { createElement } = await import('react');
  return {
    EChart: ({ ariaLabel, option }: { ariaLabel: string; option: { series?: unknown } }) =>
      createElement('div', { role: 'img', 'aria-label': ariaLabel, 'data-testid': 'chart', 'data-series': JSON.stringify(option.series ?? []) }),
  };
});
vi.mock('socket.io-client', async () => {
  const fake = await import('./helpers/fake-socket');
  return { io: fake.fakeIo };
});

const MIN = 60_000;
const buckets = Array.from({ length: 12 }, (_, i) => ({
  start: new Date(Date.UTC(2026, 2, 10, 10, 10 + i * 10)).toISOString(),
  label: `${12 + Math.floor((10 + i * 10) / 60)}:${String((10 + i * 10) % 60).padStart(2, '0')}`,
}));

/** Times are relative to the real clock, because the page derives "X min ago" and active/idle from it. */
function fixture(): LiveCountResponse {
  const now = Date.now();
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const dana: LiveWorker = {
    user: { id: 'u-dana', username: 'dana', displayName: 'Dana Levi', isActive: true },
    status: 'active',
    lines: 12,
    units: 340,
    unitsAdded: 350,
    unitsRemoved: 10,
    scans: 40,
    scansLast10: 7,
    scansPerHourSession: 18.5,
    scansPerHourLast30: 24,
    firstScanAt: iso(2 * 60 * MIN),
    lastScanAt: iso(2.5 * MIN), // half a minute of margin: the page's own clock is read a moment before this fixture is built
    lastProducts: [
      { productId: 'p3', name: 'Halva', barcode: '7290000000035', scannedAt: iso(2 * MIN) },
      { productId: 'p2', name: 'Tahini', barcode: '7290000000028', scannedAt: iso(5 * MIN) },
      { productId: 'p1', name: 'Olive Oil 1L', barcode: '7290000000011', scannedAt: iso(9 * MIN) },
    ],
    series: [0, 0, 0, 0, 0, 0, 1, 3, 5, 8, 9, 7],
  };
  const ron: LiveWorker = {
    user: { id: 'u-ron', username: 'ron', displayName: 'Ron Katz', isActive: true },
    status: 'idle',
    lines: 5,
    units: 60,
    unitsAdded: 60,
    unitsRemoved: 0,
    scans: 9,
    scansLast10: 0,
    scansPerHourSession: 4.5,
    scansPerHourLast30: 0,
    firstScanAt: iso(3 * 60 * MIN),
    lastScanAt: iso(20.5 * MIN),
    lastProducts: [{ productId: 'p9', name: 'Jam', barcode: '7290000000042', scannedAt: iso(20 * MIN) }],
    series: new Array<number>(12).fill(0),
  };
  return {
    session: { id: 's1', name: 'December count', status: 'ACTIVE', startedAt: iso(150 * MIN), endedAt: null },
    generatedAt: new Date(now).toISOString(),
    timezone: 'Asia/Jerusalem',
    elapsedSeconds: 150 * 60,
    kpis: { lines: 15, units: 400, scans: 49, workersActive: 1, workersTotal: 2, scansLast10Min: 7 },
    buckets,
    workers: [dana, ron],
  };
}

const EMPTY: LiveCountResponse = {
  session: null,
  generatedAt: '2026-03-10T12:00:00.000Z',
  timezone: 'Asia/Jerusalem',
  elapsedSeconds: 0,
  kpis: { lines: 0, units: 0, scans: 0, workersActive: 0, workersTotal: 0, scansLast10Min: 0 },
  buckets,
  workers: [],
};

const LIVE = '/api/analytics/live';

beforeEach(async () => {
  resetSockets();
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the Live count page', () => {
  it('shows the KPIs and one card per worker with status, pace, chart and last products', async () => {
    stubApi((call) => (call.path === LIVE ? json(200, fixture()) : undefined));
    renderApp('/live');

    expect(await screen.findByRole('heading', { name: 'Live count', level: 1 }, { timeout: 8000 })).toBeTruthy();
    expect((await screen.findByTestId('session-line')).textContent).toContain('December count');

    const kpi = (id: string) => within(screen.getByTestId(`kpi-${id}`));
    expect(kpi('lines').getByText('15')).toBeTruthy();
    expect(kpi('units').getByText('400')).toBeTruthy();
    expect(kpi('workersActive').getByText('1')).toBeTruthy(); // Dana scanned 2 minutes ago; Ron 20 minutes ago
    expect(kpi('workersActive').getByText('of 2 who counted')).toBeTruthy();
    expect(kpi('scansRecent').getByText('7')).toBeTruthy();
    expect(kpi('scansRecent').getByText('49 scans in total')).toBeTruthy();
    expect(kpi('elapsed').getByText(/^2:(29|30)$/)).toBeTruthy(); // 2 h 30 min since the start (a few ms of test setup can floor it to 2:29)

    const dana = within(screen.getByTestId('worker-dana'));
    expect(screen.getByTestId('worker-dana').dataset.status).toBe('active');
    expect(dana.getByTestId('status').textContent).toContain('Active');
    expect(dana.getByTestId('last-scan').textContent).toBe('Last scan 2 min ago');
    expect(dana.getByTestId('stat-lines').textContent).toContain('12');
    expect(dana.getByTestId('stat-units').textContent).toContain('340');
    expect(dana.getByTestId('stat-scans').textContent).toContain('40');
    expect(dana.getByTestId('stat-perHourSession').textContent).toContain('18.5');
    expect(dana.getByTestId('stat-perHourLast30').textContent).toContain('24');
    expect(within(dana.getByTestId('last-products')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Halva7290000000035',
      'Tahini7290000000028',
      'Olive Oil 1L7290000000011',
    ]);
    const series = JSON.parse(dana.getByTestId('chart').dataset.series ?? '[]') as Array<{ data: number[] }>;
    expect(series[0]?.data).toEqual([0, 0, 0, 0, 0, 0, 1, 3, 5, 8, 9, 7]);

    const ron = within(screen.getByTestId('worker-ron'));
    expect(screen.getByTestId('worker-ron').dataset.status).toBe('idle');
    expect(ron.getByTestId('status').textContent).toContain('Idle');
    expect(ron.getByTestId('last-scan').textContent).toBe('Last scan 20 min ago');
    // active workers come first (the server sorts them), and the page keeps that order
    const order = screen.getAllByRole('article').map((el) => el.getAttribute('data-testid'));
    expect(order).toEqual(['worker-dana', 'worker-ron']);
  });

  it('asks only for the active session (no sessionId)', async () => {
    const api = stubApi((call) => (call.path === LIVE ? json(200, fixture()) : undefined));
    renderApp('/live');
    await screen.findByTestId('worker-dana', undefined, { timeout: 8000 });
    expect(api.to(LIVE)).toHaveLength(1);
    expect(api.last(LIVE)?.query.has('sessionId')).toBe(false);
  });

  it('shows the empty state when no inventory session is active', async () => {
    stubApi((call) => (call.path === LIVE ? json(200, EMPTY) : undefined));
    renderApp('/live');
    expect(await screen.findByTestId('live-empty', undefined, { timeout: 8000 })).toBeTruthy();
    expect(screen.getByText('No active count right now')).toBeTruthy();
    expect(screen.queryByTestId('workers')).toBeNull();
    expect(screen.queryByTestId('kpi-lines')).toBeNull();
  });

  it('says so when the session has no workers yet', async () => {
    stubApi((call) => (call.path === LIVE ? json(200, { ...fixture(), workers: [], kpis: EMPTY.kpis }) : undefined));
    renderApp('/live');
    expect(await screen.findByTestId('no-workers', undefined, { timeout: 8000 })).toBeTruthy();
  });

  it('is in Hebrew too', async () => {
    await i18n.changeLanguage('he');
    stubApi((call) => (call.path === LIVE ? json(200, fixture()) : undefined), { locale: 'he' });
    renderApp('/live');
    expect(await screen.findByRole('heading', { name: 'ספירה חיה', level: 1 }, { timeout: 8000 })).toBeTruthy();
    expect(await screen.findByText('סריקה אחרונה לפני 2 דק׳')).toBeTruthy();
    expect(within(screen.getByTestId('worker-ron')).getByTestId('status').textContent).toContain('לא פעיל');
  });

  it('big screen: the toggle switches to the large layout and back', async () => {
    stubApi((call) => (call.path === LIVE ? json(200, fixture()) : undefined));
    renderApp('/live');
    await screen.findByTestId('worker-dana', undefined, { timeout: 8000 });
    const root = screen.getByTestId('live-root');
    expect(root.dataset.big).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'Big screen' }));
    expect(root.dataset.big).toBe('true');
    expect(root.className).toContain('fixed');
    expect(screen.getByTestId('kpi-lines').querySelector('dd')?.className).toContain('text-7xl');
    expect(screen.getByRole('button', { name: 'Exit big screen' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Exit big screen' }));
    expect(root.dataset.big).toBe('false');
  });

  it('leaving the browser fullscreen (Esc) leaves the big layout', async () => {
    stubApi((call) => (call.path === LIVE ? json(200, fixture()) : undefined));
    renderApp('/live');
    await screen.findByTestId('worker-dana', undefined, { timeout: 8000 });
    fireEvent.click(screen.getByRole('button', { name: 'Big screen' }));
    expect(screen.getByTestId('live-root').dataset.big).toBe('true');
    act(() => {
      document.dispatchEvent(new Event('fullscreenchange')); // no element is fullscreen in jsdom
    });
    expect(screen.getByTestId('live-root').dataset.big).toBe('false');
  });
});

describe('live updates from the socket', () => {
  const payload = (id: string, countSessionId = 's1') => ({
    countSessionId,
    event: toActivity(makeEvent({ id, countSessionId, action: 'BARCODE_SCAN' })),
  });

  function openSocket() {
    const client = createRealtimeClient(new QueryClient(), () => undefined);
    client.connect();
    return client;
  }

  it('refetches on activity:new, but a burst of events is throttled to ONE refetch per 3 seconds', async () => {
    const api = stubApi((call) => (call.path === LIVE ? json(200, fixture()) : undefined));
    renderApp('/live');
    await screen.findByTestId('worker-dana', undefined, { timeout: 8000 });
    expect(api.to(LIVE)).toHaveLength(1);
    const client = openSocket();

    // an event of ANOTHER inventory session is none of this page's business
    act(() => currentSocket().trigger('activity:new', payload('other', 's-other')));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(api.to(LIVE)).toHaveLength(1);

    // the first event of this session refetches at once ...
    act(() => currentSocket().trigger('activity:new', payload('e1')));
    await waitFor(() => expect(api.to(LIVE)).toHaveLength(2));
    // ... a burst right after it does not: it waits for the end of the 3 s window and then refetches ONCE
    for (let i = 2; i <= 8; i += 1) act(() => currentSocket().trigger('activity:new', payload(`e${i}`)));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(api.to(LIVE)).toHaveLength(2);
    await waitFor(() => expect(api.to(LIVE)).toHaveLength(3), { timeout: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(api.to(LIVE)).toHaveLength(3);
    client.disconnect();
  }, 15_000);

  it('refetches when the inventory session changes (opened, completed, trashed)', async () => {
    const api = stubApi((call) => (call.path === LIVE ? json(200, fixture()) : undefined));
    renderApp('/live');
    await screen.findByTestId('worker-dana', undefined, { timeout: 8000 });
    const client = openSocket();
    act(() => currentSocket().trigger('session:status', { session: { id: 's1', status: 'COMPLETED' } }));
    await waitFor(() => expect(api.to(LIVE)).toHaveLength(2));
    client.disconnect();
  });

  it('with no active session ANY activity event triggers a refetch (a count may just have started)', async () => {
    const api = stubApi((call) => (call.path === LIVE ? json(200, EMPTY) : undefined));
    renderApp('/live');
    await screen.findByTestId('live-empty', undefined, { timeout: 8000 });
    const client = openSocket();
    act(() => currentSocket().trigger('activity:new', payload('first', 'brand-new-session')));
    await waitFor(() => expect(api.to(LIVE)).toHaveLength(2));
    client.disconnect();
  });
});

describe('useThrottledCallback', () => {
  it('runs the first call at once, collapses the rest of the window into one trailing run and stops on unmount', () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const { result, unmount } = renderHook(() => useThrottledCallback(fn, 3000));

    result.current();
    expect(fn).toHaveBeenCalledTimes(1);
    result.current();
    result.current();
    result.current();
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2999);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2);
    expect(fn).toHaveBeenCalledTimes(2); // ONE trailing run for the three calls
    vi.advanceTimersByTime(10_000);
    expect(fn).toHaveBeenCalledTimes(2);

    result.current(); // window over: runs at once again
    expect(fn).toHaveBeenCalledTimes(3);
    result.current(); // pending trailing run ...
    unmount(); // ... cancelled
    vi.advanceTimersByTime(10_000);
    expect(fn).toHaveBeenCalledTimes(3);
  });
});

describe('workerScansOption (theme- and RTL-aware)', () => {
  const series = [0, 1, 2, 0, 0, 0, 0, 0, 0, 0, 3, 1];
  interface Option {
    xAxis: { data: string[]; axisLabel: { fontSize: number } };
    yAxis: { position: string; minInterval: number };
    tooltip: { extraCssText: string };
    textStyle: { color: string };
    series: Array<Record<string, unknown>>;
  }
  const opt = (env: { dark: boolean; rtl: boolean }, big = false): Option =>
    workerScansOption(series, buckets, { ...env, locale: env.rtl ? 'he' : 'en' }, { name: 'Scans', colorIndex: 0, big }) as unknown as Option;

  it('draws the bucket labels and the counts as bars', () => {
    const o = opt({ dark: false, rtl: false });
    expect(o.xAxis.data).toEqual(buckets.map((b) => b.label));
    expect(o.series[0]).toMatchObject({ type: 'bar', name: 'Scans', data: series });
    expect(o.yAxis.minInterval).toBe(1);
  });

  it('puts the value axis on the right in Hebrew and right-aligns the tooltip', () => {
    expect(opt({ dark: false, rtl: true }).yAxis.position).toBe('right');
    expect(opt({ dark: false, rtl: true }).tooltip.extraCssText).toContain('rtl');
    expect(opt({ dark: false, rtl: false }).yAxis.position).toBe('left');
  });

  it('uses light text in dark mode, dark text in light mode, and larger type on the big screen', () => {
    expect(opt({ dark: true, rtl: false }).textStyle.color).not.toBe(opt({ dark: false, rtl: false }).textStyle.color);
    expect(opt({ dark: false, rtl: false }, true).xAxis.axisLabel.fontSize).toBeGreaterThan(opt({ dark: false, rtl: false }).xAxis.axisLabel.fontSize);
  });
});
