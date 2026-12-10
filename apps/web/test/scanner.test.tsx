import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFERENCE_ATTRIBUTIONS } from '@stockcounter/shared';
import type { CatalogItemDto, HistorySuggestion, ProductDto, ReferenceHit, ScanUnknownResponse } from '@stockcounter/shared';
import { ApiError } from '../src/api/client';
import { productsApi } from '../src/api/products';
import { useActiveSession } from '../src/api/sessions';
import { CameraErrorPanel } from '../src/features/scanner/CameraErrorPanel';
import ScannerPage from '../src/features/scanner/ScannerPage';
import { catalogApi } from '../src/features/catalog/api';
import { UnknownProductSheet } from '../src/features/scanner/UnknownProductSheet';
import { scanApi } from '../src/features/scanner/api';
import { useScanLoop } from '../src/features/scanner/useScanLoop';
import type { DetectedCode } from '../src/features/scanner/detector';
import i18n from '../src/i18n';

vi.mock('../src/api/sessions', () => ({ useActiveSession: vi.fn() }));
// The ZXing decoder (WASM) is covered by the browser e2e: here the page's reaction to what the scan loop reports.
vi.mock('../src/features/scanner/useScanLoop', () => ({ useScanLoop: vi.fn() }));
beforeAll(async () => {
  await i18n.changeLanguage('en');
});
afterEach(async () => {
  vi.restoreAllMocks();
  // Whatever a test did, the next one starts in English.
  await i18n.changeLanguage('en');
});

function renderWithProviders(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}


function product(overrides: Partial<ProductDto> = {}): ProductDto {
  return {
    id: 'p1',
    countSessionId: 's1',
    primaryBarcode: '7290000000035',
    name: 'Beer 330ml',
    unitPriceAgorot: 490,
    quantity: 12,
    valueAgorot: 5880,
    kind: 'UNIT',
    packSize: null,
    unitLabel: '1/1',
    version: 1,
    source: 'MANUAL',
    createdAt: '2026-12-06T10:00:00.000Z',
    createdById: 'u1',
    updatedAt: '2026-12-06T10:00:00.000Z',
    updatedById: 'u1',
    barcodes: [{ id: 'b1', barcode: '7290000000035', unitsPerScan: 1, label: null }],
    ...overrides,
  };
}

function unknownScan(suggestions: Partial<ScanUnknownResponse['suggestions']> = {}): ScanUnknownResponse {
  return {
    status: 'UNKNOWN',
    barcode: '5901234123457',
    gtin: '5901234123457',
    eventId: 'scan-event',
    suggestions: { history: null, reference: [], referenceStatus: 'OK', ...suggestions },
  };
}

const history: HistorySuggestion = {
  productId: 'old1',
  countSessionId: 'old-session',
  sessionName: 'Spring count',
  sessionDate: '2026-03-01T00:00:00.000Z',
  name: 'Olive Oil 1L',
  unitPriceAgorot: 3590,
  kind: 'UNIT',
  packSize: null,
  primaryBarcode: '5901234123457',
  unitsPerScan: 1,
  packLabel: null,
  otherPackLinks: [],
  currentSessionProduct: null,
};

const referenceHit: ReferenceHit = {
  gtin: '5901234123457',
  source: 'OPEN_FOOD_FACTS',
  name: 'Tissues 100',
  brand: 'Kleenex',
  sizeText: '100 pcs',
  retailPriceAgorot: 1290,
  chainName: 'Shufersal',
  attribution: REFERENCE_ATTRIBUTIONS.OPEN_FOOD_FACTS,
  live: false,
};

function catalogItem(barcode: string, name: string): CatalogItemDto {
  return {
    id: 'c1',
    barcode,
    name,
    unitLabel: '1/1',
    priceAgorot: 500,
    internal: false,
    source: 'SCAN',
    createdAt: '2026-12-10T08:00:00.000Z',
    createdByName: 'Dana',
    updatedAt: '2026-12-10T08:00:00.000Z',
    updatedByName: 'Dana',
  };
}

/** The new-product form types a name: the name suggestions are not what these tests are about. */
function quietSuggestions() {
  vi.spyOn(catalogApi, 'suggest').mockResolvedValue({ suggestions: [] });
}

const priceField = () => screen.getByTestId<HTMLInputElement>('catalog-price');
const nameField = () => screen.getByTestId<HTMLInputElement>('catalog-name');

