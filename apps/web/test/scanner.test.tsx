import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFERENCE_ATTRIBUTIONS } from '@stockcounter/shared';
import type { HistorySuggestion, ProductDto, ReferenceHit, ScanUnknownResponse } from '@stockcounter/shared';
import { ApiError } from '../src/api/client';
import { productsApi } from '../src/api/products';
import { useActiveSession } from '../src/api/sessions';
import { CameraErrorPanel } from '../src/features/scanner/CameraErrorPanel';
import ScannerPage from '../src/features/scanner/ScannerPage';
import { UnknownProductSheet } from '../src/features/scanner/UnknownProductSheet';
import { scanApi } from '../src/features/scanner/api';
import i18n from '../src/i18n';

vi.mock('../src/api/sessions', () => ({ useActiveSession: vi.fn() }));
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
    unitLabel: 'יחידה',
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

function openSheet(scan: ScanUnknownResponse, onCreated = vi.fn()) {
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

describe('UnknownProductSheet: suggestions first', () => {
  it('history: shows the earlier product and its session, and prefills name AND price (the owner\'s own data)', async () => {
    openSheet(unknownScan({ history }));
    expect(screen.getByText('Olive Oil 1L')).toBeTruthy();
    expect(screen.getByText(/Spring count/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Use these details' }));
    expect(screen.getByLabelText<HTMLInputElement>('Product name').value).toBe('Olive Oil 1L');
    expect(screen.getByLabelText<HTMLInputElement>(/Price per unit/).value).toBe('35.90');
  });

  it('reference data: attribution is shown, the name is prefilled, the PRICE STAYS EMPTY and the retail price is only a hint', async () => {
    openSheet(unknownScan({ reference: [referenceHit] }));
    expect(screen.getByRole('link', { name: /Open Food Facts/ }).getAttribute('href')).toBe('https://world.openfoodfacts.org');
    expect(screen.getByText(/Shelf price \(a hint only\): .*12\.90/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Use this name' }));
    expect(screen.getByLabelText<HTMLInputElement>('Product name').value).toBe('Kleenex Tissues 100 100 pcs');
    expect(screen.getByLabelText<HTMLInputElement>(/Price per unit/).value).toBe('');
    expect(screen.getByText(/Shelf price \(a hint only\): .*12\.90/)).toBeTruthy();
  });

  it('a former pack barcode whose unit product is in this count offers one tap to link it as a pack', async () => {
    const beer = product();
    const packHistory: HistorySuggestion = { ...history, name: 'Beer 330ml', unitsPerScan: 6, packLabel: '6-pack', primaryBarcode: beer.primaryBarcode, currentSessionProduct: beer };
    const { onCreated } = openSheet(unknownScan({ history: packHistory }));
    const addPackLink = vi.spyOn(productsApi, 'addPackLink').mockResolvedValue({ product: beer });

    await userEvent.click(screen.getByRole('button', { name: /Link as a pack of "Beer 330ml" \(×6\)/ }));
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Pack of an existing product' }).checked).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: /^Link/ }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ product: beer, barcode: '5901234123457' }));
    expect(addPackLink).toHaveBeenCalledWith('p1', expect.objectContaining({ barcode: '5901234123457', unitsPerScan: 6 }));
  });

  it('there is no photo and no AI step: the choices are the suggestions and typing the name', () => {
    openSheet(unknownScan({ history }));
    expect(screen.getByText('Olive Oil 1L')).toBeTruthy(); // the earlier-session suggestion
    expect(screen.queryByText(/photo|camera|recognis/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /photo|camera/i })).toBeNull();
    expect(document.querySelector('input[type="file"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Enter the details by hand' })).toBeTruthy();
  });
});

describe('UnknownProductSheet: creating the product', () => {
  it('creating a product that somebody else just added opens that product instead', async () => {
    const existing = product({ id: 'p7', primaryBarcode: '5901234123457' });
    vi.spyOn(productsApi, 'create').mockRejectedValue(new ApiError(409, 'DUPLICATE_BARCODE', 'exists'));
    vi.spyOn(scanApi, 'findByBarcode').mockResolvedValue({ product: existing, unitsPerScan: 1, matchedBarcode: '5901234123457' });
    const { onCreated } = openSheet(unknownScan());
    await userEvent.click(screen.getByRole('button', { name: 'Enter the details by hand' }));
    await userEvent.type(screen.getByLabelText('Product name'), 'Milk');
    await userEvent.type(screen.getByLabelText(/Price per unit/), '5');
    await userEvent.click(screen.getByRole('button', { name: /^Unit/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save product' }));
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
    const withUnit = { ...noUnit, unitLabel: 'קרטון', version: 2 };
    const update = vi.spyOn(productsApi, 'update').mockResolvedValue({ product: withUnit });
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(withUnit, 1));
    renderWithProviders(<ScannerPage />);
    await lookUp(UNIT);

    const gate = await screen.findByTestId('unit-gate');
    expect(screen.queryByTestId('quick-panel')).toBeNull();
    // big quick buttons + "Other"; the default for a single product is only suggested
    expect(within(gate).getByRole('button', { name: /^Unit/ }).getAttribute('aria-pressed')).toBe('false');
    expect(within(gate).getByRole('button', { name: /^Pack/ })).toBeTruthy();
    expect(within(gate).getByRole('button', { name: /^Carton/ })).toBeTruthy();
    expect(within(gate).getByRole('button', { name: 'Other' })).toBeTruthy();
    const confirm = within(gate).getByTestId('unit-confirm');
    expect((confirm as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(within(gate).getByRole('button', { name: /^Carton/ }));
    await userEvent.click(confirm);
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]?.[0]).toBe('p1');
    expect(update.mock.calls[0]?.[1]).toMatchObject({ unitLabel: 'קרטון', expectedVersion: 1 });
    expect(apply).not.toHaveBeenCalled();

    // now the normal quick panel, once
    expect(await screen.findByTestId('quick-panel')).toBeTruthy();
    expect(screen.queryByTestId('unit-gate')).toBeNull();
    await userEvent.click(screen.getByTestId('quick-plus-one'));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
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
    vi.spyOn(scanApi, 'scan').mockResolvedValue(unknownScan());
    const created = product({ id: 'p9', name: 'Milk', quantity: 0, valueAgorot: 0, primaryBarcode: UNIT, barcodes: [{ id: 'b9', barcode: UNIT, unitsPerScan: 1, label: null }] });
    vi.spyOn(productsApi, 'create').mockResolvedValue({ product: created, replayed: false });
    const apply = vi.spyOn(productsApi, 'applyQuantity').mockResolvedValue(answer(created, 1));
    renderWithProviders(<ScannerPage />);
    await lookUp(UNIT);

    await userEvent.click(await screen.findByRole('button', { name: 'Enter the details by hand' }));
    expect(screen.queryByLabelText(/quantity/i)).toBeNull();
    await userEvent.type(screen.getByLabelText('Product name'), 'Milk');
    await userEvent.type(screen.getByLabelText(/Price per unit/), '5');
    await userEvent.click(screen.getByRole('button', { name: /^Unit/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save product' }));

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
    const scan = vi.spyOn(scanApi, 'scan').mockResolvedValue(unknownScan({ history }));
    renderWithProviders(<ScannerPage />);

    scannerRead('5901234123457');
    expect(await screen.findByRole('heading', { name: 'New product' })).toBeTruthy();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledWith(expect.objectContaining({ barcode: '5901234123457', method: 'MANUAL' }));
    expect(typeof scan.mock.calls[0]?.[0].clientOpId).toBe('string');
    expect(screen.getByText('Olive Oil 1L')).toBeTruthy();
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
