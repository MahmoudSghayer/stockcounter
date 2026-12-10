import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CatalogItemDto, NameSuggestion } from '@stockcounter/shared';
import CatalogPage from '../src/features/catalog/CatalogPage';
import ScannerPage from '../src/features/scanner/ScannerPage';
import i18n from '../src/i18n';
import { makeProduct, makeSession } from './helpers/factories';
import { apiError, renderScreen, reply, serverFor } from './helpers/harness';
import type { FakeServer } from './helpers/harness';

/**
 * Name autocomplete in the new-product form (the "+" button and the unknown-barcode step of Catalog mode and of the count
 * scanner use the same form): from two characters, debounced, up to eight suggestions with their source, a tap fills the
 * name and (only when still empty) the unit and the price. Matching across Hebrew, Arabic and Latin spellings is the
 * server's job (see apps/server/test/name-suggest.test.ts); here the typed text is passed through unchanged.
 */

vi.mock('../src/features/scanner/useScanLoop', () => ({ useScanLoop: vi.fn() }));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const BARCODE = '5901234123457';

const rambo: NameSuggestion = { source: 'CATALOG', match: 'PREFIX', name: 'Rambo chips', barcode: '7290000000035', unitLabel: '1/24', priceAgorot: 450 };
const ramboCount: NameSuggestion = { source: 'COUNT', match: 'SOUND', name: 'רמבו צ׳יפס גדול', barcode: '7290000000042', unitLabel: null, priceAgorot: 690 };
const ramboRef: NameSuggestion = { source: 'REFERENCE', match: 'SOUND', name: 'رامبو شيبس', barcode: '7290000000059', unitLabel: null, priceAgorot: 520, referenceSource: 'PRICE_FILE' };

function item(overrides: Partial<CatalogItemDto> = {}): CatalogItemDto {
  return {
    id: 'c1',
    barcode: BARCODE,
    name: 'Rambo chips',
    unitLabel: '1/24',
    priceAgorot: 450,
    internal: false,
    source: 'MANUAL',
    createdAt: '2026-12-10T08:00:00.000Z',
    createdByName: 'Dana',
    updatedAt: '2026-12-10T08:00:00.000Z',
    updatedByName: 'Dana',
    ...overrides,
  };
}

function server(suggestions: NameSuggestion[] = [rambo, ramboCount, ramboRef]): FakeServer {
  const s = serverFor('COUNTER');
  s.on('GET', '/api/count-sessions/active', { session: null });
  s.on('GET', '/api/catalog/summary', { total: 10, addedToday: 0, todayByUser: [] });
  s.on('GET', '/api/catalog/items', { items: [], total: 0, page: 1, pageSize: 25 });
  s.on('GET', '/api/catalog/suggest', { suggestions });
  return s;
}

const suggestCalls = (s: FakeServer): string[] => s.to('GET', '/api/catalog/suggest').map((call) => call.query.get('q') ?? '');

async function openPlus(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByTestId('catalog-add-button'));
  return screen.findByRole('dialog', { name: 'Add a product to the catalog' });
}