function openSheet(scan: ScanUnknownResponse, onCreated = vi.fn()) {
  quietSuggestions();
  const onClose = vi.fn();
  renderWithProviders(<UnknownProductSheet scan={scan} method="CAMERA" onClose={onClose} onCreated={onCreated} />);
  return { onClose, onCreated };
}

/** What a barcode scanner in keyboard mode does: all the characters in the same instant, then Enter. */
const scannerRead = (code: string, suffix: 'Enter' | 'none' = 'Enter') => {
  const input = screen.getByTestId('scan-input');
  let acc = '';
  for (const ch of code) {
    fireEvent.keyDown(input, { key: ch });
    acc += ch;
    fireEvent.change(input, { target: { value: acc } });
  }
  if (suffix === 'Enter') fireEvent.keyDown(input, { key: 'Enter' });
};


describe('CameraErrorPanel', () => {
  it('insecure page: says there is no live camera here, offers no photo way and no certificate page', () => {
    render(<CameraErrorPanel kind="insecure" onRetry={vi.fn()} />);
    expect(screen.getByText('No live camera on this address')).toBeTruthy();
    expect(screen.getByText(/Bluetooth barcode scanner/)).toBeTruthy();
    expect(screen.queryByText(/ask your admin/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: /photo/i })).toBeNull();
    expect(screen.queryByText(/Open camera/)).toBeNull();
  });

  it('permission denied: how to re-allow on Android AND iPhone, with a retry button', async () => {
    const onRetry = vi.fn();
    render(<CameraErrorPanel kind="denied" onRetry={onRetry} />);
    expect(screen.getByText(/Android \(Chrome\)/)).toBeTruthy();
    expect(screen.getByText(/iPhone \(Safari\)/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it.each([
    ['no-camera', 'No camera found'],
    ['busy', 'The camera is in use'],
    ['unsupported', 'This browser cannot use the camera'],
    ['unknown', 'The camera could not be started'],
  ] as const)('%s has its own message, a retry and the manual-entry hint (never a photo button)', async (kind, title) => {
    const onRetry = vi.fn();
    render(<CameraErrorPanel kind={kind} onRetry={onRetry} />);
    expect(screen.getByRole('alert').textContent).toContain(title);
    expect(screen.getByText(/typing the barcode/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /photo/i })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('speaks Hebrew too', async () => {
    await i18n.changeLanguage('he');
    render(<CameraErrorPanel kind="busy" onRetry={vi.fn()} />);
    expect(screen.getByText('המצלמה בשימוש')).toBeTruthy();
    await i18n.changeLanguage('en');
  });
});

describe('UnknownProductSheet: the one shared new-product form', () => {
  it('opens at once (no chooser step) with the barcode locked; nothing is saved until name, unit and price are all filled', async () => {
    const create = vi.spyOn(catalogApi, 'create');
    openSheet(unknownScan());
    expect(screen.getByRole('heading', { name: 'New product' })).toBeTruthy();
    expect(screen.getByTestId('catalog-form')).toBeTruthy();
    expect(screen.getByText('5901234123457')).toBeTruthy();
    expect(screen.queryByTestId('catalog-barcode')).toBeNull(); // scanned: it cannot be changed here
    expect(screen.queryByRole('button', { name: 'Enter the details by hand' })).toBeNull();

    await userEvent.click(screen.getByTestId('catalog-save'));
    expect(await screen.findByText('Type the product name')).toBeTruthy();
    expect(screen.getByText(/Choose a unit of measure/)).toBeTruthy();
    expect(screen.getByText(/Type a valid price/)).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
  });

  it('history: the earlier product fills name AND price (the owner\'s own data) and says which count it came from', () => {
    openSheet(unknownScan({ history }));
    expect(nameField().value).toBe('Olive Oil 1L');
    expect(priceField().value).toBe('35.90');
    expect(screen.getByText(/Spring count/)).toBeTruthy();
  });

  it('reference data: attribution is shown, the name is prefilled, the PRICE STAYS EMPTY and the retail price is only a hint', () => {
    openSheet(unknownScan({ reference: [referenceHit] }));
    expect(screen.getByRole('link', { name: /Open Food Facts/ }).getAttribute('href')).toBe('https://world.openfoodfacts.org');
    expect(nameField().value).toBe('Kleenex Tissues 100 100 pcs');
    expect(priceField().value).toBe('');
    expect(screen.getByText(/Shelf price \(a hint only\): .*12\.90/)).toBeTruthy();
  });

  it('several suggestions are chips: choosing one fills the name, the unit and price stay the person\'s', async () => {
    const other: ReferenceHit = { ...referenceHit, source: 'PRICE_FILE', name: 'Facial tissues', brand: undefined, sizeText: undefined, attribution: { label: 'Price files' } };
    openSheet(unknownScan({ history, reference: [referenceHit, other] }));
    await userEvent.click(screen.getByRole('button', { name: 'Facial tissues' }));
    expect(nameField().value).toBe('Facial tissues');
    expect(priceField().value).toBe('');
  });

  it('a former pack barcode no longer offers pack linking: only the details are reused, the price stays a hint', () => {
    const beer = product();
    const packHistory: HistorySuggestion = { ...history, name: 'Beer 330ml', unitsPerScan: 6, packLabel: '6-pack', primaryBarcode: beer.primaryBarcode, currentSessionProduct: beer };
    openSheet(unknownScan({ history: packHistory }));
    expect(screen.queryByRole('button', { name: /Link as a pack/ })).toBeNull();
    expect(screen.getByText(/This used to be a pack barcode of 6 units/)).toBeTruthy();
    expect(screen.queryByText('Product type')).toBeNull();
    expect(nameField().value).toBe('Beer 330ml');
    expect(priceField().value).toBe(''); // the unit price of ANOTHER product: a hint only
    expect(screen.getByText(/Earlier price/)).toBeTruthy();
  });

  it('there is no photo and no AI step', () => {
    openSheet(unknownScan({ history }));
    expect(screen.queryByText(/photo|camera|recognis/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /photo|camera/i })).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it('saving creates the product in the count AND the catalog (one request), then hands over to the quantity step', async () => {
    const created = product({ id: 'p9', name: 'Milk', primaryBarcode: '5901234123457', barcodes: [{ id: 'b9', barcode: '5901234123457', unitsPerScan: 1, label: null }] });
    const create = vi.spyOn(catalogApi, 'create').mockResolvedValue({ item: catalogItem('5901234123457', 'Milk'), product: created });
    const { onCreated } = openSheet(unknownScan());
    await userEvent.type(nameField(), 'Milk');
    await userEvent.type(priceField(), '5');
    await userEvent.click(screen.getByRole('button', { name: /^1\/1/ }));
    await userEvent.click(screen.getByTestId('catalog-save'));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ product: created, barcode: '5901234123457' }));
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ barcode: '5901234123457', name: 'Milk', unitLabel: '1/1', priceAgorot: 500, addToCount: true, source: 'SCAN', method: 'CAMERA' });
  });

  it('creating a product that somebody else just added to the count opens that product instead', async () => {
    const existing = product({ id: 'p7', primaryBarcode: '5901234123457' });
    vi.spyOn(catalogApi, 'create').mockRejectedValue(new ApiError(409, 'DUPLICATE_BARCODE', 'exists', { barcode: '5901234123457', existing: null, product: existing }));
    const { onCreated } = openSheet(unknownScan());
    await userEvent.type(nameField(), 'Milk');
    await userEvent.type(priceField(), '5');
    await userEvent.click(screen.getByRole('button', { name: /^1\/1/ }));
    await userEvent.click(screen.getByTestId('catalog-save'));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ product: existing, barcode: '5901234123457' }));
  });
});

