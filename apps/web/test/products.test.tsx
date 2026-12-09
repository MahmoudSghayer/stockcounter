import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { formatILS } from '@stockcounter/shared';
import type { ProductDto } from '@stockcounter/shared';
import { qk } from '../src/api/queryKeys';
import ProductsPage from '../src/features/products/ProductsPage';
import i18n from '../src/i18n';
import { makeEvent, makeProduct, makeSession, page } from './helpers/factories';
import { apiError, renderScreen, serverFor } from './helpers/harness';
import type { FakeServer } from './helpers/harness';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const beer = makeProduct();
const milk = makeProduct({
  id: 'p2',
  name: 'Milk 3%',
  primaryBarcode: '7290000000099',
  unitPriceAgorot: 650,
  quantity: 3,
  valueAgorot: 1950,
  barcodes: [{ id: 'b9', barcode: '7290000000099', unitsPerScan: 1, label: null }],
});
const cola = makeProduct({
  id: 'p3',
  name: 'Cola 6-pack',
  kind: 'PACK',
  packSize: 6,
  primaryBarcode: '7290000000111',
  unitPriceAgorot: 2400,
  quantity: 2,
  valueAgorot: 4800,
  barcodes: [{ id: 'b10', barcode: '7290000000111', unitsPerScan: 1, label: null }],
});

function renderProducts(route = '/products') {
  return renderScreen(<ProductsPage />, { route, path: '/products/*' });
}

/** The active session plus a products endpoint that filters like the real one (name contains, barcode prefix). */
function listServer(): FakeServer {
  const server = serverFor('ADMIN');
  server.on('GET', '/api/count-sessions/active', { session: makeSession() });
  server.on('GET', '/api/products', ({ query }) => {
    const q = query.get('q')?.toLowerCase();
    const items = [beer, milk, cola].filter(
      (p) => (!q || p.name.toLowerCase().includes(q) || p.barcodes.some((b) => b.barcode.startsWith(q))),
    );
    return page(items);
  });
  return server;
}

