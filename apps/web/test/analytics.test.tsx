/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment -- ECharts options are deeply nested plain objects; these tests assert on them directly */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyAnalyticsMetrics } from '@stockcounter/shared';
import type {
  AnalyticsCharts,
  AnalyticsKpisResponse,
  AnalyticsMetrics,
  AnalyticsRangeDto,
  DailyPoint,
  TimelineEntry,
  UserComparisonRow,
} from '@stockcounter/shared';
import { filterToQuery, parseFilter, shiftDay, todayKey, toParams } from '../src/features/analytics/filter';
import { donutOption, dailyScansOption, heatmapOption, scansPerUserOption, unitsStackedOption } from '../src/features/analytics/chartOptions';
import type { ChartEnv } from '../src/features/analytics/chartOptions';
import { formatDay, formatNumber, weekdayName } from '../src/features/analytics/format';
import i18n from '../src/i18n';
import { json, makeUser, renderApp, stubApi } from './helpers';
import type { Call } from './helpers';

// jsdom has no canvas: the chart wrapper is replaced by a stub that exposes the series it was given.
vi.mock('../src/features/analytics/EChart', async () => {
  const { createElement } = await import('react');
  return {
    EChart: ({ ariaLabel, option }: { ariaLabel: string; option: { series?: unknown } }) =>
      createElement('div', { role: 'img', 'aria-label': ariaLabel, 'data-testid': 'chart', 'data-series': JSON.stringify(option.series ?? []) }),
  };
});

const RANGE: AnalyticsRangeDto = { preset: 'last7', from: '2026-03-04T22:00:00.000Z', to: '2026-03-11T22:00:00.000Z', fromDate: '2026-03-05', toDate: '2026-03-11', timezone: 'Asia/Jerusalem' };

const metrics = (overrides: Partial<AnalyticsMetrics> = {}): AnalyticsMetrics => ({ ...emptyAnalyticsMetrics(), ...overrides });

const day = (date: string, overrides: Partial<DailyPoint> = {}): DailyPoint => ({
  date, scans: 0, cameraScans: 0, manualScans: 0, quantityOperations: 0, unitsAdded: 0, unitsRemoved: 0, netUnits: 0, actions: 0, ...overrides,
});

const CHARTS: AnalyticsCharts = {
  scansPerUser: [
    { userId: 'u-alice', username: 'alice', displayName: 'Alice Cohen', scans: 5 },
    { userId: 'u-bob', username: 'bob', displayName: 'Bob Levi', scans: 3 },
  ],
  daily: [day('2026-03-10', { scans: 5, unitsAdded: 25, unitsRemoved: 5, netUnits: 20, actions: 12 }), day('2026-03-11', { scans: 3, unitsAdded: 12, netUnits: 12, actions: 8 })],
  hourOfDay: Array.from({ length: 24 }, (_, hour) => ({ hour, scans: hour === 10 ? 5 : 0, actions: hour === 10 ? 12 : 0 })),
  actions: [{ action: 'BARCODE_SCAN', count: 8 }, { action: 'QTY_ADD', count: 4 }],
  categories: [{ category: 'PRODUCTS', count: 8 }, { category: 'QUANTITY', count: 4 }],
  heatmap: [{ weekday: 2, hour: 10, actions: 12 }],
};

const ALICE_ROW: UserComparisonRow = {
  user: { id: 'u-alice', username: 'alice', displayName: 'Alice Cohen', isActive: true },
  metrics: metrics({ scans: 5, productsHandled: 4, unitsAdded: 25, unitsRemoved: 5, netUnits: 20, corrections: 1, priceChanges: 1, productsCreated: 1, totalActions: 20, avgScansPerHour: 1.25, lastActivityAt: '2026-03-10T22:30:00.000Z' }),
};
const BOB_ROW: UserComparisonRow = {
  user: { id: 'u-bob', username: 'bob', displayName: 'Bob Levi', isActive: true },
  metrics: metrics({ scans: 3, productsHandled: 2, unitsAdded: 12, totalActions: 8, avgScansPerHour: 1.5, lastActivityAt: '2026-03-11T10:00:00.000Z' }),
};

