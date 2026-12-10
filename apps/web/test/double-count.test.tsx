import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { splitWorkerCounts } from '@stockcounter/shared';
import type { DoubleCountItem, DoubleCountsResponse, WorkerCountDto } from '@stockcounter/shared';
import { useActiveSession } from '../src/api/sessions';
import { QuantityActionSheet } from '../src/components/QuantityActionSheet';
import ScannerPage from '../src/features/scanner/ScannerPage';
import { scanApi } from '../src/features/scanner/api';
import { DoubleCountsSection, sortDoubleCounts } from '../src/features/sessions/DoubleCountsSection';
import SessionDetailPage from '../src/features/sessions/SessionDetailPage';
import i18n from '../src/i18n';
import { OfflineEngine } from '../src/offline/engine';
import { OfflineEngineContext } from '../src/offline/OfflineProvider';
import { createMemoryStore } from '../src/offline/store';
import { FakeServer as OfflineServer, makeProduct } from './helpers/fake-offline-server';
import { makeProduct as makeFullProduct, makeSession } from './helpers/factories';
import { renderScreen, serverFor } from './helpers/harness';

vi.mock('../src/api/sessions', () => ({ useActiveSession: vi.fn() }));
vi.mock('../src/features/scanner/useScanLoop', () => ({ useScanLoop: vi.fn() }));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('en');
});

const worker = (userId: string, name: string, quantity: number, lastAt = '2026-12-09T10:00:00.000Z'): WorkerCountDto => ({ userId, name, quantity, lastAt });
const DANA = worker('u-dana', 'Dana Cohen', 24);
const YOSSI = worker('u-yossi', 'Yossi Levi', 12);
const ME = worker('u1', 'Me', 6);

describe('splitWorkerCounts', () => {
  it("separates the caller's own sum from the OTHER workers, biggest first, ignoring anyone with no positive count", () => {
    const split = splitWorkerCounts([YOSSI, ME, DANA, worker('u-neg', 'Corrector', -3), worker('u1', 'Me', 4)], 'u1');
    expect(split.mine).toBe(10);
    expect(split.others.map((o) => o.name)).toEqual(['Dana Cohen', 'Yossi Levi']);
  });

  it('is empty without data or without anybody else', () => {
    expect(splitWorkerCounts(undefined, 'u1')).toEqual({ mine: 0, others: [] });
    expect(splitWorkerCounts([ME], 'u1')).toEqual({ mine: 6, others: [] });
  });
});

describe('the double-count note in the scanner panel', () => {
  const product = makeProduct({ id: 'p1', name: 'Olive oil', quantity: 36 });
  const open = (note: Parameters<typeof QuantityActionSheet>[0]['workerNote'], extra: { pendingDelta?: number; submit?: ReturnType<typeof vi.fn> } = {}) => {
    const submit = extra.submit ?? vi.fn(() => Promise.resolve({ product: { ...product, quantity: 37 }, qtyDelta: 1, event: {} } as never));
    render(
      <QuantityActionSheet
        open
        quick
        product={product}
        workerNote={note}
        onClose={() => undefined}
        submit={submit as never}
        {...(extra.pendingDelta ? { queue: { offline: false, pendingDelta: extra.pendingDelta } } : {})}
      />,
    );
    return { submit };
  };

  it('names the one other worker and their count, and the own count apart from it', () => {
    open(splitWorkerCounts([DANA, ME], 'u1'));
    const note = screen.getByTestId('double-count-note');
    expect(note.textContent).toContain('Already counted by Dana Cohen: 24');
    expect(screen.getByTestId('double-count-mine').textContent).toBe('Yours so far: 6');
  });

  it('lists several workers, e.g. "Dana 24 · Yossi 12"', () => {
    open(splitWorkerCounts([worker('u-d', 'Dana', 24), worker('u-y', 'Yossi', 12), ME], 'u1'));
    expect(screen.getByTestId('double-count-note').textContent).toContain('Already counted by: Dana 24 · Yossi 12');
  });

  it('appears ONLY when another worker counted: not for nobody, not for the worker alone, not when it is unknown', () => {
    const none = render(<QuantityActionSheet open quick product={product} onClose={() => undefined} />);
    expect(screen.queryByTestId('double-count-note')).toBeNull(); // no data at all (offline without a copy): skipped
    none.unmount();
    const alone = render(<QuantityActionSheet open quick product={product} workerNote={splitWorkerCounts([ME], 'u1')} onClose={() => undefined} />);
    expect(screen.queryByTestId('double-count-note')).toBeNull(); // only my own count: no warning
    alone.unmount();
    render(<QuantityActionSheet open quick product={product} workerNote={splitWorkerCounts([], 'u1')} onClose={() => undefined} />);
    expect(screen.queryByTestId('double-count-note')).toBeNull();
  });

  it('never blocks: +1 is right there and sends the count', async () => {
    const { submit } = open(splitWorkerCounts([DANA, ME], 'u1'));
    const button = screen.getByTestId('quick-plus-one');
    expect((button as HTMLButtonElement).disabled).toBe(false);
    await userEvent.click(button);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]?.[1]).toMatchObject({ op: 'ADD', amount: 1 });
  });

  it("adds this phone's unsent counts to the own count", () => {
    open(splitWorkerCounts([DANA, ME], 'u1'), { pendingDelta: 3 });
    expect(screen.getByTestId('double-count-mine').textContent).toBe('Yours so far: 9');
  });

  it('speaks Hebrew', async () => {
    await i18n.changeLanguage('he');
    open(splitWorkerCounts([DANA, ME], 'u1'));
    expect(screen.getByTestId('double-count-note').textContent).toContain('כבר נספר ע״י Dana Cohen: 24');
    expect(screen.getByTestId('double-count-mine').textContent).toBe('שלך עד עכשיו: 6');
  });
});