describe('ScannerPage: the quantity panel opens by itself after a scan', () => {
  const UNIT = '5901234123457';
  const PACK = '4006381333931'; // a valid EAN-13 used as the 6-pack barcode
  const packProduct = () =>
    product({
      primaryBarcode: UNIT,
      barcodes: [
        { id: 'b1', barcode: UNIT, unitsPerScan: 1, label: null },
        { id: 'b2', barcode: PACK, unitsPerScan: 6, label: '6-pack' },
      ],
    });

  beforeEach(() => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    vi.mocked(useActiveSession).mockReturnValue({ data: { id: 's1', name: 'Count' }, isPending: false } as ReturnType<typeof useActiveSession>);
  });
  afterEach(() => {
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  });

  const found = (p: ProductDto, matched: string) =>
    ({
      status: 'FOUND',
      barcode: matched,
      product: p,
      unitsPerScan: p.barcodes.find((b) => b.barcode === matched)?.unitsPerScan ?? 1,
      matchedBarcode: matched,
      eventId: 'ev1',
    }) as unknown as Awaited<ReturnType<typeof scanApi.scan>>;
  const answer = (p: ProductDto, delta: number) => ({ product: { ...p, quantity: p.quantity + delta }, qtyDelta: delta, event: { id: 'e1' } }) as never;
  const lookUp = async (barcode: string) => {
    // plain-http scanner (jsdom is not a secure context): the manual entry form is part of the page
    await userEvent.type(screen.getByLabelText('Barcode'), barcode);
    await userEvent.click(screen.getByRole('button', { name: 'Look up' }));
  };
  const ean = (p: ProductDto) => ({ ...p, primaryBarcode: UNIT, barcodes: [{ id: 'b1', barcode: UNIT, unitsPerScan: 1, label: null }] });

  it('a known product: the panel is already open (no menu), nothing is sent until a tap, +1 sends ADD amount 1, then a flash with the new total', async () => {
    const p = ean(product());
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found(p, UNIT));
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(p, 1));
    renderWithProviders(<ScannerPage />);
    await lookUp(UNIT);

    const panel = await screen.findByTestId('quick-panel');
    expect(screen.getByRole('dialog', { name: 'Beer 330ml' })).toBeTruthy();
    expect(within(panel).getByTestId('quick-plus-one').textContent).toBe('+1');
    expect(screen.queryByRole('button', { name: 'Add another amount' })).toBeNull(); // not the old menu
    expect(screen.getByText('Current quantity')).toBeTruthy();
    expect(apply).not.toHaveBeenCalled(); // the spec forbids auto-increment: the panel appears, the person chooses

    await userEvent.click(screen.getByTestId('quick-plus-one'));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[0]).toBe('p1');
    expect(apply.mock.calls[0]?.[1]).toMatchObject({ op: 'ADD', amount: 1, method: 'MANUAL' });
    expect(typeof (apply.mock.calls[0]?.[1] as { clientOpId?: unknown }).clientOpId).toBe('string');
    expect((await screen.findByTestId('add-flash')).textContent).toContain('+1 · Beer 330ml · total 13');
    expect(screen.queryByTestId('quick-panel')).toBeNull(); // back to scanning
    expect(screen.queryByRole('button', { name: /Next|Open camera/ })).toBeNull(); // no photo-mode button: the next barcode is just typed or scanned
  });

  it('a linked pack barcode: "+1 pack (6 units)" sends packs 1 and the pack barcode, never an amount', async () => {
    const p = packProduct();
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found(p, PACK));
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(p, 6));
    renderWithProviders(<ScannerPage />);
    await lookUp(PACK);

    expect((await screen.findByTestId('quick-plus-one')).textContent).toBe('+1 pack (6 units)');
    await userEvent.click(screen.getByTestId('quick-plus-one'));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[1]).toMatchObject({ op: 'ADD', packs: 1, barcodeUsed: PACK });
    expect(apply.mock.calls[0]?.[1]).not.toHaveProperty('amount');
    expect((await screen.findByTestId('add-flash')).textContent).toContain('+6 · Beer 330ml · total 18');
  });

  it('a custom number: Add stays disabled until there is one, the preview shows the new total, and Add sends exactly that amount', async () => {
    const p = ean(product());
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found(p, UNIT));
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(p, 5));
    renderWithProviders(<ScannerPage />);
    await lookUp(UNIT);

    const add = await screen.findByTestId('quick-add');
    expect((add as HTMLButtonElement).disabled).toBe(true);
    const field = screen.getByLabelText<HTMLInputElement>('Another amount');
    expect(field.getAttribute('inputmode')).toBe('numeric');
    await userEvent.type(field, '5');
    expect(screen.getByTestId('quick-preview').textContent).toBe('Total after adding: 17'); // 12 + 5
    await userEvent.click(screen.getByRole('button', { name: 'Increase' })); // the big + stepper: 5 → 6
    expect(field.value).toBe('6');
    await userEvent.click(screen.getByRole('button', { name: 'Decrease' }));
    expect(field.value).toBe('5');
    await userEvent.click(screen.getByTestId('quick-add'));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[1]).toMatchObject({ op: 'ADD', amount: 5 });
  });

  it('a custom number on a pack barcode counts PACKS, previews the units, and sends packs', async () => {
    const p = packProduct();
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found(p, PACK));
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(p, 18));
    renderWithProviders(<ScannerPage />);
    await lookUp(PACK);

    await userEvent.type(await screen.findByLabelText('Packs to add'), '3');
    expect(screen.getByTestId('quick-preview').textContent).toBe('3 packs = 18 units · total after adding: 30'); // 12 + 18
    await userEvent.click(screen.getByTestId('quick-add'));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[1]).toMatchObject({ op: 'ADD', packs: 3, barcodeUsed: PACK });
    expect(apply.mock.calls[0]?.[1]).not.toHaveProperty('amount');
  });

  it('"More options" keeps Set counted and Correct (hidden until asked), and Back returns to the panel', async () => {
    const p = ean(product());
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found(p, UNIT));
    renderWithProviders(<ScannerPage />);
    await lookUp(UNIT);

    await screen.findByTestId('quick-panel');
    expect(screen.queryByRole('button', { name: 'Set counted quantity' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'More options' }));
    expect(screen.getByRole('button', { name: 'Correct quantity' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Set counted quantity' }));
    expect(screen.getByText('Set to 12')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByTestId('quick-panel')).toBeTruthy();
  });

  it('a product with no unit yet: the panel asks ONCE for the unit before the first count (nothing is added until it is chosen)', async () => {
    const noUnit = ean(product({ unitLabel: null, version: 1 }));
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found(noUnit, UNIT));
    const withUnit = { ...noUnit, unitLabel: '1/24', version: 2 };
    const update = vi.spyOn(productsApi, 'update').mockResolvedValue({ product: withUnit });
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(withUnit, 1));
    renderWithProviders(<ScannerPage />);
    await lookUp(UNIT);

    const gate = await screen.findByTestId('unit-gate');
    expect(screen.queryByTestId('quick-panel')).toBeNull();
    // big quick buttons 1/1, 1/6, 1/24 and a custom 1/__ (the old ones are gone); 1/1 is only highlighted, not chosen
    expect(within(gate).getByRole('button', { name: /^1\/1/ }).getAttribute('aria-pressed')).toBe('false');
    expect(within(gate).getByRole('button', { name: /^1\/1/ }).textContent).toContain('Default');
    expect(within(gate).getByRole('button', { name: '1/6' })).toBeTruthy();
    expect(within(gate).getByRole('button', { name: '1/24' })).toBeTruthy();
    expect(within(gate).getByRole('button', { name: '1/__' })).toBeTruthy();
    for (const old of [/^Unit/, /^Pack/, /^Carton/, /^Other/]) expect(within(gate).queryByRole('button', { name: old })).toBeNull();
    const confirm = within(gate).getByTestId('unit-confirm');
    expect((confirm as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(within(gate).getByRole('button', { name: '1/24' }));
    await userEvent.click(confirm);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[0]).toBe('p1');
    expect(update.mock.calls[0]?.[1]).toMatchObject({ unitLabel: '1/24', expectedVersion: 1 });
    expect(apply).not.toHaveBeenCalled();

    // now the normal quick panel, once
    expect(await screen.findByTestId('quick-panel')).toBeTruthy();
    expect(screen.queryByTestId('unit-gate')).toBeNull();
    await userEvent.click(screen.getByTestId('quick-plus-one'));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  });

  it('the unit prompt takes a custom 1/__ (digits only): 4 saves "1/4", while letters, 0 and 1000 cannot be confirmed', async () => {
    const noUnit = ean(product({ unitLabel: null, version: 1 }));
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found(noUnit, UNIT));
    const withUnit = { ...noUnit, unitLabel: '1/4', version: 2 };
    const update = vi.spyOn(productsApi, 'update').mockResolvedValue({ product: withUnit });
    renderWithProviders(<ScannerPage />);
    await lookUp(UNIT);

    const gate = await screen.findByTestId('unit-gate');
    const confirm = within(gate).getByTestId<HTMLButtonElement>('unit-confirm');
    await userEvent.click(within(gate).getByRole('button', { name: '1/__' }));
    const input = within(gate).getByLabelText<HTMLInputElement>('The number after 1/ (whole number, 1 to 999)');
    expect(input.getAttribute('inputmode')).toBe('numeric');
    for (const bad of ['abc', '0', '1000']) {
      await userEvent.clear(input);
      await userEvent.type(input, bad);
      expect(confirm.disabled, bad).toBe(true);
    }
    await userEvent.clear(input);
    await userEvent.type(input, '4');
    expect(confirm.disabled).toBe(false);
    await userEvent.click(confirm);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[1]).toMatchObject({ unitLabel: '1/4', expectedVersion: 1 });
  });

  it('scan → the panel opens by itself → Enter adds 1 → the field is focused again for the next scan (no touching the screen)', async () => {
    const p = ean(product());
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found(p, UNIT));
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(p, 1));
    renderWithProviders(<ScannerPage />);

    scannerRead(UNIT);
    await screen.findByTestId('quick-panel');
    expect(apply).not.toHaveBeenCalled(); // nothing is added by the scan itself
    expect(document.activeElement).not.toBe(screen.getByTestId('scan-input')); // the panel owns the keyboard

    await new Promise((resolve) => setTimeout(resolve, 150)); // a person's Enter, not a scanner's suffix
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[1]).toMatchObject({ op: 'ADD', amount: 1 });
    expect((await screen.findByTestId('add-flash')).textContent).toContain('+1 · Beer 330ml · total 13');
    await waitFor(() => expect(screen.queryByTestId('quick-panel')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('scan-input')));
  });

  it('on the panel an Enter that follows other keys at once is a scanner suffix and never counts; a typed custom number is added instead of +1', async () => {
    const p = ean(product());
    vi.spyOn(scanApi, 'scan').mockResolvedValue(found(p, UNIT));
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(p, 5));
    renderWithProviders(<ScannerPage />);
    scannerRead(UNIT);
    await screen.findByTestId('quick-panel');

    // the next product's barcode arrives while the panel is open: digits then Enter, all within a few ms
    fireEvent.keyDown(window, { key: '5' });
    fireEvent.keyDown(window, { key: 'Enter' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(apply).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 150));
    await userEvent.type(screen.getByLabelText('Another amount'), '5');
    await new Promise((resolve) => setTimeout(resolve, 150));
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[1]).toMatchObject({ op: 'ADD', amount: 5 });
  });

  it('an unknown barcode: creating the product goes STRAIGHT into the same panel (the form never asks for a quantity)', async () => {
    quietSuggestions();
    vi.spyOn(scanApi, 'scan').mockResolvedValue(unknownScan());
    const created = product({ id: 'p9', name: 'Milk', quantity: 0, valueAgorot: 0, primaryBarcode: UNIT, barcodes: [{ id: 'b9', barcode: UNIT, unitsPerScan: 1, label: null }] });
    vi.spyOn(catalogApi, 'create').mockResolvedValue({ item: catalogItem(UNIT, 'Milk'), product: created });
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(created, 1));
    renderWithProviders(<ScannerPage />);
    await lookUp(UNIT);

    // the unknown barcode opens the same new-product form by itself: no extra step
    expect(await screen.findByTestId('catalog-form')).toBeTruthy();
    expect(screen.queryByLabelText(/quantity/i)).toBeNull();
    await userEvent.type(nameField(), 'Milk');
    await userEvent.type(priceField(), '5');
    await userEvent.click(screen.getByRole('button', { name: /^1\/1/ }));
    await userEvent.click(screen.getByTestId('catalog-save'));

    expect(await screen.findByTestId('quick-panel')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Milk' })).toBeTruthy();
    expect(apply).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('quick-plus-one'));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0]?.[0]).toBe('p9');
    expect((await screen.findByTestId('add-flash')).textContent).toContain('+1 · Milk · total 1');
  });
});