const KPIS: AnalyticsKpisResponse = {
  range: RANGE,
  users: { registered: 3, activeAccounts: 2, withActivity: 2 },
  metrics: metrics({ scans: 8, cameraScans: 5, manualScans: 3, quantityOperations: 6, unitsAdded: 37, unitsRemoved: 5, netUnits: 32, productsHandled: 4, productsCreated: 1, corrections: 1, priceChanges: 2, totalActions: 28, totalEvents: 31, activeHours: 6, avgScansPerHour: 1.33, lastActivityAt: '2026-03-11T10:00:00.000Z' }),
  inventory: { countSessionId: 's1', countSessionName: 'March count', status: 'ACTIVE', products: 4, units: 22, valueAgorot: 123450 },
};

const ENTRIES: TimelineEntry[] = [
  { id: 'e2', operationId: 'op2', at: '2026-03-10T08:00:05.000Z', localDate: '2026-03-10', localTime: '10:00:05', action: 'QTY_ADD', method: 'CAMERA', countSessionId: 's1', countSessionName: 'March count', productId: 'p1', productName: 'Olive Oil', barcode: '7290000000011', qtyBefore: 0, qtyDelta: 20, qtyAfter: 20, unitsPerScan: null, priceBeforeAgorot: null, priceAfterAgorot: null, reason: null, targetUserName: null, reportName: null, previousName: null, newName: null },
  { id: 'e1', operationId: 'op1', at: '2026-03-10T08:00:00.000Z', localDate: '2026-03-10', localTime: '10:00:00', action: 'BARCODE_SCAN', method: 'CAMERA', countSessionId: 's1', countSessionName: 'March count', productId: 'p1', productName: null, barcode: '7290000000011', qtyBefore: null, qtyDelta: null, qtyAfter: null, unitsPerScan: null, priceBeforeAgorot: null, priceAfterAgorot: null, reason: null, targetUserName: null, reportName: null, previousName: null, newName: null },
];