describe('product list', () => {
  it('lists the active session with unit price and total value in shekels', async () => {
    listServer();
    renderProducts();
    expect(await screen.findByText('Beer 330ml')).toBeTruthy();
    expect(screen.getByText('Milk 3%')).toBeTruthy();
    expect(screen.getByText(formatILS(490, 'en'))).toBeTruthy(); // 4.90 per unit
    expect(screen.getByText(formatILS(12 * 490, 'en'))).toBeTruthy(); // 12 units = 58.80
    expect(screen.getByText(/In session: December count/)).toBeTruthy();
    expect(screen.getByText('3 products')).toBeTruthy();
  });

  it('searches by name and by barcode (the server filters; the box waits for a pause in typing)', async () => {
    const server = listServer();
    const user = userEvent.setup();
    renderProducts();
    const box = await screen.findByLabelText('Search by name or barcode');

    await user.type(box, 'milk');
    await waitFor(() => expect(server.last('GET', '/api/products')?.query.get('q')).toBe('milk'));
    await waitFor(() => expect(screen.queryByText('Beer 330ml')).toBeNull());
    expect(screen.getByText('Milk 3%')).toBeTruthy();

    await user.clear(box);
    await user.type(box, '7290000000111');
    await waitFor(() => expect(server.last('GET', '/api/products')?.query.get('q')).toBe('7290000000111'));
    expect(await screen.findByText('Cola 6-pack')).toBeTruthy();
    expect(screen.queryByText('Milk 3%')).toBeNull();
  });

  it('says so when a search finds nothing', async () => {
    listServer();
    const user = userEvent.setup();
    renderProducts();
    await user.type(await screen.findByLabelText('Search by name or barcode'), 'zzz');
    expect(await screen.findByText('No products found')).toBeTruthy();
  });

  it('has no product-type filter or pack badges, and sorts on the server', async () => {
    const server = listServer();
    const user = userEvent.setup();
    renderProducts();
    expect(await screen.findByText('Cola 6-pack')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Packs' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Singles' })).toBeNull();
    expect(screen.queryByText('Product type')).toBeNull();
    expect(screen.queryByText(/Pack of/)).toBeNull();
    expect(server.last('GET', '/api/products')?.query.get('kind')).toBeNull();

    await user.selectOptions(screen.getByLabelText('Sort by'), 'Quantity');
    await waitFor(() => expect(server.last('GET', '/api/products')?.query.get('sort')).toBe('quantity'));
    await user.click(screen.getByRole('button', { name: /Ascending/ }));
    await waitFor(() => expect(server.last('GET', '/api/products')?.query.get('order')).toBe('desc'));
  });

  it('shows the unit of measure of each product as stored (1/N or an older label)', async () => {
    const server = listServer();
    server.on('GET', '/api/products', () =>
      page([makeProduct({ unitLabel: '1/24' }), makeProduct({ id: 'p2', name: 'Milk 3%', primaryBarcode: '7290000000099', unitLabel: 'קרטון' }), makeProduct({ id: 'p4', name: 'Salt', primaryBarcode: '7290000000200', unitLabel: null })]),
    );
    renderProducts();
    expect(await screen.findByText('1/24')).toBeTruthy();
    expect(screen.getByText('קרטון')).toBeTruthy();
  });

  it('offers to start a session when none is active', async () => {
    const server = listServer();
    server.on('GET', '/api/count-sessions/active', { session: null });
    renderProducts();
    expect(await screen.findByText('No active session')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Start a session' });
    expect(link.getAttribute('href')).toBe('/sessions?new=1');
  });

  it('changes a quantity from the list through the action sheet and shows the server answer', async () => {
    const server = listServer();
    server.on('POST', '/api/products/p1/quantity', () => ({
      product: { ...beer, quantity: 13, valueAgorot: 13 * 490, version: 4 },
      event: { id: 'e9' },
      qtyDelta: 1,
    }));
    const user = userEvent.setup();
    renderProducts();
    await user.click(await screen.findByRole('button', { name: 'Update quantity of Beer 330ml' }));
    const sheet = await screen.findByRole('dialog');
    await user.click(within(sheet).getByRole('button', { name: 'Add 1' }));

    await waitFor(() => expect(server.to('POST', '/api/products/p1/quantity')).toHaveLength(1));
    expect(server.last('POST', '/api/products/p1/quantity')?.body).toMatchObject({ op: 'ADD', amount: 1, method: 'MANUAL' });
    expect(await screen.findByText('13')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

function detailServer(product: ProductDto = beer): FakeServer {
  const server = serverFor('ADMIN');
  server.on('GET', '/api/count-sessions/active', { session: makeSession() });
  server.on('GET', `/api/count-sessions/${product.countSessionId}`, { session: makeSession({ id: product.countSessionId }) });
  server.on('GET', `/api/products/${product.id}`, { product });
  server.on('GET', '/api/audit', page([makeEvent()]));
  return server;
}

describe('product detail', () => {
  it('shows the barcode, the unit of measure, the price and value, and the product history', async () => {
    const server = detailServer(makeProduct({ unitLabel: '1/6' }));
    renderProducts('/products/p1');
    expect(await screen.findByRole('heading', { name: 'Beer 330ml', level: 1 })).toBeTruthy();
    expect(screen.getByText('7290000000035')).toBeTruthy();
    expect(screen.getByText('1/6')).toBeTruthy();
    expect(screen.getAllByText(formatILS(490, 'en')).length).toBeGreaterThan(0);
    expect(await screen.findByText('Product history')).toBeTruthy();
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('productId')).toBe('p1'));
    expect(await screen.findByText('Quantity added')).toBeTruthy();
  });

  it('edits the name with expectedVersion, and a 409 offers refresh-and-retry that re-sends only the field the user changed', async () => {
    const server = detailServer();
    const current = makeProduct({ version: 4, unitPriceAgorot: 520, valueAgorot: 12 * 520 });
    let attempts = 0;
    server.on('PATCH', '/api/products/p1', () => {
      attempts += 1;
      if (attempts === 1) {
        return apiError(409, 'VERSION_CONFLICT', 'stale', {
          current,
          lastChange: { userId: 'u2', username: 'avi', displayName: 'Avi Cohen', at: '2026-12-07T08:30:00.000Z', action: 'PRICE_CHANGE' },
        });
      }
      return { product: { ...current, name: 'Lager 330ml', version: 5 } };
    });
    const user = userEvent.setup();
    renderProducts('/products/p1');

    await user.click(await screen.findByRole('button', { name: 'Edit name and price' }));
    const nameBox = await screen.findByLabelText('Product name');
    await user.clear(nameBox);
    await user.type(nameBox, 'Lager 330ml');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    // First attempt carries the version the user edited and only the changed field.
    await waitFor(() => expect(server.to('PATCH', '/api/products/p1')).toHaveLength(1));
    expect(server.to('PATCH', '/api/products/p1')[0]?.body).toMatchObject({ expectedVersion: 3, name: 'Lager 330ml' });
    expect(server.to('PATCH', '/api/products/p1')[0]?.body).not.toHaveProperty('unitPriceAgorot');

    const conflict = await screen.findByRole('alertdialog');
    expect(within(conflict).getByText('Someone changed this product meanwhile')).toBeTruthy();
    expect(within(conflict).getByText(/Avi Cohen/)).toBeTruthy();
    expect(within(conflict).getByText(formatILS(520, 'en'))).toBeTruthy(); // the price the other person set

    await user.click(within(conflict).getByRole('button', { name: 'Refresh and save my change again' }));
    await waitFor(() => expect(server.to('PATCH', '/api/products/p1')).toHaveLength(2));
    const retry = server.to('PATCH', '/api/products/p1')[1]?.body;
    expect(retry).toMatchObject({ expectedVersion: 4, name: 'Lager 330ml' });
    expect(retry).not.toHaveProperty('unitPriceAgorot'); // the other person's price is not overwritten
    expect(await screen.findByRole('heading', { name: 'Lager 330ml', level: 1 })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('sets the unit of measure from the editor: only the unit is sent, with the version the user edited', async () => {
    const server = detailServer();
    server.on('PATCH', '/api/products/p1', () => ({ product: makeProduct({ version: 4, unitLabel: '1/24' }) }));
    const user = userEvent.setup();
    renderProducts('/products/p1');

    await user.click(await screen.findByRole('button', { name: 'Edit name and price' }));
    const save = await screen.findByRole('button', { name: 'Save' });
    expect((save as HTMLButtonElement).disabled).toBe(true); // nothing changed yet
    await user.click(screen.getByRole('button', { name: '1/24' }));
    await user.click(save);

    await waitFor(() => expect(server.to('PATCH', '/api/products/p1')).toHaveLength(1));
    const body = server.to('PATCH', '/api/products/p1')[0]?.body;
    expect(body).toMatchObject({ unitLabel: '1/24', expectedVersion: 3 });
    expect(body).not.toHaveProperty('name');
    expect(body).not.toHaveProperty('unitPriceAgorot');
  });

  it('a product with an older unit label (קרטון) must get a new 1/N before the editor can save, and shows no old choice', async () => {
    const server = detailServer();
    server.on('GET', '/api/products/p1', { product: makeProduct({ unitLabel: 'קרטון' }) });
    server.on('PATCH', '/api/products/p1', () => ({ product: makeProduct({ version: 4, unitLabel: '1/6' }) }));
    const user = userEvent.setup();
    renderProducts('/products/p1');

    expect(await screen.findByText('קרטון')).toBeTruthy(); // readable as stored on the page
    await user.click(await screen.findByRole('button', { name: 'Edit name and price' }));
    const save = await screen.findByRole('button', { name: 'Save' });
    expect(screen.getByText(/The stored unit is "קרטון"/)).toBeTruthy();
    // no choice is selected, the old label is not offered, and even a price change cannot be saved yet
    for (const unit of ['1/1', '1/6', '1/24']) expect(screen.getByRole('button', { name: new RegExp('^' + unit.replace('/', '\\/')) }).getAttribute('aria-pressed')).toBe('false');
    await user.clear(screen.getByLabelText('Unit price (₪)'));
    await user.type(screen.getByLabelText('Unit price (₪)'), '5');
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Pick a new unit of measure.')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: '1/6' }));
    expect((save as HTMLButtonElement).disabled).toBe(false);
    await user.click(save);
    await waitFor(() => expect(server.to('PATCH', '/api/products/p1')).toHaveLength(1));
    expect(server.to('PATCH', '/api/products/p1')[0]?.body).toMatchObject({ unitLabel: '1/6', unitPriceAgorot: 500, expectedVersion: 3 });
  });

  it('"keep the current values" closes the editor without a second request', async () => {
    const server = detailServer();
    server.on('PATCH', '/api/products/p1', () =>
      apiError(409, 'VERSION_CONFLICT', 'stale', { current: makeProduct({ version: 4, name: 'Beer 0.5L' }), lastChange: null }),
    );
    const user = userEvent.setup();
    renderProducts('/products/p1');
    await user.click(await screen.findByRole('button', { name: 'Edit name and price' }));
    const priceBox = await screen.findByLabelText('Unit price (₪)');
    await user.clear(priceBox);
    await user.type(priceBox, '5.5');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: 'Keep the current values' }));
    expect(server.to('PATCH', '/api/products/p1')).toHaveLength(1);
    expect(await screen.findByRole('heading', { name: 'Beer 0.5L', level: 1 })).toBeTruthy();
  });

  it('sets the counted quantity through the action sheet with the product version, and says what changed', async () => {
    const server = detailServer();
    server.on('POST', '/api/products/p1/quantity', () => ({
      product: { ...beer, quantity: 20, valueAgorot: 20 * 490, version: 4 },
      event: { id: 'e5' },
      qtyDelta: 8,
    }));
    const user = userEvent.setup();
    renderProducts('/products/p1');
    await user.click(await screen.findByRole('button', { name: 'Add, set or correct the quantity' }));
    const sheet = await screen.findByRole('dialog');
    await user.click(within(sheet).getByRole('button', { name: 'Set counted quantity' }));
    const input = within(sheet).getByLabelText('The right quantity (units)');
    await user.clear(input);
    await user.type(input, '20');
    await user.click(within(sheet).getByRole('button', { name: 'Set to 20' }));

    await waitFor(() => expect(server.to('POST', '/api/products/p1/quantity')).toHaveLength(1));
    expect(server.last('POST', '/api/products/p1/quantity')?.body).toMatchObject({ op: 'SET', quantity: 20, expectedVersion: 3 });
    expect(await screen.findByText('Saved: +8 · quantity is now 20')).toBeTruthy();
  });

  it('keeps the keyboard focus in the open editor when a live update re-renders the page', async () => {
    detailServer();
    const user = userEvent.setup();
    const { queryClient } = renderProducts('/products/p1');
    await user.click(await screen.findByRole('button', { name: 'Edit name and price' }));
    const nameBox = await screen.findByLabelText('Product name');
    await user.click(nameBox);
    expect(document.activeElement).toBe(nameBox);

    // Another device changes the quantity: the page re-renders with a newer product while the user is typing.
    act(() => {
      queryClient.setQueryData(qk.products.detail('p1'), { product: { ...beer, quantity: 99, valueAgorot: 99 * 490, version: 4 } });
    });
    expect(await screen.findByText('99')).toBeTruthy();
    expect(document.activeElement).toBe(nameBox);
    await user.keyboard('X');
    expect((nameBox as HTMLInputElement).value).toBe('Beer 330mlX');
  });

  it('adds one unit with the big plus button', async () => {
    const server = detailServer();
    server.on('POST', '/api/products/p1/quantity', () => ({
      product: { ...beer, quantity: 13, version: 4 },
      event: { id: 'e6' },
      qtyDelta: 1,
    }));
    const user = userEvent.setup();
    renderProducts('/products/p1');
    await user.click(await screen.findByRole('button', { name: 'Add one unit' }));
    await waitFor(() => expect(server.to('POST', '/api/products/p1/quantity')).toHaveLength(1));
    expect(server.last('POST', '/api/products/p1/quantity')?.body).toMatchObject({ op: 'ADD', amount: 1, method: 'MANUAL' });
    expect(await screen.findByText('Saved: +1 · quantity is now 13')).toBeTruthy();
  });

  it('turns the minus button off at zero and shows the server message if a removal is refused', async () => {
    const server = detailServer(makeProduct({ quantity: 3, valueAgorot: 3 * 490 }));
    server.on('POST', '/api/products/p1/quantity', () => apiError(422, 'NEGATIVE_QUANTITY', 'negative'));
    const user = userEvent.setup();
    renderProducts('/products/p1');
    await user.click(await screen.findByRole('button', { name: 'Remove one unit' }));
    expect(await screen.findByText('The quantity cannot be negative.')).toBeTruthy();
    expect(server.last('POST', '/api/products/p1/quantity')?.body).toMatchObject({ op: 'REMOVE', amount: 1 });
  });

  it('disables the minus button when there is nothing to remove', async () => {
    detailServer(makeProduct({ quantity: 0, valueAgorot: 0 }));
    renderProducts('/products/p1');
    const minus = await screen.findByRole('button', { name: 'Remove one unit' });
    expect((minus as HTMLButtonElement).disabled).toBe(true);
  });

  it('is read-only for a product of a completed session: banner, no edit, no counting, no pack links', async () => {
    const old = makeProduct({ countSessionId: 's0' });
    const server = detailServer(old);
    server.on('GET', '/api/count-sessions/s0', {
      session: makeSession({ id: 's0', name: 'November count', status: 'COMPLETED', endedAt: '2026-11-30T20:00:00.000Z' }),
    });
    renderProducts('/products/p1');
    expect(await screen.findByText(/November count/)).toBeTruthy();
    expect(screen.getByText(/which is not active/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit name and price' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add one unit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add, set or correct the quantity' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Link a pack' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open the session' }).getAttribute('href')).toBe('/sessions/s0');
  });

  it('has no pack-link management any more, but still lists nothing that was linked before as a type', async () => {
    const server = detailServer();
    server.on('GET', '/api/products/p1', {
      product: makeProduct({
        barcodes: [
          { id: 'b1', barcode: '7290000000035', unitsPerScan: 1, label: null },
          { id: 'b2', barcode: '7290000000042', unitsPerScan: 6, label: 'Six' },
        ],
      }),
    });
    renderProducts('/products/p1');
    expect(await screen.findByRole('heading', { name: 'Beer 330ml', level: 1 })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Link a pack' })).toBeNull();
    expect(screen.queryByLabelText('Pack barcode')).toBeNull();
    expect(screen.queryByText('×6 per scan')).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove the link/ })).toBeNull();
    expect(server.to('POST', '/api/products/p1/barcodes')).toHaveLength(0);
  });

  it('says the product was not found', async () => {
    const server = detailServer();
    server.on('GET', '/api/products/p1', apiError(404, 'NOT_FOUND', 'missing'));
    renderProducts('/products/p1');
    expect(await screen.findByText('Product not found')).toBeTruthy();
  });
});

