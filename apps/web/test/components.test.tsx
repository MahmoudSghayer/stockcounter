import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ProductDto, QuantityOperationResponse } from '@stockcounter/shared';
import { ApiError } from '../src/api/client';
import type { QuantityRequest } from '../src/api/products';
import { DataTable } from '../src/components/DataTable';
import type { DataTableColumn } from '../src/components/DataTable';
import { ProductForm } from '../src/components/ProductForm';
import { QuantityActionSheet } from '../src/components/QuantityActionSheet';
import i18n from '../src/i18n';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const PACK = '7290000000042';

function makeProduct(overrides: Partial<ProductDto> = {}): ProductDto {
  return {
    id: 'p1',
    countSessionId: 's1',
    primaryBarcode: '7290000000035',
    name: 'Beer 330ml',
    unitPriceAgorot: 490,
    quantity: 12,
    valueAgorot: 12 * 490,
    kind: 'UNIT',
    packSize: null,
    unitLabel: 'יחידה',
    version: 3,
    source: 'MANUAL',
    createdAt: '2026-12-06T10:00:00.000Z',
    createdById: 'u1',
    updatedAt: '2026-12-06T10:00:00.000Z',
    updatedById: 'u1',
    barcodes: [{ id: 'b1', barcode: '7290000000035', unitsPerScan: 1, label: null }],
    ...overrides,
  };
}

const withPack = (): ProductDto =>
  makeProduct({
    barcodes: [
      { id: 'b1', barcode: '7290000000035', unitsPerScan: 1, label: null },
      { id: 'b2', barcode: PACK, unitsPerScan: 6, label: '6-pack' },
    ],
  });

function okResult(product: ProductDto, qtyDelta: number): QuantityOperationResponse {
  return {
    product,
    qtyDelta,
    event: { id: 'e1' } as QuantityOperationResponse['event'],
  };
}

describe('DataTable', () => {
  interface Row {
    name: string;
    qty: number;
  }
  const columns: DataTableColumn<Row>[] = [
    { id: 'name', header: 'Name', accessor: (r) => r.name },
    { id: 'qty', header: 'Qty', accessor: (r) => r.qty, type: 'number', align: 'end' },
  ];
  const data: Row[] = [
    { name: 'Olive Oil', qty: 10 },
    { name: 'Milk', qty: 9 },
    { name: 'Tahini', qty: 100 },
  ];
  const names = () => screen.getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[0]?.textContent);

  it('renders headers and rows', () => {
    render(<DataTable data={data} columns={columns} />);
    expect(screen.getByRole('columnheader', { name: /Name/ })).toBeTruthy();
    expect(names()).toEqual(['Olive Oil', 'Milk', 'Tahini']);
    expect(screen.getByText('3 rows')).toBeTruthy();
  });

  it('sorts text ascending then descending, and numbers numerically', async () => {
    const user = userEvent.setup();
    render(<DataTable data={data} columns={columns} />);
    await user.click(screen.getByRole('button', { name: /Name/ }));
    expect(names()).toEqual(['Milk', 'Olive Oil', 'Tahini']);
    await user.click(screen.getByRole('button', { name: /Name/ }));
    expect(names()).toEqual(['Tahini', 'Olive Oil', 'Milk']);

    await user.click(screen.getByRole('button', { name: /Qty/ }));
    expect(names()).toEqual(['Milk', 'Olive Oil', 'Tahini']); // 9 < 10 < 100 (not "10" < "100" < "9")
    expect(screen.getByRole('columnheader', { name: /Qty/ }).getAttribute('aria-sort')).toBe('ascending');
  });

  it('filters rows with the search box and says so when nothing matches', async () => {
    const user = userEvent.setup();
    render(<DataTable data={data} columns={columns} />);
    await user.type(screen.getByRole('searchbox'), 'oli');
    expect(names()).toEqual(['Olive Oil']);
    await user.clear(screen.getByRole('searchbox'));
    await user.type(screen.getByRole('searchbox'), 'zzz');
    expect(screen.getByText('Nothing matches your search.')).toBeTruthy();
  });

  it('honours initialSort, onRowClick and a hidden search box', async () => {
    const onRowClick = vi.fn();
    const user = userEvent.setup();
    render(<DataTable data={data} columns={columns} initialSort={{ id: 'qty', desc: true }} searchable={false} onRowClick={onRowClick} />);
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(names()).toEqual(['Tahini', 'Olive Oil', 'Milk']);
    await user.click(screen.getByText('Milk'));
    expect(onRowClick).toHaveBeenCalledWith({ name: 'Milk', qty: 9 });
  });

  it('shows the empty message', () => {
    render(<DataTable data={[]} columns={columns} />);
    expect(screen.getByText('No data to show.')).toBeTruthy();
  });
});