/** The analytics + users + sessions endpoints the dashboard reads. */
function analyticsApi(call: Call): Response | undefined {
  switch (call.path) {
    case '/api/analytics/kpis':
      return json(200, KPIS);
    case '/api/analytics/charts':
      return json(200, { range: RANGE, charts: CHARTS });
    case '/api/analytics/users':
      return json(200, { range: RANGE, rows: [ALICE_ROW, BOB_ROW] });
    case '/api/analytics/users/u-alice':
      return json(200, {
        range: RANGE,
        user: { ...ALICE_ROW.user, role: 'ADMIN', createdAt: '2026-03-01T08:00:00.000Z', lastLoginAt: null },
        metrics: ALICE_ROW.metrics,
        charts: { ...CHARTS, scansPerUser: [CHARTS.scansPerUser[0]!] },
      });
    case '/api/analytics/users/u-alice/timeline':
      return json(200, { range: RANGE, user: ALICE_ROW.user, items: ENTRIES, total: 2, page: 1, pageSize: 25 });
    case '/api/users':
      return json(200, { users: [makeUser(), makeUser({ id: 'u-dana', username: 'dana', displayName: 'Dana Levi' })] });
    case '/api/count-sessions':
      return json(200, { items: [{ id: 's1', name: 'March count' }], total: 1, page: 1, pageSize: 200 });
    default:
      if (call.path.startsWith('/api/analytics/exports/')) {
        return new Response(new Blob(['xlsx']), {
          status: 200,
          headers: { 'Content-Disposition': `attachment; filename="stockcounter-${call.path.split('/').pop()}-2026-03-11.xlsx"` },
        });
      }
      return undefined;
  }
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ENV: ChartEnv = { dark: false, rtl: false, locale: 'en' };

describe('filter (URL state)', () => {
  it('defaults to the last 7 days and round-trips every part through the URL', () => {
    expect(parseFilter(new URLSearchParams())).toEqual({ mode: 'last7', filter: expect.objectContaining({ preset: 'last7' }) });

    const parsed = parseFilter(new URLSearchParams('preset=yesterday&userId=u1&countSessionId=s1&action=QTY_ADD,NOT_REAL,BARCODE_SCAN&barcode=7290000000011'));
    expect(parsed.mode).toBe('yesterday');
    expect(parsed.filter).toMatchObject({ preset: 'yesterday', userId: 'u1', countSessionId: 's1', action: ['QTY_ADD', 'BARCODE_SCAN'], barcode: '7290000000011' });
    expect(toParams(parsed).toString()).toBe('preset=yesterday&userId=u1&countSessionId=s1&action=QTY_ADD%2CBARCODE_SCAN&barcode=7290000000011');
    expect(filterToQuery(parsed.filter)).toEqual({ preset: 'yesterday', userId: 'u1', countSessionId: 's1', action: 'QTY_ADD,BARCODE_SCAN', barcode: '7290000000011' });
  });

  it('a custom range wins over a preset, bad dates are ignored, and "all" means no date limit', () => {
    const custom = parseFilter(new URLSearchParams('preset=today&from=2026-03-01&to=2026-03-05'));
    expect(custom.mode).toBe('custom');
    expect(filterToQuery(custom.filter)).toEqual({ from: '2026-03-01', to: '2026-03-05' });
    expect(parseFilter(new URLSearchParams('from=2026-02-30')).mode).toBe('last7');
    const all = parseFilter(new URLSearchParams('preset=all'));
    expect(all.mode).toBe('all');
    expect(filterToQuery(all.filter)).toEqual({});
    expect(toParams(all).toString()).toBe('preset=all');
  });

  it('has day helpers in Israel time', () => {
    expect(todayKey(new Date('2026-03-10T22:30:00Z'))).toBe('2026-03-11'); // 00:30 in Israel
    expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28');
  });
});

describe('chart options (dark / light and RTL aware)', () => {
  it('draws the bar of scans per user from the right in Hebrew and from the left in English', () => {
    const ltr = scansPerUserOption(CHARTS.scansPerUser, ENV, { scans: 'Scans' }) as Record<string, any>;
    const rtl = scansPerUserOption(CHARTS.scansPerUser, { ...ENV, rtl: true, locale: 'he' }, { scans: 'סריקות' }) as Record<string, any>;
    expect(ltr.xAxis.inverse).toBe(false);
    expect(ltr.yAxis.position).toBe('left');
    expect(rtl.xAxis.inverse).toBe(true);
    expect(rtl.yAxis.position).toBe('right');
    expect(rtl.tooltip.extraCssText).toContain('direction: rtl');
    expect(ltr.yAxis.data).toEqual(['Alice Cohen', 'Bob Levi']);
    expect(ltr.series[0].data).toEqual([5, 3]);
  });

  it('uses readable colours in both themes', () => {
    const light = dailyScansOption(CHARTS.daily, ENV, { scans: 'Scans', actions: 'Actions' }) as Record<string, any>;
    const dark = dailyScansOption(CHARTS.daily, { ...ENV, dark: true }, { scans: 'Scans', actions: 'Actions' }) as Record<string, any>;
    expect(light.textStyle.color).not.toBe(dark.textStyle.color);
    expect(light.tooltip.backgroundColor).not.toBe(dark.tooltip.backgroundColor);
    expect(light.aria.enabled).toBe(false); // the translated aria-label of the wrapper must stay the accessible name
    expect(light.series.map((s: { name: string }) => s.name)).toEqual(['Scans', 'Actions']);
    expect(light.xAxis.data).toEqual(CHARTS.daily.map((d) => formatDay(d.date, 'en')));
  });

  it('stacks units added above the line and removed below it (the tooltip shows both as positive)', () => {
    const option = unitsStackedOption(CHARTS.daily, ENV, { added: 'Added', removed: 'Removed' }) as Record<string, any>;
    expect(option.series[0].data).toEqual([25, 12]);
    expect(option.series[1].data).toEqual([-5, -0]);
    expect(option.series.every((s: { stack: string }) => s.stack === 'units')).toBe(true);
    expect(option.tooltip.valueFormatter(-5)).toBe('5');
  });

  it('maps the heatmap to [hour, weekday, actions] with weekdays Sunday-first and the scale to the busiest slot', () => {
    const option = heatmapOption([{ weekday: 2, hour: 10, actions: 12 }, { weekday: 3, hour: 0, actions: 4 }], ENV, { actions: 'Actions' }) as Record<string, any>;
    expect(option.series[0].data).toEqual([[10, 2, 12], [0, 3, 4]]);
    expect(option.visualMap.max).toBe(12);
    expect(option.yAxis.data).toHaveLength(7);
    expect(option.yAxis.data[0]).toBe(weekdayName(0, 'en'));
    expect(option.yAxis.inverse).toBe(true); // Sunday at the top
    expect(option.xAxis.data).toHaveLength(24);
    expect(option.tooltip.formatter({ value: [10, 2, 12] })).toContain('10:00');
  });

  it('drops empty slices from the donut', () => {
    const option = donutOption([{ name: 'Scans', value: 8 }, { name: 'Nothing', value: 0 }], ENV) as Record<string, any>;
    expect(option.series[0].data).toEqual([{ name: 'Scans', value: 8 }]);
    expect(formatNumber(1234.5, 'en', 1)).toBe('1,234.5');
  });
});

/** All three dashboard queries must carry the same filter. */
async function expectAllQueries(api: ReturnType<typeof stubApi>, expected: Record<string, string | null>) {
  await waitFor(() => {
    for (const path of ['/api/analytics/kpis', '/api/analytics/charts', '/api/analytics/users']) {
      const query = api.last(path)?.query;
      expect(query, path).toBeTruthy();
      for (const [key, value] of Object.entries(expected)) expect(query?.get(key), `${path} ${key}`).toBe(value);
    }
  });
}

describe('analytics dashboard', () => {
  it('shows the KPI cards, the charts and the comparison table from the real endpoints', async () => {
    const api = stubApi(analyticsApi);
    renderApp('/analytics');
    expect(await screen.findByRole('heading', { name: 'Admin Analytics', level: 1 }, { timeout: 8000 })).toBeTruthy();
    const scans = await screen.findByTestId('kpi-scans');
    expect(within(scans).getByText('8')).toBeTruthy();
    expect(within(scans).getByText('5 camera · 3 manual')).toBeTruthy();
    expect(within(screen.getByTestId('kpi-unitsAdded')).getByText('37')).toBeTruthy();
    expect(within(screen.getByTestId('kpi-unitsRemoved')).getByText('Net 32')).toBeTruthy();
    expect(within(screen.getByTestId('kpi-inventoryValue')).getByText(/1,234\.50/)).toBeTruthy(); // 123450 agorot
    expect(within(screen.getByTestId('kpi-registeredUsers')).getByText('3')).toBeTruthy();

    // the five chart kinds + scans per hour, each fed by the response
    const charts = await screen.findAllByTestId('chart');
    expect(charts.map((c) => c.getAttribute('aria-label'))).toEqual([
      'Scans per user',
      'Daily scanning activity',
      'Units added vs removed',
      'Action types',
      'Activity by weekday and hour',
      'Scans per hour of the day',
    ]);
    expect(JSON.parse(charts[0]?.getAttribute('data-series') ?? '[]')[0].data).toEqual([5, 3]);
    expect(api.to('/api/analytics/kpis').length).toBeGreaterThan(0);
  });

  it('every query follows the filter: preset, custom range, user, session, actions and barcode', async () => {
    const api = stubApi(analyticsApi);
    const user = userEvent.setup();
    renderApp('/analytics');
    await screen.findByRole('heading', { name: 'Admin Analytics', level: 1 }, { timeout: 8000 });
    await expectAllQueries(api, { preset: 'last7', from: null, to: null, userId: null, countSessionId: null, action: null, barcode: null });

    await user.click(screen.getByRole('button', { name: 'Today' }));
    await expectAllQueries(api, { preset: 'today' });
    expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true');

    // custom range: the preset is replaced by from / to
    await user.click(screen.getByRole('button', { name: 'Custom range' }));
    fireEvent.change(await screen.findByLabelText('From'), { target: { value: '2026-03-01' } });
    await expectAllQueries(api, { preset: null, from: '2026-03-01' });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-03-05' } });
    await expectAllQueries(api, { preset: null, from: '2026-03-01', to: '2026-03-05' });

    await user.click(screen.getByRole('button', { name: 'Last 30 days' }));
    await expectAllQueries(api, { preset: 'last30', from: null, to: null });

    // user and session come from the server's lists
    await screen.findByRole('option', { name: /Dana Levi/ });
    await user.selectOptions(screen.getByLabelText('User'), 'u-dana');
    await expectAllQueries(api, { userId: 'u-dana', preset: 'last30' });
    await screen.findByRole('option', { name: 'March count' });
    await user.selectOptions(screen.getByLabelText('Inventory session'), 's1');
    await expectAllQueries(api, { countSessionId: 's1', userId: 'u-dana' });

    // action types: a sheet of checkboxes grouped by category
    await user.click(screen.getByRole('button', { name: 'All actions' }));
    const dialog = await screen.findByRole('dialog', { name: 'Action types' });
    await user.click(within(dialog).getByRole('checkbox', { name: 'Quantity added' }));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Barcode scan' }));
    await expectAllQueries(api, { action: 'QTY_ADD,BARCODE_SCAN' });
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Action types (2)' })).toBeTruthy();

    // the barcode applies on Enter
    await user.type(screen.getByLabelText('Product barcode'), '7290000000011{Enter}');
    await expectAllQueries(api, { barcode: '7290000000011' });

    // reset brings back the default and clears everything else (the default selection is already cached: no new request)
    await user.click(screen.getByRole('button', { name: 'Reset filters' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Last 7 days' }).getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByLabelText<HTMLSelectElement>('User').value).toBe('');
    expect(screen.getByLabelText<HTMLSelectElement>('Inventory session').value).toBe('');
    expect(screen.getByLabelText<HTMLInputElement>('Product barcode').value).toBe('');
    expect(screen.getByRole('button', { name: 'All actions' })).toBeTruthy();
  });

  it('"All time" sends no date at all', async () => {
    const api = stubApi(analyticsApi);
    const user = userEvent.setup();
    renderApp('/analytics?preset=last30');
    await screen.findByRole('heading', { name: 'Admin Analytics', level: 1 }, { timeout: 8000 });
    await user.click(screen.getByRole('button', { name: 'All time' }));
    await expectAllQueries(api, { preset: null, from: null, to: null });
  });

  it('the user table sorts, searches and opens a user page that keeps the filter', async () => {
    const api = stubApi(analyticsApi);
    const user = userEvent.setup();
    renderApp('/analytics?preset=last30&countSessionId=s1');
    const table = await screen.findByRole('table', undefined, { timeout: 8000 });
    const names = () => within(table).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[0]?.textContent ?? '');
    await waitFor(() => expect(names()).toHaveLength(2));
    expect(names()[0]).toContain('Alice Cohen'); // sorted by total actions, highest first
    await user.click(within(table).getByRole('button', { name: /Scans \/ hour/ }));
    expect(names()[0]).toContain('Alice Cohen'); // 1.25 < 1.5 ascending
    await user.click(within(table).getByRole('button', { name: 'Scans' }));
    expect(names()[0]).toContain('Bob Levi'); // 3 < 5 ascending
    await user.type(screen.getByRole('searchbox', { name: 'Search users' }), 'alice');
    expect(names()).toHaveLength(1);

    await user.click(within(table).getByText('Alice Cohen'));
    expect(await screen.findByRole('heading', { name: 'Alice Cohen', level: 1 })).toBeTruthy();
    // the user page asks for ITS user with the same filter, and the user is not part of the filter any more
    await waitFor(() => expect(api.last('/api/analytics/users/u-alice')).toBeTruthy());
    const query = api.last('/api/analytics/users/u-alice')!.query;
    expect([query.get('preset'), query.get('countSessionId'), query.get('userId')]).toEqual(['last30', 's1', null]);
  });

  it('is admin only', async () => {
    stubApi(analyticsApi, { role: 'COUNTER' });
    renderApp('/analytics');
    expect(await screen.findByRole('heading', { name: 'Not allowed' }, { timeout: 8000 })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Admin Analytics' })).toBeNull();
  });

  it('downloads an Excel report for the current filter and says so', async () => {
    const api = stubApi(analyticsApi);
    const user = userEvent.setup();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    renderApp('/analytics?preset=yesterday&userId=u-dana');
    await user.click(await screen.findByRole('button', { name: 'Audit log' }, { timeout: 8000 }));
    expect(await screen.findByText('Downloaded stockcounter-audit-log-2026-03-11.xlsx')).toBeTruthy();
    const query = api.last('/api/analytics/exports/audit-log')!.query;
    expect([query.get('preset'), query.get('userId'), query.get('lang')]).toEqual(['yesterday', 'u-dana', 'en']);
    expect(click).toHaveBeenCalled();
    click.mockRestore();
  });

  it('shows an export error in the user language', async () => {
    stubApi((call) =>
      call.path === '/api/analytics/exports/daily-scans'
        ? json(422, { error: { code: 'UNPROCESSABLE', message: 'Too many rows' } })
        : analyticsApi(call),
    );
    const user = userEvent.setup();
    renderApp('/analytics');
    await user.click(await screen.findByRole('button', { name: 'Daily scan statistics' }, { timeout: 8000 }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});

describe('user page', () => {
  it('shows the metrics, charts and a readable timeline, and exports this user', async () => {
    const api = stubApi(analyticsApi);
    const user = userEvent.setup();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    renderApp('/analytics/users/u-alice?preset=last30&countSessionId=s1&userId=u-ignored');
    expect(await screen.findByRole('heading', { name: 'Alice Cohen', level: 1 }, { timeout: 8000 })).toBeTruthy();
    expect(within(screen.getByTestId('kpi-scans')).getByText('5')).toBeTruthy();
    expect(within(screen.getByTestId('kpi-unitsRemoved')).getByText('Net 20')).toBeTruthy();
    expect(screen.getByTestId('kpi-sessions')).toBeTruthy();

    // the same filter as the dashboard; the path decides the user
    const detailQuery = api.last('/api/analytics/users/u-alice')!.query;
    expect([detailQuery.get('preset'), detailQuery.get('countSessionId'), detailQuery.get('userId')]).toEqual(['last30', 's1', null]);
    expect(screen.queryByLabelText('User')).toBeNull(); // no user drop-down on a user's page
    const back = screen.getByRole('link', { name: /All users/ });
    expect(back.getAttribute('href')).toBe('/analytics?preset=last30&countSessionId=s1');

    const timeline = await screen.findByTestId('timeline');
    expect(within(timeline).getByText('Increased quantity of “Olive Oil” by 20 (0 → 20)')).toBeTruthy();
    expect(within(timeline).getByText('Scanned 7290000000011')).toBeTruthy();
    expect(within(timeline).getAllByText('10:00')).toHaveLength(2);
    expect(api.last('/api/analytics/users/u-alice/timeline')!.query.get('order')).toBe('desc');
    await user.click(screen.getByRole('button', { name: 'Newest first' }));
    await waitFor(() => expect(api.last('/api/analytics/users/u-alice/timeline')!.query.get('order')).toBe('asc'));

    await user.click(screen.getByRole('button', { name: "This user's activity" }));
    expect(await screen.findByText(/Downloaded stockcounter-user-activity/)).toBeTruthy();
    const exportQuery = api.last('/api/analytics/exports/user-activity')!.query;
    expect([exportQuery.get('userId'), exportQuery.get('preset'), exportQuery.get('lang')]).toEqual(['u-alice', 'last30', 'en']);
    click.mockRestore();
  });

  it('a user without a page shows the error', async () => {
    stubApi((call) => (call.path === '/api/analytics/users/u-ghost' ? json(404, { error: { code: 'NOT_FOUND', message: 'User not found' } }) : analyticsApi(call)));
    renderApp('/analytics/users/u-ghost');
    expect(await screen.findByRole('alert', undefined, { timeout: 8000 })).toBeTruthy();
  });
});
