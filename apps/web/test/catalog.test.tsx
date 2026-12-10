import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { REFERENCE_ATTRIBUTIONS } from '@stockcounter/shared';
import type { CatalogImportPreview, CatalogItemDto, ReferenceHit, Role, ScanUnknownResponse } from '@stockcounter/shared';
import CatalogPage from '../src/features/catalog/CatalogPage';
import ScannerPage from '../src/features/scanner/ScannerPage';
import { UnknownProductSheet } from '../src/features/scanner/UnknownProductSheet';
import i18n from '../src/i18n';
import { makeProduct, makeSession } from './helpers/factories';
import { apiError, renderScreen, reply, serverFor } from './helpers/harness';
import type { FakeServer } from './helpers/harness';

// The scan loop (ZXing/WASM) is covered by the browser run; here a barcode arrives the way a scanner gun types it.
vi.mock('../src/features/scanner/useScanLoop', () => ({ useScanLoop: vi.fn() }));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const BARCODE = '5901234123457';

function item(overrides: Partial<CatalogItemDto> = {}): CatalogItemDto {
  return {
    id: 'c1',
    barcode: '7290000000035',
    name: 'Olive Oil 1L',
    unitLabel: '1/1',
    priceAgorot: 3590,
    internal: false,
    source: 'SCAN',
    createdAt: '2026-12-10T08:00:00.000Z',
    createdByName: 'Dana Levi',
    updatedAt: '2026-12-10T08:00:00.000Z',
    updatedByName: 'Dana Levi',
    ...overrides,
  };
}

const hit: ReferenceHit = {
  gtin: BARCODE,
  source: 'OPEN_FOOD_FACTS',
  name: 'Tissues',
  brand: 'Kleenex',
  sizeText: '100 pcs',
  retailPriceAgorot: 1290,
  attribution: REFERENCE_ATTRIBUTIONS.OPEN_FOOD_FACTS,
  live: false,
};

function catalogServer(role: Role = 'COUNTER'): FakeServer {
  const server = serverFor(role);
  server.on('GET', '/api/count-sessions/active', { session: null });
  server.on('GET', '/api/catalog/summary', {
    total: 1234,
    addedToday: 7,
    todayByUser: [
      { userId: 'u1', displayName: 'Dana Levi', count: 5 },
      { userId: 'u2', displayName: 'Omar', count: 2 },
    ],
  });
  server.on('GET', '/api/catalog/items', { items: [item()], total: 1, page: 1, pageSize: 25 });
  return server;
}

/** What a barcode scanner in keyboard mode does: all the characters in the same instant, then Enter. */
function scannerRead(code: string): void {
  const input = screen.getByTestId('scan-input');
  let typed = '';
  for (const ch of code) {
    fireEvent.keyDown(input, { key: ch });
    typed += ch;
    fireEvent.change(input, { target: { value: typed } });
  }
  fireEvent.keyDown(input, { key: 'Enter' });
}

async function fillForm({ name, unit, price }: { name?: string; unit?: string; price?: string }): Promise<void> {
  const dialog = screen.getByRole('dialog');
  if (name !== undefined) {
    const field = within(dialog).getByTestId('catalog-name');
    await userEvent.clear(field);
    await userEvent.type(field, name);
  }
  // the default unit (1/1) also carries a "suggested" caption in its accessible name
  if (unit) await userEvent.click(within(dialog).getByRole('button', { name: new RegExp(`^${unit}`) }));
  if (price !== undefined) {
    const field = within(dialog).getByTestId('catalog-price');
    await userEvent.clear(field);
    await userEvent.type(field, price);
  }
}