describe('the double-count note on the scanner page', () => {
  const UNIT = '5901234123457';
  let server: OfflineServer;
  let engine: OfflineEngine;
  const beer = () => makeProduct({ id: '1', name: 'Beer 330ml', quantity: 36, valueAgorot: 18000, primaryBarcode: UNIT, barcodes: [{ id: 'b1', barcode: UNIT, unitsPerScan: 1, label: null }] });

  beforeEach(async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    vi.mocked(useActiveSession).mockReturnValue({ data: { id: 'sess-1', name: 'Count' }, isPending: false } as ReturnType<typeof useActiveSession>);
    server = new OfflineServer([beer()]);
    server.workerCounts = { '1': [DANA, YOSSI, ME] };
    engine = new OfflineEngine({ store: createMemoryStore(), api: server.api, userId: 'u1' });
    await engine.start();
    await engine.refreshCache();
  });
  afterEach(async () => {
    engine.dispose();
    await engine.idle();
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  });

  function renderPage(ui: ReactElement) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <OfflineEngineContext.Provider value={engine}>
          <MemoryRouter>{ui}</MemoryRouter>
        </OfflineEngineContext.Provider>
      </QueryClientProvider>,
    );
  }
  const lookUp = async (barcode: string): Promise<void> => {
    await userEvent.type(screen.getByLabelText('Barcode'), barcode);
    await userEvent.click(screen.getByRole('button', { name: 'Look up' }));
  };
  const found = (workerCounts?: WorkerCountDto[]) =>
    ({
      status: 'FOUND',
      barcode: UNIT,
      product: beer(),
      unitsPerScan: 1,
      matchedBarcode: UNIT,
      eventId: 'ev1',
      ...(workerCounts ? { workerCounts } : {}),
    }) as unknown as Awaited<ReturnType<typeof scanApi.scan>>;

  it("online: the server's answer shows who else counted it and the worker's own count", async () => {
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found([DANA, YOSSI, ME]));
    renderPage(<ScannerPage />);
    await lookUp(UNIT);
    const note = await screen.findByTestId('double-count-note');
    expect(note.textContent).toContain('Already counted by: Dana Cohen 24 · Yossi Levi 12');
    expect(screen.getByTestId('double-count-mine').textContent).toBe('Yours so far: 6');
  });

  it('online: nobody else counted it, so there is no note', async () => {
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found([ME]));
    renderPage(<ScannerPage />);
    await lookUp(UNIT);
    await screen.findByTestId('quick-panel');
    expect(screen.queryByTestId('double-count-note')).toBeNull();
  });

  it('an older server that sends no sums: no note and scanning works', async () => {
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found());
    renderPage(<ScannerPage />);
    await lookUp(UNIT);
    await screen.findByTestId('quick-panel');
    expect(screen.queryByTestId('double-count-note')).toBeNull();
  });

  it("offline: the phone's copy of the sums gives the note, and this phone's waiting counts are part of the own count", async () => {
    server.down = true;
    act(() => engine.reportReachable(false));
    renderPage(<ScannerPage />);
    await lookUp(UNIT);
    expect((await screen.findByTestId('double-count-note')).textContent).toContain('Dana Cohen 24 · Yossi Levi 12');
    expect(screen.getByTestId('double-count-mine').textContent).toBe('Yours so far: 6');
    await userEvent.click(screen.getByTestId('quick-plus-one')); // never blocked: kept on the phone
    await screen.findByTestId('add-flash');
    await waitFor(() => expect(screen.queryByTestId('quick-panel')).toBeNull());

    await lookUp(UNIT);
    await screen.findByTestId('double-count-note');
    expect(screen.getByTestId('double-count-mine').textContent).toBe('Yours so far: 7');
  });

  it('offline with a copy that has no sums (made before this feature): the note is skipped, scanning is not blocked', async () => {
    server.workerCounts = {};
    await engine.refreshCache();
    server.down = true;
    act(() => engine.reportReachable(false));
    renderPage(<ScannerPage />);
    await lookUp(UNIT);
    const panel = await screen.findByTestId('quick-panel');
    expect(screen.queryByTestId('double-count-note')).toBeNull();
    expect(within(panel).getByTestId<HTMLButtonElement>('quick-plus-one').disabled).toBe(false);
  });
});