describe('typing a name in the "+" form', () => {
  it('waits for two characters and for the typist to pause: one request, with the text as typed', async () => {
    const s = server();
    renderScreen(<CatalogPage />, { route: '/catalog' });
    const dialog = await openPlus();
    const field = within(dialog).getByTestId('catalog-name');

    await userEvent.type(field, 'r');
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(suggestCalls(s)).toHaveLength(0); // one character: nothing is asked

    await userEvent.type(field, 'ambo');
    expect(await within(dialog).findByTestId('name-suggestions')).toBeTruthy();
    expect(suggestCalls(s)).toEqual(['rambo']); // typed quickly: ONE request for the final text, not one per letter
  });

  it.each(['rambo', 'ראמבו', 'רמבו', 'رامبو'])('"%s" is sent to the server unchanged (it finds the Hebrew, Arabic and Latin spellings)', async (typed) => {
    const s = server();
    renderScreen(<CatalogPage />, { route: '/catalog' });
    const dialog = await openPlus();
    await userEvent.type(within(dialog).getByTestId('catalog-name'), typed);
    await within(dialog).findByTestId('name-suggestions');
    expect(suggestCalls(s)).toEqual([typed]);
  });

  it('each suggestion shows its name, where it comes from, and its barcode, unit and price', async () => {
    server();
    renderScreen(<CatalogPage />, { route: '/catalog' });
    const dialog = await openPlus();
    await userEvent.type(within(dialog).getByTestId('catalog-name'), 'ram');
    const rows = await within(dialog).findAllByTestId('name-suggestion');
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.getAttribute('data-source'))).toEqual(['CATALOG', 'COUNT', 'REFERENCE']);
    expect(rows[0]?.textContent).toContain('Rambo chips');
    expect(rows[0]?.textContent).toContain('In our catalog');
    expect(rows[0]?.textContent).toContain('7290000000035');
    expect(rows[0]?.textContent).toContain('1/24');
    expect(rows[0]?.textContent).toContain('4.50');
    expect(rows[1]?.textContent).toContain('Earlier counts');
    expect(rows[2]?.textContent).toContain('Reference data');
    expect(within(dialog).getByRole('listbox', { name: 'Name suggestions' })).toBeTruthy();
  });

  it("a tap fills the name and, while still empty, the shop's own unit and price; the list closes; the barcode is never taken", async () => {
    server();
    renderScreen(<CatalogPage />, { route: '/catalog' });
    const dialog = await openPlus();
    await userEvent.type(within(dialog).getByTestId('catalog-name'), 'rambo');
    await userEvent.click((await within(dialog).findAllByTestId('name-suggestion'))[0] as HTMLElement);

    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-name').value).toBe('Rambo chips');
    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-price').value).toBe('4.50');
    expect(within(dialog).getByRole('button', { name: /^1\/24/ }).getAttribute('aria-pressed')).toBe('true');
    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-barcode').value).toBe('');
    expect(within(dialog).queryByTestId('name-suggestions')).toBeNull();
  });

  it('a REFERENCE price is only a hint under the box, never put in it', async () => {
    server([ramboRef]);
    renderScreen(<CatalogPage />, { route: '/catalog' });
    const dialog = await openPlus();
    await userEvent.type(within(dialog).getByTestId('catalog-name'), 'رامبو');
    await userEvent.click(await within(dialog).findByTestId('name-suggestion'));

    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-name').value).toBe('رامبو شيبس');
    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-price').value).toBe('');
    expect(within(dialog).getByText(/Price in the suggestion: .*5\.20.* \(a hint only/)).toBeTruthy();
  });

  it('a unit and a price the person already chose are not overwritten', async () => {
    server();
    renderScreen(<CatalogPage />, { route: '/catalog' });
    const dialog = await openPlus();
    await userEvent.click(within(dialog).getByRole('button', { name: /^1\/6/ }));
    await userEvent.type(within(dialog).getByTestId('catalog-price'), '9.9');
    await userEvent.type(within(dialog).getByTestId('catalog-name'), 'rambo');
    await userEvent.click((await within(dialog).findAllByTestId('name-suggestion'))[0] as HTMLElement);

    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-name').value).toBe('Rambo chips');
    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-price').value).toBe('9.9');
    expect(within(dialog).getByRole('button', { name: /^1\/6/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('the person can still edit the filled name, and the list comes back while typing', async () => {
    const s = server();
    renderScreen(<CatalogPage />, { route: '/catalog' });
    const dialog = await openPlus();
    await userEvent.type(within(dialog).getByTestId('catalog-name'), 'rambo');
    await userEvent.click((await within(dialog).findAllByTestId('name-suggestion'))[0] as HTMLElement);
    expect(within(dialog).queryByTestId('name-suggestions')).toBeNull();

    await userEvent.type(within(dialog).getByTestId('catalog-name'), ' XL');
    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-name').value).toBe('Rambo chips XL');
    await waitFor(() => expect(suggestCalls(s).at(-1)).toBe('Rambo chips XL')); // asked again for the edited text
    expect(await within(dialog).findByTestId('name-suggestions')).toBeTruthy();
  });

  it('a server error shows no list and never blocks typing or saving', async () => {
    const s = server();
    s.on('GET', '/api/catalog/suggest', apiError(500, 'INTERNAL', 'boom'));
    s.on('POST', '/api/catalog/items', () => reply(201, { item: item({ name: 'Rambo chips' }) }));
    renderScreen(<CatalogPage />, { route: '/catalog' });
    const dialog = await openPlus();
    await userEvent.type(within(dialog).getByTestId('catalog-name'), 'rambo');
    await waitFor(() => expect(suggestCalls(s)).toHaveLength(1));
    expect(within(dialog).queryByTestId('name-suggestions')).toBeNull();

    await userEvent.click(within(dialog).getByRole('button', { name: /^1\/1/ }));
    await userEvent.type(within(dialog).getByTestId('catalog-price'), '4.5');
    await userEvent.click(within(dialog).getByTestId('catalog-save'));
    await waitFor(() => expect(s.to('POST', '/api/catalog/items')).toHaveLength(1));
  });
});

describe('the same autocomplete in the unknown-barcode form of Catalog mode', () => {
  it('a scanned unknown barcode: typing the name suggests, a tap fills it, the barcode stays the scanned one', async () => {
    const s = server();
    s.on('GET', '/api/catalog/lookup', { status: 'UNKNOWN', barcode: BARCODE, gtin: BARCODE, suggestions: [], referenceStatus: 'OK' });
    s.on('POST', '/api/catalog/items', (call) => reply(201, { item: item({ name: String(call.body?.name) }) }));
    renderScreen(<CatalogPage />, { route: '/catalog' });
    await screen.findByTestId('catalog-scan');

    const input = screen.getByTestId('scan-input');
    let typed = '';
    for (const ch of BARCODE) {
      fireEvent.keyDown(input, { key: ch });
      typed += ch;
      fireEvent.change(input, { target: { value: typed } });
    }
    fireEvent.keyDown(input, { key: 'Enter' });

    const dialog = await screen.findByRole('dialog', { name: 'New product' });
    await userEvent.type(within(dialog).getByTestId('catalog-name'), 'רמבו');
    await userEvent.click((await within(dialog).findAllByTestId('name-suggestion'))[0] as HTMLElement);
    await userEvent.click(within(dialog).getByTestId('catalog-save'));

    await waitFor(() => expect(s.to('POST', '/api/catalog/items')).toHaveLength(1));
    expect(s.last('POST', '/api/catalog/items')?.body).toMatchObject({ barcode: BARCODE, name: 'Rambo chips', unitLabel: '1/24', priceAgorot: 450, source: 'SCAN' });
  });
});

describe('the same autocomplete in the unknown-barcode step of the count scanner', () => {
  it('a scanned unknown barcode while a count is ACTIVE opens the SAME form; saving puts the product in the count and opens the quantity panel', async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    const s = server();
    s.on('GET', '/api/count-sessions/active', { session: makeSession() });
    s.on('POST', '/api/scan', { status: 'UNKNOWN', barcode: BARCODE, gtin: BARCODE, eventId: 'e1', suggestions: { history: null, reference: [], referenceStatus: 'OK' } });
    const created = makeProduct({ id: 'p9', name: 'Rambo chips', primaryBarcode: BARCODE, quantity: 0, valueAgorot: 0, unitLabel: '1/24', unitPriceAgorot: 450, barcodes: [{ id: 'b9', barcode: BARCODE, unitsPerScan: 1, label: null }] });
    s.on('POST', '/api/catalog/items', () => reply(201, { item: item(), product: created }));
    try {
      renderScreen(<ScannerPage />, { route: '/scanner' });

      await userEvent.type(await screen.findByLabelText('Barcode'), BARCODE);
      await userEvent.click(screen.getByRole('button', { name: 'Look up' }));

      const dialog = await screen.findByRole('dialog', { name: 'New product' });
      expect(within(dialog).getByText(/added to the active count and to the shop's catalog/)).toBeTruthy();
      await userEvent.type(within(dialog).getByTestId('catalog-name'), 'ramb');
      await userEvent.click((await within(dialog).findAllByTestId('name-suggestion'))[0] as HTMLElement);
      await userEvent.click(within(dialog).getByTestId('catalog-save'));

      await waitFor(() => expect(s.to('POST', '/api/catalog/items')).toHaveLength(1));
      expect(s.last('POST', '/api/catalog/items')?.body).toMatchObject({ barcode: BARCODE, name: 'Rambo chips', addToCount: true, source: 'SCAN' });
      expect(await screen.findByTestId('quick-panel')).toBeTruthy();
      expect(screen.getByRole('dialog', { name: 'Rambo chips' })).toBeTruthy();
    } finally {
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    }
  });
});