describe('the Catalog page', () => {
  it('shows the progress ("N products in our catalog", how many were added today and by whom) and the tabs a worker may use', async () => {
    catalogServer('COUNTER');
    renderScreen(<CatalogPage />, { route: '/catalog' });

    expect((await screen.findByTestId('catalog-total')).textContent).toBe('1,234 products in our catalog');
    expect(screen.getByTestId('catalog-today').textContent).toBe('Added today: 7 · Dana Levi 5 · Omar 2');
    expect(screen.getByRole('tab', { name: 'Scan' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'List' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Import list' })).toBeNull(); // admins only
    expect(screen.getByTestId('catalog-add-button')).toBeTruthy(); // the "+" button
  });

  it('an admin also gets the Import tab; a worker who opens ?tab=import still lands on the scan tab', async () => {
    catalogServer('ADMIN');
    const admin = renderScreen(<CatalogPage />, { route: '/catalog?tab=import' });
    expect(await screen.findByTestId('import-idle')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Import list' }).getAttribute('aria-selected')).toBe('true');
    admin.unmount();

    catalogServer('COUNTER');
    renderScreen(<CatalogPage />, { route: '/catalog?tab=import' });
    expect(await screen.findByTestId('catalog-scan')).toBeTruthy();
    expect(screen.queryByTestId('import-idle')).toBeNull();
  });
});

describe('Catalog scan mode', () => {
  it('a barcode the catalog already knows: a quick green "already in the catalog", no form, nothing saved, ready for the next scan', async () => {
    const server = catalogServer();
    server.on('GET', '/api/catalog/lookup', { status: 'KNOWN', where: 'CATALOG', barcode: BARCODE, name: 'Olive Oil 1L', unitLabel: '1/1', priceAgorot: 3590, item: item() });
    renderScreen(<CatalogPage />, { route: '/catalog' });
    await screen.findByTestId('catalog-scan');

    scannerRead(BARCODE);
    const flash = await screen.findByTestId('catalog-flash');
    expect(flash.textContent).toContain('Already in the catalog: Olive Oil 1L');
    expect(flash.getAttribute('data-tone')).toBe('known');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(server.last('GET', '/api/catalog/lookup')?.query.get('barcode')).toBe(BARCODE);
    expect(server.to('POST', '/api/catalog/items')).toHaveLength(0);
    expect(server.calls.some((c) => c.path.startsWith('/api/scan') || c.path.includes('/quantity'))).toBe(false); // never a count
    expect(screen.getByTestId('scan-input')).toBeTruthy(); // the field is there for the next barcode
  });

  it("an unknown barcode: the quick-entry form opens with the suggested name; unit and price are the person's; save adds it and goes back to scanning", async () => {
    const server = catalogServer();
    server.on('GET', '/api/catalog/lookup', { status: 'UNKNOWN', barcode: BARCODE, gtin: BARCODE, suggestions: [hit], referenceStatus: 'OK' });
    server.on('POST', '/api/catalog/items', (call) => reply(201, { item: item({ barcode: BARCODE, name: String(call.body?.name), unitLabel: '1/6', priceAgorot: 1290 }) }));
    renderScreen(<CatalogPage />, { route: '/catalog' });
    await screen.findByTestId('catalog-scan');

    scannerRead(BARCODE);
    const dialog = await screen.findByRole('dialog', { name: 'New product' });
    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-name').value).toContain('Tissues'); // a suggestion, to be confirmed
    expect(within(dialog).getByTestId<HTMLInputElement>('catalog-price').value).toBe(''); // the shelf price is only a hint
    expect(within(dialog).getByText(/Shelf price \(a hint only\)/)).toBeTruthy();

    await fillForm({ unit: '1/6', price: '12.9' });
    await userEvent.click(within(dialog).getByTestId('catalog-save'));

    await waitFor(() => expect(server.to('POST', '/api/catalog/items')).toHaveLength(1));
    const body = server.last('POST', '/api/catalog/items')?.body;
    expect(body).toMatchObject({ barcode: BARCODE, unitLabel: '1/6', priceAgorot: 1290, source: 'SCAN', method: 'MANUAL' });
    expect(String(body?.name)).toContain('Tissues');
    expect(typeof body?.clientOpId).toBe('string');
    expect(body).not.toHaveProperty('addToCount', true);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await screen.findByTestId('catalog-flash')).textContent).toContain('Added to the catalog');
  });

  it('name, unit and price are all required: nothing is sent and each missing one is named', async () => {
    const server = catalogServer();
    server.on('GET', '/api/catalog/lookup', { status: 'UNKNOWN', barcode: BARCODE, gtin: BARCODE, suggestions: [], referenceStatus: 'OK' });
    renderScreen(<CatalogPage />, { route: '/catalog' });
    await screen.findByTestId('catalog-scan');

    scannerRead(BARCODE);
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByTestId('catalog-save'));

    expect(await within(dialog).findByText('Type the product name')).toBeTruthy();
    expect(within(dialog).getByText(/Choose a unit of measure/)).toBeTruthy();
    expect(within(dialog).getByText(/Type a valid price/)).toBeTruthy();
    expect(server.to('POST', '/api/catalog/items')).toHaveLength(0);

    await fillForm({ name: 'Sparkling water', unit: '1/24', price: '-3' });
    await userEvent.click(within(dialog).getByTestId('catalog-save'));
    expect(await within(dialog).findByText(/Type a valid price/)).toBeTruthy(); // a negative price is refused too
    expect(server.to('POST', '/api/catalog/items')).toHaveLength(0);
  });

  it('a barcode somebody else added a moment ago is treated as added (no error for the worker)', async () => {
    const server = catalogServer();
    server.on('GET', '/api/catalog/lookup', { status: 'UNKNOWN', barcode: BARCODE, gtin: BARCODE, suggestions: [], referenceStatus: 'OK' });
    server.on('POST', '/api/catalog/items', apiError(409, 'DUPLICATE_BARCODE', 'exists', { barcode: BARCODE, existing: item({ barcode: BARCODE, name: 'Olive Oil 1L' }), product: null }));
    renderScreen(<CatalogPage />, { route: '/catalog' });
    await screen.findByTestId('catalog-scan');

    scannerRead(BARCODE);
    await screen.findByRole('dialog');
    await fillForm({ name: 'Olive oil', unit: '1/1', price: '35.90' });
    await userEvent.click(screen.getByTestId('catalog-save'));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await screen.findByTestId('catalog-flash')).textContent).toContain('Olive Oil 1L');
  });
});