describe('the admin list: counted by more than one worker', () => {
  const item = (overrides: Partial<DoubleCountItem> & { productId: string; name: string }): DoubleCountItem => ({
    barcode: '7290000000001',
    unitLabel: '1/1',
    workers: [DANA, YOSSI],
    total: 36,
    lastCountedAt: '2026-12-09T10:00:00.000Z',
    reviewed: false,
    reviewedByName: null,
    reviewedAt: null,
    ...overrides,
  });
  const olive = item({ productId: 'p1', name: 'Olive oil', lastCountedAt: '2026-12-09T10:00:00.000Z' });
  const rice = item({ productId: 'p2', name: 'Rice', workers: [worker('a', 'Ann', 100), worker('b', 'Ben', 5)], total: 105, lastCountedAt: '2026-12-09T12:30:00.000Z' });
  const beans = item({ productId: 'p3', name: 'Beans', total: 8, lastCountedAt: '2026-12-09T08:00:00.000Z' });

  it('sorts by name, total and last count time in both directions', () => {
    expect(sortDoubleCounts([olive, rice, beans], 'last', 'desc').map((i) => i.name)).toEqual(['Rice', 'Olive oil', 'Beans']);
    expect(sortDoubleCounts([olive, rice, beans], 'last', 'asc').map((i) => i.name)).toEqual(['Beans', 'Olive oil', 'Rice']);
    expect(sortDoubleCounts([olive, rice, beans], 'total', 'desc').map((i) => i.name)).toEqual(['Rice', 'Olive oil', 'Beans']);
    expect(sortDoubleCounts([olive, rice, beans], 'name', 'asc').map((i) => i.name)).toEqual(['Beans', 'Olive oil', 'Rice']);
  });

  function adminServer(initial: DoubleCountItem[]) {
    const server = serverFor('ADMIN');
    let items = initial;
    const body = (): DoubleCountsResponse => ({ items, pendingCount: items.filter((i) => !i.reviewed).length });
    server.on('GET', '/api/count-sessions/s1/double-counts', () => body());
    server.on('POST', '/api/count-sessions/s1/double-counts/p1/review', (call) => {
      const reviewed = call.body?.reviewed === true;
      items = items.map((i) => (i.productId === 'p1' ? { ...i, reviewed, reviewedByName: reviewed ? 'Admin' : null, reviewedAt: reviewed ? '2026-12-09T13:00:00.000Z' : null } : i));
      return { productId: 'p1', reviewed, replayed: false };
    });
    return server;
  }

  it("shows each product with every worker's quantity, the total, the last count time and a pending badge", async () => {
    adminServer([olive, rice]);
    renderScreen(<DoubleCountsSection sessionId="s1" />);
    const rows = await screen.findAllByTestId('double-count-row');
    expect(rows).toHaveLength(2);
    // newest count first: Rice (12:30) before Olive oil (10:00)
    expect(within(rows[0]!).getByText('Rice')).toBeTruthy();
    expect(within(rows[0]!).getAllByTestId('double-count-worker').map((w) => w.textContent)).toEqual(['Ann100', 'Ben5']);
    expect(within(rows[0]!).getByText('105')).toBeTruthy();
    expect(within(rows[1]!).getAllByTestId('double-count-worker').map((w) => w.textContent)).toEqual(['Dana Cohen24', 'Yossi Levi12']);
    expect(screen.getByTestId('double-count-pending').textContent).toBe('2');
    expect(screen.getByRole('heading', { name: 'Counted by more than one worker' })).toBeTruthy();
  });

  it('clicking a column header re-sorts the rows', async () => {
    adminServer([olive, rice, beans]);
    renderScreen(<DoubleCountsSection sessionId="s1" />);
    await screen.findAllByTestId('double-count-row');
    const names = () => screen.getAllByTestId('double-count-row').map((r) => r.querySelector('.font-semibold')?.textContent);
    await userEvent.click(screen.getByTestId('double-sort-name'));
    expect(names()).toEqual(['Beans', 'Olive oil', 'Rice']);
    await userEvent.click(screen.getByTestId('double-sort-name'));
    expect(names()).toEqual(['Rice', 'Olive oil', 'Beans']);
  });

  it('the reviewed toggle sends the audited action and flips the row and the badge; it can be undone', async () => {
    const server = adminServer([olive, rice]);
    renderScreen(<DoubleCountsSection sessionId="s1" />);
    const oliveRow = async () => (await screen.findAllByTestId('double-count-row')).find((r) => within(r).queryByText('Olive oil'))!;
    const path = '/api/count-sessions/s1/double-counts/p1/review';
    await userEvent.click(within(await oliveRow()).getByTestId('double-count-review'));
    await waitFor(() => expect(server.to('POST', path)).toHaveLength(1));
    expect(server.last('POST', path)?.body).toMatchObject({ reviewed: true });
    expect(typeof server.last('POST', path)?.body?.clientOpId).toBe('string');
    await waitFor(async () => expect(within(await oliveRow()).getByTestId('double-count-review').textContent).toContain('Reviewed ✓'));
    expect(screen.getByTestId('double-count-pending').textContent).toBe('1');

    await userEvent.click(within(await oliveRow()).getByTestId('double-count-review'));
    await waitFor(() => expect(server.last('POST', path)?.body).toMatchObject({ reviewed: false }));
    await waitFor(() => expect(screen.getByTestId('double-count-pending').textContent).toBe('2'));
  });

  it('says so when no product was counted by more than one worker', async () => {
    adminServer([]);
    renderScreen(<DoubleCountsSection sessionId="s1" />);
    expect(await screen.findByText('No product was counted by more than one worker.')).toBeTruthy();
    expect(screen.queryByTestId('double-count-pending')).toBeNull();
  });
});