describe('create a product by hand', () => {
  it('creates a plain product (name, price in agorot, 1/N unit, no type) and opens it', async () => {
    const server = listServer();
    server.on('POST', '/api/products', () => ({ product: makeProduct({ id: 'pNew', name: 'Tahini' }) }));
    server.on('GET', '/api/products/pNew', { product: makeProduct({ id: 'pNew', name: 'Tahini' }) });
    server.on('GET', '/api/audit', page([]));
    const user = userEvent.setup();
    const { location } = renderProducts('/products/new?barcode=7290000000123');

    const barcode = await screen.findByLabelText('Barcode');
    expect((barcode as HTMLInputElement).value).toBe('7290000000123'); // prefilled from the link
    await user.type(screen.getByLabelText('Product name'), 'Tahini');
    await user.type(screen.getByLabelText('Price per unit (₪)'), '12.50');
    expect(screen.queryByText('Product type')).toBeNull();
    await user.click(screen.getByRole('button', { name: '1/6' }));
    await user.click(screen.getByRole('button', { name: 'Save product' }));

    await waitFor(() => expect(server.to('POST', '/api/products')).toHaveLength(1));
    expect(server.last('POST', '/api/products')?.body).toMatchObject({
      barcode: '7290000000123',
      name: 'Tahini',
      unitPriceAgorot: 1250,
      unitLabel: '1/6',
      source: 'MANUAL',
      method: 'MANUAL',
    });
    expect(server.last('POST', '/api/products')?.body).not.toHaveProperty('kind');
    expect(server.last('POST', '/api/products')?.body).not.toHaveProperty('packSize');
    await waitFor(() => expect(location()).toBe('/products/pNew'));
    expect(await screen.findByRole('heading', { name: 'Tahini', level: 1 })).toBeTruthy();
  });

  it('shows the server error for a barcode that already exists', async () => {
    const server = listServer();
    server.on('POST', '/api/products', apiError(409, 'DUPLICATE_BARCODE', 'duplicate'));
    const user = userEvent.setup();
    renderProducts('/products/new');
    await user.type(await screen.findByLabelText('Barcode'), '7290000000035');
    await user.type(screen.getByLabelText('Product name'), 'Beer again');
    await user.type(screen.getByLabelText('Price per unit (₪)'), '4.90');
    await user.click(screen.getByRole('button', { name: /^1\/1/ }));
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    expect(await screen.findByText('This barcode already exists in the session.')).toBeTruthy();
    expect(server.to('POST', '/api/products')).toHaveLength(1);
  });

  it('cannot create without an active session', async () => {
    const server = listServer();
    server.on('GET', '/api/count-sessions/active', { session: null });
    renderProducts('/products/new');
    expect(await screen.findByText('No active session')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save product' })).toBeNull();
  });
});