describe('ScannerPage', () => {
  const setSession = (data: unknown) => vi.mocked(useActiveSession).mockReturnValue({ data, isPending: false } as ReturnType<typeof useActiveSession>);

  afterEach(() => {
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  });

  it('without an ACTIVE session it says so and links to the sessions screen (no camera is started)', () => {
    setSession(null);
    renderWithProviders(<ScannerPage />);
    expect(screen.getByText('No active count')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Sessions' }).getAttribute('href')).toBe('/sessions');
    expect(screen.queryByTestId('scanner-video')).toBeNull();
  });

  const insecureAddress = () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    setSession({ id: 's1', name: 'Sample inventory' });
  };

  it('on a plain-http address: no live camera, no photo button, no file input and no admin note; the scanner field is there and focused', () => {
    insecureAddress();
    renderWithProviders(<ScannerPage />);
    expect(screen.queryByTestId('scanner-video')).toBeNull();
    expect(screen.queryByRole('button', { name: /Open camera|Next|photo/i })).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull(); // the phone's camera app is never reachable from here
    expect(screen.queryByText(/ask your admin|secure address/i)).toBeNull();
    const input = screen.getByTestId('scan-input');
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('inputmode')).toBe('none'); // a hardware scanner: no on-screen keyboard
  });

  it('a scanner read (fast keys + Enter) runs the normal scan flow; typing + Look up works too', async () => {
    insecureAddress();
    quietSuggestions();
    const scan = vi.spyOn(scanApi, 'scan').mockResolvedValue(unknownScan({ history }));
    renderWithProviders(<ScannerPage />);

    scannerRead('5901234123457');
    expect(await screen.findByRole('heading', { name: 'New product' })).toBeTruthy();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith(expect.objectContaining({ barcode: '5901234123457', method: 'MANUAL' }));
    expect(typeof scan.mock.calls[0]?.[0].clientOpId).toBe('string');
    expect(nameField().value).toBe('Olive Oil 1L'); // the earlier count's name fills the form
    expect(screen.queryByRole('button', { name: /photo/i })).toBeNull(); // no AI photo step either

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' })); // close the sheet
    await userEvent.type(screen.getByTestId('scan-input'), '5901234123457');
    await userEvent.click(screen.getByRole('button', { name: 'Look up' }));
    await waitFor(() => expect(scan).toHaveBeenCalledTimes(2));
  });

  it('Android Chrome gets the "Enable live scanning" card with this exact address; iPhone and Samsung Internet do not', () => {
    insecureAddress();
    const ua = vi.spyOn(navigator, 'userAgent', 'get');
    ua.mockReturnValue('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36');
    const view = renderWithProviders(<ScannerPage />);
    expect(screen.getByText('Enable live scanning (1-minute setup)')).toBeTruthy();
    expect(screen.getByLabelText('1. Copy this address')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('1. Copy this address').value).toBe(window.location.origin);
    expect(screen.getByLabelText<HTMLInputElement>(/2\. In Chrome, open this page/).value).toBe('chrome://flags/#unsafely-treat-insecure-origin-as-secure');
    view.unmount();

    for (const agent of [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
      'Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    ]) {
      ua.mockReturnValue(agent);
      const other = renderWithProviders(<ScannerPage />);
      expect(screen.queryByText('Enable live scanning (1-minute setup)')).toBeNull();
      other.unmount();
    }
  });

  it('the flag card copies with the fallbacks (no clipboard API on http) and never crashes', async () => {
    insecureAddress();
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36');
    renderWithProviders(<ScannerPage />);
    // jsdom: no navigator.clipboard and no execCommand('copy') support: the text is left selected with a hint
    await userEvent.click(screen.getAllByRole('button', { name: 'Copy' })[0] as HTMLElement);
    expect(await screen.findByText('Selected: press and hold, then tap Copy')).toBeTruthy();
  });

  it('with a LIVE camera that fails, the error panel offers "Try again" and typing, and never the phone camera', async () => {
    setSession({ id: 's1', name: 'Sample inventory' });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: () => Promise.reject(new DOMException('no', 'NotAllowedError')), enumerateDevices: () => Promise.resolve([]) },
      configurable: true,
    });
    try {
      renderWithProviders(<ScannerPage />);
      expect((await screen.findByRole('alert')).textContent).toContain('The camera is not allowed');
      expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
      expect(screen.getByTestId('scan-input')).toBeTruthy(); // the scanner field is there next to the live camera
      expect(screen.queryByRole('button', { name: /photo/i })).toBeNull();
      expect(document.querySelector('input[type="file"]')).toBeNull();
    } finally {
      if (original) Object.defineProperty(navigator, 'mediaDevices', original);
      else Reflect.deleteProperty(navigator, 'mediaDevices');
    }
  });

  /** A fake camera: a stream with one video track that has a torch. */
  function fakeCamera() {
    const track = { stop: vi.fn(), getCapabilities: () => ({ torch: true }), getSettings: () => ({ deviceId: 'cam-back' }), applyConstraints: vi.fn(() => Promise.resolve()) };
    const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
    const getUserMedia = vi.fn(() => Promise.resolve(stream));
    const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia, enumerateDevices: () => Promise.resolve([]) }, configurable: true });
    return {
      getUserMedia,
      track,
      restore: () => {
        if (original) Object.defineProperty(navigator, 'mediaDevices', original);
        else Reflect.deleteProperty(navigator, 'mediaDevices');
      },
    };
  }

  it('on a SECURE page the live camera opens by itself (rear camera, torch offered), scans continuously and a read opens the quantity panel', async () => {
    setSession({ id: 's1', name: 'Sample inventory' });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    const camera = fakeCamera();
    const p = product({ barcodes: [{ id: 'b1', barcode: '5901234123457', unitsPerScan: 1, label: null }], primaryBarcode: '5901234123457' });
    const scan = vi.spyOn(scanApi, 'scan').mockResolvedValue({ status: 'FOUND', barcode: '5901234123457', product: p, matchedBarcode: '5901234123457', unitsPerScan: 1 } as never);
    try {
      renderWithProviders(<ScannerPage />);
      // no button to press: the camera starts on its own, on the rear camera
      await waitFor(() => expect(camera.getUserMedia).toHaveBeenCalledTimes(1));
      expect((camera.getUserMedia.mock.calls[0] as unknown as [MediaStreamConstraints])[0].video).toMatchObject({ facingMode: { ideal: 'environment' } });
      expect(screen.getByTestId('scanner-video')).toBeTruthy();
      expect(await screen.findByRole('button', { name: 'Turn flashlight on' })).toBeTruthy(); // the torch, where the camera has one
      expect(screen.queryByTestId('https-card')).toBeNull(); // nothing to open: this IS the secure page
      expect(screen.getByTestId('scan-input')).toBeTruthy(); // the Bluetooth scanner field is there as an extra
      expect(screen.getByTestId('scanner-help-link').getAttribute('href')).toBe('/help/https');

      // the scan loop is running (camera ready, no sheet, nothing pending) and a read goes the normal way
      await waitFor(() => expect(vi.mocked(useScanLoop).mock.calls.at(-1)?.[1]).toBe(true));
      const onCodes = vi.mocked(useScanLoop).mock.calls.at(-1)?.[2] as (codes: DetectedCode[]) => void;
      act(() => onCodes([{ text: '5901234123457', format: 'ean_13' }]));
      await screen.findByTestId('quick-panel'); // the quantity panel opened by itself
      expect(scan).toHaveBeenCalledWith(expect.objectContaining({ barcode: '5901234123457', method: 'CAMERA', format: 'ean_13' }));
      // while the panel is open reading is paused, and the same code again is the 2.5 s duplicate: no second request
      await waitFor(() => expect(vi.mocked(useScanLoop).mock.calls.at(-1)?.[1]).toBe(false));
      act(() => onCodes([{ text: '5901234123457', format: 'ean_13' }]));
      expect(scan).toHaveBeenCalledTimes(1);
    } finally {
      camera.restore();
    }
  });

  it('on plain HTTP with HTTPS available: one big button "Open camera scanner" goes to the https address, with the first-time help; no camera, no photo', async () => {
    insecureAddress();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ status: 'ok', https: { port: 8443 } }), { status: 200, headers: { 'Content-Type': 'application/json' } }))));
    try {
      renderWithProviders(<ScannerPage />);
      const button = await screen.findByTestId('open-camera-scanner');
      expect(button.tagName).toBe('A');
      expect(button.getAttribute('href')).toBe(`https://${window.location.hostname}:8443/scanner`);
      expect(button.textContent).toBe('Open camera scanner');
      expect(screen.getByTestId('scanner-help-link').getAttribute('href')).toBe('/help/https');
      expect(screen.queryByTestId('scanner-video')).toBeNull();
      expect(document.querySelector('input[type="file"]')).toBeNull();
      expect(screen.queryByRole('button', { name: /photo/i })).toBeNull();
      expect(screen.getByTestId('scan-input')).toBeTruthy(); // the scanner gun still works here
      expect(screen.queryByText('Enable live scanning (1-minute setup)')).toBeNull(); // the old flag card is not needed any more
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('the fallback button speaks Hebrew: "פתח סורק מצלמה"', async () => {
    await i18n.changeLanguage('he');
    insecureAddress();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ status: 'ok', https: { port: 8443 } }), { status: 200, headers: { 'Content-Type': 'application/json' } }))));
    try {
      renderWithProviders(<ScannerPage />);
      expect((await screen.findByTestId('open-camera-scanner')).textContent).toBe('פתח סורק מצלמה');
    } finally {
      vi.unstubAllGlobals();
      await i18n.changeLanguage('en');
    }
  });

  it('on plain HTTP without HTTPS on the server there is no such button (typing and the scanner gun are the way in)', async () => {
    insecureAddress();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } }))));
    try {
      renderWithProviders(<ScannerPage />);
      await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
      expect(screen.queryByTestId('open-camera-scanner')).toBeNull();
      expect(screen.getByTestId('scan-input')).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a refused scan (no ACTIVE session any more) shows the reason and keeps the page usable', async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    setSession({ id: 's1', name: 'Sample inventory' });
    vi.spyOn(scanApi, 'scan').mockRejectedValue(new ApiError(409, 'SESSION_NOT_ACTIVE', 'no active session'));
    renderWithProviders(<ScannerPage />);
    await userEvent.type(await screen.findByLabelText('Barcode'), '12345');
    await userEvent.click(screen.getByRole('button', { name: 'Look up' }));
    expect(await screen.findByText('There is no active count, so the scan was not saved.')).toBeTruthy();
  });
});