describe('the session page', () => {
  const session = makeSession({ id: 's1', name: 'December count' });
  const server = (role: 'ADMIN' | 'COUNTER') => {
    const s = serverFor(role);
    s.on('GET', '/api/count-sessions/active', { session });
    s.on('GET', '/api/count-sessions/s1', { session });
    s.on('GET', '/api/products', { items: [makeFullProduct()], total: 1, page: 1, pageSize: 20 });
    s.on('GET', '/api/count-sessions/s1/double-counts', {
      items: [
        {
          productId: 'p1',
          name: 'Olive oil',
          barcode: '729',
          unitLabel: null,
          workers: [DANA, YOSSI],
          total: 36,
          lastCountedAt: '2026-12-09T10:00:00.000Z',
          reviewed: false,
          reviewedByName: null,
          reviewedAt: null,
        },
      ],
      pendingCount: 1,
    });
    return s;
  };

  it('an admin sees the section and a count badge in the page header', async () => {
    server('ADMIN');
    renderScreen(<SessionDetailPage />, { route: '/sessions/s1', path: '/sessions/:id' });
    expect(await screen.findByTestId('double-counts-section')).toBeTruthy();
    const badge = await screen.findByTestId('double-count-badge');
    expect(badge.textContent).toContain('Counted by more than one worker');
    expect(badge.textContent).toContain('1');
  });

  it('a worker sees neither, and the list is never even requested', async () => {
    const s = server('COUNTER');
    renderScreen(<SessionDetailPage />, { route: '/sessions/s1', path: '/sessions/:id' });
    await screen.findByRole('heading', { name: 'December count' });
    expect(screen.queryByTestId('double-counts-section')).toBeNull();
    expect(screen.queryByTestId('double-count-badge')).toBeNull();
    expect(s.to('GET', '/api/count-sessions/s1/double-counts')).toHaveLength(0);
  });
});
