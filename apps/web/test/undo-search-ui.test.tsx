import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NameSuggestion } from '@stockcounter/shared';
import { useActiveSession } from '../src/api/sessions';
import { catalogApi } from '../src/features/catalog/api';
import { useAuth } from '../src/features/auth/AuthContext';
import ScannerPage, { UNDO_WINDOW_MS } from '../src/features/scanner/ScannerPage';
import { scanApi } from '../src/features/scanner/api';
import i18n from '../src/i18n';
import { OfflineEngine } from '../src/offline/engine';
import { OfflineEngineContext } from '../src/offline/OfflineProvider';
import { createMemoryStore } from '../src/offline/store';
import { makeUser } from './helpers/factories';
import { FakeServer, makeProduct } from './helpers/fake-offline-server';

vi.mock('../src/api/sessions', () => ({ useActiveSession: vi.fn() }));
vi.mock('../src/features/scanner/useScanLoop', () => ({ useScanLoop: vi.fn() }));
vi.mock('../src/features/auth/AuthContext', () => ({ useAuth: vi.fn() }));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const UNIT = '5901234123457';
const RAMBO = '7290000000011';
const RAMBO_HE = '7290000000028';

const beer = () => makeProduct({ id: '1', name: 'Beer 330ml', quantity: 12, valueAgorot: 6000, primaryBarcode: UNIT, barcodes: [{ id: 'b1', barcode: UNIT, unitsPerScan: 1, label: null }] });
const rambo = () => makeProduct({ id: '2', name: 'Rambo chips', quantity: 3, valueAgorot: 1500, primaryBarcode: RAMBO, barcodes: [{ id: 'b2', barcode: RAMBO, unitsPerScan: 1, label: null }] });
const ramboHe = () => makeProduct({ id: '3', name: 'ראמבו וופל', quantity: 0, primaryBarcode: RAMBO_HE, unitLabel: '1/24', barcodes: [{ id: 'b3', barcode: RAMBO_HE, unitsPerScan: 1, label: null }] });

const fromCatalog: NameSuggestion = { source: 'CATALOG', match: 'SOUND', name: 'רמבו צ׳יפס גדול', barcode: '7290000000035', unitLabel: '1/24', priceAgorot: 450 };
const fromPast: NameSuggestion = { source: 'COUNT', match: 'SOUND', name: 'رامبو شيبس', barcode: '7290000000042', unitLabel: '1/6', priceAgorot: 690 };
const fromReference: NameSuggestion = { source: 'REFERENCE', match: 'SOUND', name: 'Rambo reference', barcode: '7290000000059', unitLabel: null, priceAgorot: 520, referenceSource: 'PRICE_FILE' };
/** The server also lists the product that is ALREADY in the count (earlier-count names include the active count): it belongs to the first group, once. */
const alreadyCounted: NameSuggestion = { source: 'COUNT', match: 'PREFIX', name: 'Rambo chips', barcode: RAMBO, unitLabel: '1/1', priceAgorot: 500 };