describe('QuantityActionSheet', () => {
  const setup = (product: ProductDto, extra: { scannedBarcode?: string; submit?: ReturnType<typeof vi.fn> } = {}) => {
    const submit =
      extra.submit ??
      vi.fn((_id: string, body: QuantityRequest) => Promise.resolve(okResult({ ...product, quantity: product.quantity + 1 }, 1 + 0 * Object.keys(body).length)));
    const onApplied = vi.fn();
    const onClose = vi.fn();
    render(
      <QuantityActionSheet
        open
        product={product}
        {...(extra.scannedBarcode ? { scannedBarcode: extra.scannedBarcode } : {})}
        method="CAMERA"
        onClose={onClose}
        onApplied={onApplied}
        submit={submit as never}
      />,
    );
    return { submit, onApplied, onClose, user: userEvent.setup() };
  };

  it('shows the product summary with ILS values', () => {
    setup(makeProduct());
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('7290000000035')).toBeTruthy();
    expect(within(dialog).getByText('12')).toBeTruthy();
    expect(within(dialog).getByText(/4\.90/)).toBeTruthy();
    expect(within(dialog).getByText(/58\.80/)).toBeTruthy(); // 12 x 4.90
  });

  it('Add 1 sends ADD amount 1 with a clientOpId and the scan method, then closes', async () => {
    const { submit, onApplied, onClose, user } = setup(makeProduct());
    await user.click(screen.getByRole('button', { name: 'Add 1' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(submit).toHaveBeenCalledTimes(1);
    const [id, body] = submit.mock.calls[0] as [string, Record<string, unknown>];
    expect(id).toBe('p1');
    expect(body).toMatchObject({ op: 'ADD', amount: 1, method: 'CAMERA' });
    expect(typeof body.clientOpId).toBe('string');
    expect(onApplied).toHaveBeenCalled();
  });

  it('a scanned pack barcode turns Add 1 into "Add 1 pack (+6)" and sends packs + barcodeUsed', async () => {
    const { submit, user } = setup(withPack(), { scannedBarcode: PACK });
    expect(screen.getByText(/Pack barcode scanned: 6-pack/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Add 1 pack \(\+6\)/ }));
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0]?.[1]).toMatchObject({ op: 'ADD', packs: 1, barcodeUsed: PACK });
    // Contract: with a pack barcode the client sends packs/singles, NEVER a plain amount (the server rejects it).
    expect(submit.mock.calls[0]?.[1]).not.toHaveProperty('amount');
  });

  it('never sends amount/quantity together with a pack barcode (Add N, Set, Correct on a product with packs)', async () => {
    const { submit, user } = setup(withPack(), { scannedBarcode: PACK });
    await user.click(screen.getByRole('button', { name: 'Add another amount' }));
    await user.clear(screen.getByLabelText('Packs'));
    await user.type(screen.getByLabelText('Packs'), '1');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(submit).toHaveBeenCalled());
    const body = submit.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(body).toMatchObject({ op: 'ADD', packs: 1, singles: 0, barcodeUsed: PACK });
    expect(body).not.toHaveProperty('amount');
  });

  it('Add N: packs + singles inputs for a product with linked packs', async () => {
    const { submit, user } = setup(withPack());
    await user.click(screen.getByRole('button', { name: 'Add another amount' }));
    await user.clear(screen.getByLabelText('Packs'));
    await user.type(screen.getByLabelText('Packs'), '2');
    await user.clear(screen.getByLabelText('Single units'));
    await user.type(screen.getByLabelText('Single units'), '3');
    expect(screen.getByText('After this: 27 units')).toBeTruthy(); // 12 + 2x6 + 3
    await user.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0]?.[1]).toMatchObject({ op: 'ADD', packs: 2, singles: 3, barcodeUsed: PACK });
  });

  it('Add N can also remove', async () => {
    const { submit, user } = setup(makeProduct());
    await user.click(screen.getByRole('button', { name: 'Add another amount' }));
    await user.clear(screen.getByLabelText('Amount (units)'));
    await user.type(screen.getByLabelText('Amount (units)'), '4');
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0]?.[1]).toMatchObject({ op: 'REMOVE', amount: 4 });
  });

  it('Set counted sends SET with the current version as expectedVersion', async () => {
    const { submit, user } = setup(makeProduct());
    await user.click(screen.getByRole('button', { name: 'Set counted quantity' }));
    const input = screen.getByLabelText('The right quantity (units)');
    await user.clear(input);
    await user.type(input, '20');
    await user.click(screen.getByRole('button', { name: 'Set to 20' }));
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0]?.[1]).toMatchObject({ op: 'SET', quantity: 20, expectedVersion: 3 });
  });

  it('Correct needs a reason', async () => {
    const { submit, user } = setup(makeProduct());
    await user.click(screen.getByRole('button', { name: 'Correct quantity' }));
    await user.click(screen.getByRole('button', { name: /Correct to/ }));
    expect(screen.getByRole('alert').textContent).toContain('reason');
    expect(submit).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('Reason for the correction'), 'recount');
    await user.click(screen.getByRole('button', { name: /Correct to/ }));
    await waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0]?.[1]).toMatchObject({ op: 'CORRECT', reason: 'recount', expectedVersion: 3 });
  });

  it('handles a 409 conflict: asks "still set it to Z?" and re-sends with the new version and a new clientOpId', async () => {
    const current = makeProduct({ quantity: 14, version: 4, valueAgorot: 14 * 490 });
    const submit = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, 'VERSION_CONFLICT', 'conflict', {
          current,
          lastChange: { userId: 'u2', username: 'dana', displayName: 'Dana', at: '2026-12-06T10:15:00.000Z', action: 'QTY_ADD' },
        }),
      )
      .mockResolvedValueOnce(okResult({ ...current, quantity: 20, version: 5 }, 6));
    const { onClose, user } = setup(makeProduct(), { submit });

    await user.click(screen.getByRole('button', { name: 'Set counted quantity' }));
    const input = screen.getByLabelText('The right quantity (units)');
    await user.clear(input);
    await user.type(input, '20');
    await user.click(screen.getByRole('button', { name: 'Set to 20' }));

    const alert = await screen.findByRole('alertdialog');
    expect(within(alert).getByText(/Dana changed the quantity to 14/)).toBeTruthy();
    expect(within(alert).getByText('Still set it to 20?')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    await user.click(within(alert).getByRole('button', { name: 'Yes, set 20' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(submit).toHaveBeenCalledTimes(2);
    const first = submit.mock.calls[0]?.[1] as Record<string, unknown>;
    const second = submit.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(first).toMatchObject({ op: 'SET', quantity: 20, expectedVersion: 3 });
    expect(second).toMatchObject({ op: 'SET', quantity: 20, expectedVersion: 4 });
    expect(second.clientOpId).not.toBe(first.clientOpId);
  });

  it('keeps the same clientOpId when retrying after a network failure', async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(0, 'NETWORK', 'offline'))
      .mockResolvedValueOnce(okResult(makeProduct({ quantity: 13 }), 1));
    const { onClose, user } = setup(makeProduct(), { submit });
    await user.click(screen.getByRole('button', { name: 'Add 1' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Cannot reach the server');
    await user.click(screen.getByRole('button', { name: 'Add 1' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const ids = submit.mock.calls.map((call) => (call[1] as { clientOpId: string }).clientOpId);
    expect(ids[0]).toBe(ids[1]);
  });

  it('explains a negative-quantity rejection', async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(422, 'NEGATIVE_QUANTITY', 'negative', { current: makeProduct({ quantity: 2 }), attemptedQuantity: -3 }));
    const { user } = setup(makeProduct(), { submit });
    await user.click(screen.getByRole('button', { name: 'Add another amount' }));
    await user.clear(screen.getByLabelText('Amount (units)'));
    await user.type(screen.getByLabelText('Amount (units)'), '5');
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect((await screen.findByRole('alert')).textContent).toContain('below zero');
  });

  it('renders nothing when closed or without a product', () => {
    const { container } = render(<QuantityActionSheet open={false} product={makeProduct()} onClose={() => undefined} />);
    expect(container.innerHTML).toBe('');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('ProductForm', () => {
  it('submits a single product with the price converted to agorot', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText('Product name'), 'Olive Oil 1L');
    await user.type(screen.getByLabelText('Price per unit (₪)'), '35.90');
    await user.click(screen.getByRole('button', { name: /^Carton/ }));
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith({ mode: 'single', barcode: '7290001', name: 'Olive Oil 1L', unitPriceAgorot: 3590, unitLabel: 'קרטון' });
  });

  it('validates the fields before submitting', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ProductForm onSubmit={onSubmit} />);
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    expect(screen.getByText('Enter a barcode.')).toBeTruthy();
    expect(screen.getByText('Enter a product name.')).toBeTruthy();
    expect(screen.getByText('Invalid price. For example 35.90')).toBeTruthy();
    expect(screen.getByText('Choose a unit of measure.')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('will not save without a confirmed unit: the default is only suggested, the worker must tap one', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText('Product name'), 'Rice');
    await user.type(screen.getByLabelText('Price per unit (₪)'), '9');
    // a single product suggests "Unit": outlined, NOT chosen
    const suggested = screen.getByRole('button', { name: /^Unit/ });
    expect(suggested.getAttribute('aria-pressed')).toBe('false');
    expect(suggested.textContent).toContain('Suggested');
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    expect(screen.getByText('Choose a unit of measure.')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
    await user.click(suggested);
    expect(screen.getByRole('button', { name: /^Unit/ }).getAttribute('aria-pressed')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ unitLabel: 'יחידה' })));
  });

  it('a pack suggests "Pack", and "Other" takes free text such as kg', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ProductForm initial={{ barcode: '7290002' }} onSubmit={onSubmit} />);
    await user.click(screen.getByLabelText('Standalone pack'));
    expect(screen.getByRole('button', { name: /^Pack/ }).textContent).toContain('Suggested');
    expect(screen.getByRole('button', { name: /^Unit/ }).textContent).not.toContain('Suggested');
    await user.type(screen.getByLabelText('Product name'), 'Flour');
    await user.type(screen.getByLabelText('Price per pack (₪)'), '5');
    await user.click(screen.getByRole('button', { name: 'Other' }));
    await user.type(screen.getByLabelText('Other unit'), 'kg');
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ mode: 'standalonePack', unitLabel: 'kg' })));
  });

  it('standalone pack asks for the pack size and prices per pack', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ProductForm initial={{ barcode: '7290002' }} onSubmit={onSubmit} />);
    await user.click(screen.getByLabelText('Standalone pack'));
    await user.type(screen.getByLabelText('Product name'), 'Cola 6-pack');
    await user.type(screen.getByLabelText('Price per pack (₪)'), '27');
    expect(screen.getByLabelText<HTMLInputElement>('Units in the pack').value).toBe('6');
    await user.click(screen.getByRole('button', { name: /^Pack/ }));
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith({ mode: 'standalonePack', barcode: '7290002', name: 'Cola 6-pack', unitPriceAgorot: 2700, packSize: 6, unitLabel: 'מארז' });
  });

  it('pack of an existing product: search, pick, enter units per pack', async () => {
    const onSubmit = vi.fn();
    const searchProducts = vi.fn(() => Promise.resolve([makeProduct({ id: 'p9', name: 'Beer 330ml' })]));
    const user = userEvent.setup();
    render(<ProductForm initial={{ barcode: PACK }} onSubmit={onSubmit} searchProducts={searchProducts} />);
    await user.click(screen.getByLabelText('Pack of an existing product'));
    expect(screen.queryByLabelText('Product name')).toBeNull();
    await user.type(screen.getByLabelText('Find the existing product'), 'beer');
    await user.click(await screen.findByRole('button', { name: /Beer 330ml/ }, { timeout: 2000 }));
    expect(screen.getByText('Selected: Beer 330ml')).toBeTruthy();
    await user.type(screen.getByLabelText('Label (optional)'), '6-pack');
    await user.click(screen.getByRole('button', { name: 'Link the pack' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith({ mode: 'packOfExisting', barcode: PACK, productId: 'p9', unitsPerScan: 6, label: '6-pack' });
    expect(searchProducts).toHaveBeenCalledWith('beer');
  });

  it('requires an existing product and at least 2 units per pack', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ProductForm initial={{ barcode: PACK, mode: 'packOfExisting' }} onSubmit={onSubmit} searchProducts={() => Promise.resolve([])} />);
    await user.clear(screen.getByLabelText('Units in the pack'));
    await user.type(screen.getByLabelText('Units in the pack'), '1');
    await user.click(screen.getByRole('button', { name: 'Link the pack' }));
    expect(screen.getByText('Choose an existing product.')).toBeTruthy();
    expect(screen.getByText('Units in the pack must be between 2 and 1000.')).toBeTruthy();
    await user.clear(screen.getByLabelText('Units in the pack'));
    await user.type(screen.getByLabelText('Units in the pack'), '1001');
    await user.click(screen.getByRole('button', { name: 'Link the pack' }));
    expect(screen.getByText('Units in the pack must be between 2 and 1000.')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('shows the server error and disables the buttons while submitting', () => {
    render(<ProductForm initial={{ barcode: '7290003' }} onSubmit={() => undefined} submitting error="This barcode already exists in the session." />);
    expect(screen.getByRole('alert').textContent).toContain('already exists');
    expect(screen.getByRole('button', { name: /Saving/ }).hasAttribute('disabled')).toBe(true);
  });
});