describe('the "+" button (manual add)', () => {
  it('on the Catalog page: no barcode needed (the server makes the internal code), the product goes to the catalog only', async () => {
    const server = catalogServer();
    server.on('POST', '/api/catalog/items', () => reply(201, { item: item({ barcode: 'SC-7KQ2MX', internal: true, name: 'Eggs tray', source: 'MANUAL' }) }));
    renderScreen(<CatalogPage />, { route: '/catalog' });

    await userEvent.click(await screen.findByTestId('catalog-add-button'));
    const dialog = await screen.findByRole('dialog', { name: 'Add a product to the catalog' });
    expect(within(dialog).getByText(/Leave it empty and the app makes an internal code/)).toBeTruthy();
    await fillForm({ name: 'Eggs tray', unit: '1/1', price: '24' });
    await userEvent.click(within(dialog).getByTestId('catalog-save'));

    await waitFor(() => expect(server.to('POST', '/api/catalog/items')).toHaveLength(1));
    const body = server.last('POST', '/api/catalog/items')?.body;
    expect(body).toMatchObject({ name: 'Eggs tray', unitLabel: '1/1', priceAgorot: 2400, addToCount: false, source: 'MANUAL' });
    expect(body).not.toHaveProperty('barcode');
    expect((await screen.findByTestId('catalog-added')).textContent).toContain('Eggs tray');
  });

  it('a barcode that already exists is not created twice: the existing item is shown', async () => {
    const server = catalogServer();
    server.on('POST', '/api/catalog/items', apiError(409, 'DUPLICATE_BARCODE', 'exists', { barcode: BARCODE, existing: item({ barcode: BARCODE, name: 'Olive Oil 1L' }), product: null }));
    renderScreen(<CatalogPage />, { route: '/catalog' });

    await userEvent.click(await screen.findByTestId('catalog-add-button'));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByTestId('catalog-barcode'), BARCODE);
    await fillForm({ name: 'Oil', unit: '1/1', price: '30' });
    await userEvent.click(within(dialog).getByTestId('catalog-save'));

    const duplicate = await within(dialog).findByTestId('catalog-duplicate');
    expect(duplicate.textContent).toContain('This barcode is already in the catalog');
    expect(duplicate.textContent).toContain('Olive Oil 1L');
  });

  it('a barcode with a wrong shape is refused before anything is sent', async () => {
    const server = catalogServer();
    renderScreen(<CatalogPage />, { route: '/catalog' });

    await userEvent.click(await screen.findByTestId('catalog-add-button'));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByTestId('catalog-barcode'), '12 34');
    await fillForm({ name: 'Oil', unit: '1/1', price: '30' });
    await userEvent.click(within(dialog).getByTestId('catalog-save'));

    expect(await within(dialog).findByText(/The barcode is not valid/)).toBeTruthy();
    expect(server.to('POST', '/api/catalog/items')).toHaveLength(0);
  });

  it('on the Scanner page while a count is ACTIVE: it creates the product in the count AND the catalog, then opens the quantity panel', async () => {
    const server = catalogServer();
    server.on('GET', '/api/count-sessions/active', { session: makeSession() });
    const created = makeProduct({ id: 'p9', name: 'Eggs tray', primaryBarcode: 'SC-7KQ2MX', quantity: 0, unitLabel: '1/1', unitPriceAgorot: 2400, valueAgorot: 0, barcodes: [{ id: 'b9', barcode: 'SC-7KQ2MX', unitsPerScan: 1, label: null }] });
    server.on('POST', '/api/catalog/items', () => reply(201, { item: item({ barcode: 'SC-7KQ2MX', internal: true, name: 'Eggs tray' }), product: created }));
    renderScreen(<ScannerPage />, { route: '/scanner' });

    await userEvent.click(await screen.findByTestId('scanner-add-button'));
    const dialog = await screen.findByRole('dialog', { name: 'Add a product to the count' });
    expect(within(dialog).getByText(/added to the active count and to the shop's catalog/)).toBeTruthy();
    await fillForm({ name: 'Eggs tray', unit: '1/1', price: '24' });
    await userEvent.click(within(dialog).getByTestId('catalog-save'));

    await waitFor(() => expect(server.to('POST', '/api/catalog/items')).toHaveLength(1));
    expect(server.last('POST', '/api/catalog/items')?.body).toMatchObject({ name: 'Eggs tray', priceAgorot: 2400, addToCount: true });
    // the quantity panel of the new product is open, ready for "+1"
    expect(await screen.findByTestId('quick-panel')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Eggs tray' })).toBeTruthy();
  });
});

describe('count day: a catalog hit prefills the first scan of a product', () => {
  it('name, unit and price come from the catalog and the unit is already chosen; the worker just confirms', () => {
    const scan: ScanUnknownResponse = {
      status: 'UNKNOWN',
      barcode: BARCODE,
      gtin: BARCODE,
      eventId: 'e1',
      suggestions: { history: null, reference: [], referenceStatus: 'OK', catalog: { barcode: BARCODE, name: 'Olive Oil 1L', unitLabel: '1/6', priceAgorot: 3590 } },
    };
    renderScreen(<UnknownProductSheet scan={scan} method="MANUAL" onClose={vi.fn()} onCreated={vi.fn()} />);

    expect(screen.getByText(/already in the shop's catalog/)).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Product name').value).toBe('Olive Oil 1L');
    expect(screen.getByTestId<HTMLInputElement>('catalog-price').value).toBe('35.90');
    expect(screen.getByRole('button', { name: '1/6' }).getAttribute('aria-pressed')).toBe('true');
  });
});

describe('the catalog list', () => {
  it('a worker can edit name, unit and price but cannot delete', async () => {
    const server = catalogServer('COUNTER');
    server.on('PATCH', '/api/catalog/items/c1', () => ({ item: item({ name: 'Olive Oil 2L' }) }));
    renderScreen(<CatalogPage />, { route: '/catalog?tab=list' });

    await userEvent.click(await screen.findByTestId('catalog-row'));
    const dialog = await screen.findByRole('dialog', { name: 'Edit catalog product' });
    expect(within(dialog).queryByTestId('catalog-delete')).toBeNull();
    await fillForm({ name: 'Olive Oil 2L', price: '59.9' });
    await userEvent.click(within(dialog).getByTestId('catalog-save'));

    await waitFor(() => expect(server.to('PATCH', '/api/catalog/items/c1')).toHaveLength(1));
    expect(server.last('PATCH', '/api/catalog/items/c1')?.body).toEqual({ name: 'Olive Oil 2L', unitLabel: '1/1', priceAgorot: 5990 });
  });

  it('an admin can delete an item after confirming', async () => {
    const server = catalogServer('ADMIN');
    server.on('DELETE', '/api/catalog/items/c1', reply(204, null));
    renderScreen(<CatalogPage />, { route: '/catalog?tab=list' });

    await userEvent.click(await screen.findByTestId('catalog-row'));
    await userEvent.click(await screen.findByTestId('catalog-delete'));
    expect(server.to('DELETE', '/api/catalog/items/c1')).toHaveLength(0); // not yet: it asks first
    const confirm = await screen.findByRole('dialog', { name: 'Delete from the catalog?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(server.to('DELETE', '/api/catalog/items/c1')).toHaveLength(1));
  });

  it('search is sent to the server', async () => {
    const server = catalogServer();
    renderScreen(<CatalogPage />, { route: '/catalog?tab=list' });
    await userEvent.type(await screen.findByLabelText('Search the catalog'), 'oil{Enter}');
    await waitFor(() => expect(server.calls.some((c) => c.path === '/api/catalog/items' && c.query.get('q') === 'oil')).toBe(true));
  });
});

describe('Import barcode list (admin)', () => {
  const preview: CatalogImportPreview = {
    id: 'imp1',
    fileName: 'supplier.xlsx',
    expiresAt: '2026-12-10T12:00:00.000Z',
    total: 4,
    counts: { new: 1, exists: 1, invalid: 1, duplicate: 1 },
    rows: [
      { rowNumber: 2, barcode: '5901234123457', name: 'Tissues', unitLabel: '1/6', priceAgorot: 1290, status: 'NEW' },
      { rowNumber: 3, barcode: '7290000000035', name: 'Olive Oil 1L', unitLabel: null, priceAgorot: 3990, status: 'EXISTS', existing: { name: 'Olive Oil 1L', unitLabel: '1/1', priceAgorot: 3590 } },
      { rowNumber: 4, barcode: '5901234123458', name: 'Bad one', unitLabel: null, priceAgorot: null, status: 'INVALID', reason: 'BAD_CHECK_DIGIT' },
      { rowNumber: 5, barcode: '5901234123457', name: 'Tissues again', unitLabel: null, priceAgorot: null, status: 'DUPLICATE_IN_FILE', duplicateOf: 2 },
    ],
  };

  it('upload → every row gets a status → choose to update the existing ones → commit; nothing is saved before the commit', async () => {
    const server = catalogServer('ADMIN');
    server.on('POST', '/api/catalog/import/preview', () => reply(201, preview));
    server.on('POST', '/api/catalog/import/imp1/commit', { added: 1, updated: 1, skipped: 0, invalid: 1, eventId: 'ev1' });
    renderScreen(<CatalogPage />, { route: '/catalog?tab=import' });

    const file = new File(['x'], 'supplier.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    await userEvent.upload(await screen.findByTestId('import-file'), file);

    const panel = await screen.findByTestId('import-preview');
    expect(within(panel).getAllByTestId('import-row').map((row) => row.getAttribute('data-status'))).toEqual(['NEW', 'EXISTS', 'INVALID', 'DUPLICATE_IN_FILE']);
    expect(within(panel).getByText("The barcode's check digit is wrong")).toBeTruthy();
    expect(within(panel).getByText('Same barcode as row 2')).toBeTruthy();
    expect(within(panel).getByText(/In the catalog now: Olive Oil 1L · 1\/1/)).toBeTruthy();
    expect(server.to('POST', '/api/catalog/import/imp1/commit')).toHaveLength(0);
    expect(within(panel).getByTestId('import-summary').textContent).toBe('1 new products will be added and 0 existing ones updated');

    await userEvent.click(within(panel).getByRole('button', { name: 'Update all of them' }));
    expect(within(panel).getByTestId('import-summary').textContent).toBe('1 new products will be added and 1 existing ones updated');
    await userEvent.click(within(panel).getByTestId('import-commit'));

    await waitFor(() => expect(server.to('POST', '/api/catalog/import/imp1/commit')).toHaveLength(1));
    expect(server.last('POST', '/api/catalog/import/imp1/commit')?.body).toMatchObject({ defaultExisting: 'UPDATE', overrides: {} });
    const done = await screen.findByTestId('import-result');
    expect(done.textContent).toContain('Added 1 · updated 1 · skipped 0 · invalid 1');
  });

  it("a file the server cannot read shows the server's reason and stays on the upload step", async () => {
    const server = catalogServer('ADMIN');
    server.on('POST', '/api/catalog/import/preview', apiError(400, 'BAD_REQUEST', 'No barcode column found'));
    renderScreen(<CatalogPage />, { route: '/catalog?tab=import' });

    await userEvent.upload(await screen.findByTestId('import-file'), new File(['x'], 'bad.csv', { type: 'text/csv' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByTestId('import-idle')).toBeTruthy();
    expect(server.to('POST', '/api/catalog/import/imp1/commit')).toHaveLength(0);
  });
});