describe('scanner: undo the last count, and search by name', () => {
  let server: FakeServer;
  let engine: OfflineEngine;
  const engines: OfflineEngine[] = [];

  beforeEach(async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    vi.mocked(useActiveSession).mockReturnValue({ data: { id: 'sess-1', name: 'Count' }, isPending: false } as ReturnType<typeof useActiveSession>);
    vi.mocked(useAuth).mockReturnValue({ status: 'authenticated', user: makeUser('COUNTER', { id: 'u1' }), login: vi.fn(), logout: vi.fn(), savePreferences: vi.fn() });
    vi.spyOn(catalogApi, 'suggest').mockResolvedValue({ suggestions: [] });
    server = new FakeServer([beer(), rambo(), ramboHe()]);
    engine = new OfflineEngine({ store: createMemoryStore(), api: server.api, userId: 'u1' });
    engines.push(engine);
    await engine.start();
    await engine.refreshCache();
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const e of engines.splice(0)) {
      e.dispose();
      await e.idle();
    }
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    vi.restoreAllMocks();
    await i18n.changeLanguage('en');
  });

  const goOffline = (): void => {
    server.down = true;
    act(() => engine.reportReachable(false));
  };

  function renderPage() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <OfflineEngineContext.Provider value={engine}>
          <MemoryRouter>
            <ScannerPage />
          </MemoryRouter>
        </OfflineEngineContext.Provider>
      </QueryClientProvider>,
    );
  }

  /** 🔍, type the text and wait for the first result row of a group. */
  const search = async (text: string, user: ReturnType<typeof userEvent.setup> = userEvent.setup()): Promise<void> => {
    await user.click(screen.getByTestId('scanner-search-button'));
    await user.type(await screen.findByTestId('name-search-input'), text);
  };
  /** Search Beer, tap it: the quantity panel is open. */
  const openBeer = async (user: ReturnType<typeof userEvent.setup> = userEvent.setup()): Promise<void> => {
    await search('beer', user);
    await user.click(await screen.findByTestId('name-search-result-count'));
    await screen.findByTestId('quick-panel');
  };

  describe('undo', () => {
    it('after a +1 the banner has a big Undo button; Undo sends the exact opposite (new clientOpId, undoOf = the first) and shows "Undone" with the restored total', async () => {
      renderPage();
      await openBeer();
      await userEvent.click(screen.getByTestId('quick-plus-one'));

      const flash = await screen.findByTestId('add-flash');
      expect(flash.textContent).toContain('+1 · Beer 330ml · total 13');
      const undo = within(flash).getByTestId('undo-button');
      expect(undo.textContent).toContain('Undo');
      expect(server.quantity('1')).toBe(13);

      await userEvent.click(undo);
      await waitFor(() => expect(screen.getByTestId('add-flash').textContent).toContain('Undone · Beer 330ml · total 12'));
      expect(screen.queryByTestId('undo-button')).toBeNull(); // no "undo the undo"
      expect(server.quantity('1')).toBe(12);
      const [first, second] = server.requests;
      expect(second?.body).toMatchObject({ op: 'REMOVE', amount: 1, undoOf: first?.body.clientOpId });
      expect(second?.body.clientOpId).not.toBe(first?.body.clientOpId);
    });

    it('a custom number is undone with the same number', async () => {
      renderPage();
      await openBeer();
      await userEvent.type(screen.getByLabelText('Another amount'), '5');
      await userEvent.click(screen.getByTestId('quick-add'));
      await userEvent.click(await screen.findByTestId('undo-button'));
      await waitFor(() => expect(server.quantity('1')).toBe(12));
      expect(server.requests[1]?.body).toMatchObject({ op: 'REMOVE', amount: 5 });
    });

    it('the Undo button stays for 10 seconds and then the banner clears itself', async () => {
      expect(UNDO_WINDOW_MS).toBe(10_000);
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderPage();
      await openBeer(user);
      await user.click(screen.getByTestId('quick-plus-one'));
      await screen.findByTestId('undo-button');

      act(() => {
        vi.advanceTimersByTime(9_000);
      });
      expect(screen.queryByTestId('undo-button')).not.toBeNull(); // the old 3.5 s flash would be gone by now
      act(() => {
        vi.advanceTimersByTime(1_500);
      });
      expect(screen.queryByTestId('add-flash')).toBeNull();
      expect(screen.queryByTestId('undo-button')).toBeNull();
      expect(server.quantity('1')).toBe(13); // nothing was undone
    });

    it('the next scan, and the next action (search, "+"), end the Undo window at once', async () => {
      vi.spyOn(scanApi, 'scan').mockResolvedValue({ status: 'UNKNOWN', barcode: '4006381333931', gtin: '4006381333931', eventId: 'e1', suggestions: { history: null, reference: [], referenceStatus: 'OK' } } as never);
      renderPage();
      await openBeer();
      await userEvent.click(screen.getByTestId('quick-plus-one'));
      await screen.findByTestId('undo-button');

      await userEvent.type(screen.getByLabelText('Barcode'), '4006381333931');
      await userEvent.click(screen.getByRole('button', { name: 'Look up' }));
      await waitFor(() => expect(screen.queryByTestId('undo-button')).toBeNull());
      expect(server.requests).toHaveLength(1); // only the count itself

      // the same with the search button
      await userEvent.keyboard('{Escape}');
      await openBeer();
      await userEvent.click(screen.getByTestId('quick-plus-one'));
      await screen.findByTestId('undo-button');
      await userEvent.click(screen.getByTestId('scanner-search-button'));
      expect(screen.queryByTestId('undo-button')).toBeNull();
    });

    it('SET (More options) has no Undo: it has its own flow', async () => {
      renderPage();
      await openBeer();
      await userEvent.click(screen.getByRole('button', { name: 'More options' }));
      await userEvent.click(screen.getByRole('button', { name: 'Set counted quantity' }));
      const input = screen.getByLabelText('The right quantity (units)');
      await userEvent.clear(input);
      await userEvent.type(input, '20');
      await userEvent.click(screen.getByRole('button', { name: 'Set to 20' }));

      const flash = await screen.findByTestId('add-flash');
      expect(flash.textContent).toContain('total 20');
      expect(within(flash).queryByTestId('undo-button')).toBeNull();
    });

    it('somebody else changed the quantity so the reversal would go below zero: a clear message, nothing is done', async () => {
      renderPage();
      await openBeer();
      await userEvent.click(screen.getByTestId('quick-plus-one')); // 12 -> 13
      const undo = await screen.findByTestId('undo-button');
      server.products.set('1', { ...server.products.get('1')!, quantity: 0 }); // another worker took everything out meanwhile

      await userEvent.click(undo);
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('Cannot undo');
      expect(alert.textContent).toContain('Nothing was changed');
      expect(server.quantity('1')).toBe(0);
    });

    it('offline, the count is still waiting on the phone: Undo removes it from the queue (nothing is ever sent) and says Undone with the restored total', async () => {
      renderPage();
      goOffline();
      await openBeer();
      await userEvent.click(screen.getByTestId('quick-plus-one'));
      const flash = await screen.findByTestId('add-flash');
      expect(flash.textContent).toContain('total 13 (waiting to send)');
      expect(engine.getSnapshot().ops).toHaveLength(1);

      await userEvent.click(within(flash).getByTestId('undo-button'));
      await waitFor(() => expect(screen.getByTestId('add-flash').textContent).toContain('Undone · Beer 330ml · total 12'));
      expect(engine.getSnapshot().ops).toHaveLength(0);
      expect(server.requests).toHaveLength(0);
    });

    it('offline, after the count was already sent: the opposite count is queued ("waiting to be sent") and goes out later', async () => {
      renderPage();
      await openBeer();
      await userEvent.click(screen.getByTestId('quick-plus-one')); // online: sent at once
      const undo = await screen.findByTestId('undo-button');
      expect(server.quantity('1')).toBe(13);

      goOffline();
      await userEvent.click(undo);
      await waitFor(() => expect(screen.getByTestId('add-flash').textContent).toContain('Undone · Beer 330ml · total 12 (waiting to be sent)'));
      expect(engine.getSnapshot().ops).toHaveLength(1);
      expect(engine.getSnapshot().ops[0]).toMatchObject({ delta: -1, body: { op: 'REMOVE', amount: 1 } });
      server.down = false;
      await act(async () => {
        await engine.checkNow();
        await engine.flush();
      });
      expect(server.quantity('1')).toBe(12);
    });
  });

  describe('search by name', () => {
    it('Hebrew, Arabic and Latin spellings find each other; the order is: the active count, then the catalog, then earlier counts; reference data is left out', async () => {
      vi.mocked(catalogApi.suggest).mockResolvedValue({ suggestions: [fromReference, fromPast, alreadyCounted, fromCatalog] });
      renderPage();
      await search('rambo');

      await screen.findByTestId('name-search-past');
      const rows = screen.getAllByTestId(/^name-search-result-/).map((row) => [row.getAttribute('data-testid'), row.textContent ?? '']);
      expect(rows.map(([kind]) => kind)).toEqual(['name-search-result-count', 'name-search-result-count', 'name-search-result-catalog', 'name-search-result-past']);
      // the active count: the same spelling first, then the Hebrew product that sounds the same; the already-counted barcode only once
      expect(rows[0]?.[1]).toContain('Rambo chips');
      expect(rows[0]?.[1]).toContain('Counted: 3');
      expect(rows[0]?.[1]).toContain(RAMBO);
      expect(rows[1]?.[1]).toContain('ראמבו וופל');
      expect(rows[1]?.[1]).toContain('Unit 1/24');
      expect(rows[2]?.[1]).toContain('רמבו צ׳יפס גדול');
      expect(rows[2]?.[1]).toContain('Unit 1/24');
      expect(rows[2]?.[1]).toContain('7290000000035');
      expect(rows[2]?.[1]).toContain('Not in the count yet');
      expect(rows[3]?.[1]).toContain('رامبو شيبس');
      expect(screen.queryByText('Rambo reference')).toBeNull();
      expect(vi.mocked(catalogApi.suggest)).toHaveBeenCalledWith('rambo');
    });

    it('typing in Arabic or Hebrew finds the Latin product of the count', async () => {
      renderPage();
      await search('رامبو');
      const rows = await screen.findAllByTestId('name-search-result-count');
      expect(rows.map((row) => row.textContent).join('|')).toContain('Rambo chips');
    });

    it('nothing found: says so; one letter: asks for two', async () => {
      renderPage();
      await search('q');
      expect(screen.getByText('Type at least two letters.')).toBeTruthy();
      await userEvent.type(screen.getByTestId('name-search-input'), 'zzzz');
      expect(await screen.findByTestId('name-search-none')).toBeTruthy();
    });

    it('tapping a product of the count opens the quantity panel, as after a scan, and +1 counts it', async () => {
      renderPage();
      await search('rambo');
      await userEvent.click((await screen.findAllByTestId('name-search-result-count'))[0] as HTMLElement);

      expect(await screen.findByTestId('quick-panel')).toBeTruthy();
      expect(screen.queryByTestId('name-search')).toBeNull(); // the search sheet is closed
      expect(screen.getByRole('dialog', { name: 'Rambo chips' })).toBeTruthy();
      await userEvent.click(screen.getByTestId('quick-plus-one'));
      await waitFor(() => expect(server.quantity('2')).toBe(4));
    });

    it.each([
      ['catalog', 'name-search-result-catalog', fromCatalog, 'The details come from the shop\'s catalog'],
      ['earlier count', 'name-search-result-past', fromPast, 'The details come from an earlier count'],
    ])('tapping a product that is only in the %s opens the shared new-product form prefilled; confirming adds it to the count and opens the quantity panel', async (_label, testId, suggestion, note) => {
      vi.mocked(catalogApi.suggest).mockResolvedValue({ suggestions: [fromCatalog, fromPast] });
      const created = makeProduct({
        id: '9',
        name: suggestion.name,
        quantity: 0,
        primaryBarcode: suggestion.barcode ?? '',
        unitLabel: suggestion.unitLabel,
        unitPriceAgorot: suggestion.priceAgorot ?? 0,
        barcodes: [{ id: 'b9', barcode: suggestion.barcode ?? '', unitsPerScan: 1, label: null }],
      });
      const create = vi.spyOn(catalogApi, 'create').mockResolvedValue({
        item: { id: 'c1', barcode: suggestion.barcode ?? '', name: suggestion.name, unitLabel: suggestion.unitLabel, priceAgorot: suggestion.priceAgorot, internal: false, source: 'MANUAL', createdAt: '', createdByName: 'Dana', updatedAt: '', updatedByName: 'Dana' },
        product: created,
      });
      renderPage();
      await search('rambo');
      await userEvent.click(await screen.findByTestId(testId));

      const dialog = await screen.findByRole('dialog', { name: 'Add a product to the count' });
      expect(within(dialog).getByTestId('search-prefill-note').textContent).toContain(note);
      expect((within(dialog).getByTestId<HTMLInputElement>('catalog-name')).value).toBe(suggestion.name);
      expect((within(dialog).getByTestId<HTMLInputElement>('catalog-barcode')).value).toBe(suggestion.barcode);
      expect((within(dialog).getByTestId<HTMLInputElement>('catalog-price')).value).toBe(((suggestion.priceAgorot ?? 0) / 100).toFixed(2));
      expect(within(dialog).getByRole('button', { name: suggestion.unitLabel ?? '' }).getAttribute('aria-pressed')).toBe('true');

      await userEvent.click(within(dialog).getByTestId('catalog-save'));
      await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
      expect(create.mock.calls[0]?.[0]).toMatchObject({ barcode: suggestion.barcode, name: suggestion.name, unitLabel: suggestion.unitLabel, priceAgorot: suggestion.priceAgorot, addToCount: true });
      expect(await screen.findByTestId('quick-panel')).toBeTruthy();
      expect(screen.getByRole('dialog', { name: suggestion.name })).toBeTruthy();
    });

    it('offline: only the products of the active count (the phone copy) are searched, with a note, and the server is not asked', async () => {
      vi.mocked(catalogApi.suggest).mockResolvedValue({ suggestions: [fromCatalog, fromPast] });
      renderPage();
      goOffline();
      await search('rambo');

      expect(screen.getByTestId('name-search-offline')).toBeTruthy();
      expect((await screen.findAllByTestId('name-search-result-count')).length).toBe(2);
      expect(screen.queryByTestId('name-search-result-catalog')).toBeNull();
      expect(screen.queryByTestId('name-search-result-past')).toBeNull();
      expect(vi.mocked(catalogApi.suggest)).not.toHaveBeenCalled();

      await userEvent.click(screen.getAllByTestId('name-search-result-count')[0] as HTMLElement);
      expect(await screen.findByTestId('quick-panel')).toBeTruthy(); // counting offline works from a search result too
      expect(screen.getByTestId('offline-banner')).toBeTruthy();
    });

    it('gun mode: the barcode field lets go of the focus while the search is open, takes it back when it closes, and a barcode typed by a gun (digits + Enter) is looked up as a scan', async () => {
      const scan = vi.spyOn(scanApi, 'scan').mockResolvedValue({ status: 'FOUND', barcode: UNIT, product: beer(), unitsPerScan: 1, matchedBarcode: UNIT } as never);
      renderPage();
      const barcodeField = screen.getByTestId('scan-input');
      await waitFor(() => expect(document.activeElement).toBe(barcodeField));

      await userEvent.click(screen.getByTestId('scanner-search-button'));
      const box = await screen.findByTestId('name-search-input');
      await waitFor(() => expect(document.activeElement).toBe(box)); // the search box has the keyboard, not the page's field
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByTestId('name-search')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(barcodeField));

      await userEvent.click(screen.getByTestId('scanner-search-button'));
      await userEvent.type(await screen.findByTestId('name-search-input'), `${UNIT}{Enter}`);
      await waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
      expect(scan.mock.calls[0]?.[0]).toMatchObject({ barcode: UNIT, method: 'MANUAL' });
      expect(await screen.findByTestId('quick-panel')).toBeTruthy();
    });

    it('the Hebrew UI has the same buttons', async () => {
      await i18n.changeLanguage('he');
      renderPage();
      expect(screen.getByTestId('scanner-search-button').textContent).toContain('חיפוש לפי שם');
      await userEvent.click(screen.getByTestId('scanner-search-button'));
      expect(await screen.findByRole('dialog', { name: 'חיפוש מוצר לפי שם' })).toBeTruthy();
      await userEvent.type(screen.getByTestId('name-search-input'), 'רמבו');
      expect((await screen.findAllByTestId('name-search-result-count')).length).toBe(2);
    });
  });
});
