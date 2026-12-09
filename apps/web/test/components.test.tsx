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
    unitLabel: '1/1',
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

describe('ProductForm (a plain product: name, unit price, unit of measure)', () => {
  const fill = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByLabelText('Product name'), 'Olive Oil 1L');
    await user.type(screen.getByLabelText('Price per unit (₪)'), '35.90');
  };

  it('has no product type: no selector, no pack size, no existing-product search', () => {
    render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={() => undefined} />);
    expect(screen.queryByText('Product type')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByLabelText('Standalone pack')).toBeNull();
    expect(screen.queryByLabelText('Pack of an existing product')).toBeNull();
    expect(screen.queryByLabelText('Units in the pack')).toBeNull();
    expect(screen.queryByLabelText('Find the existing product')).toBeNull();
    expect(screen.queryByLabelText('Price per pack (₪)')).toBeNull();
    expect(screen.getByLabelText('Barcode')).toBeTruthy();
    expect(screen.getByLabelText('Product name')).toBeTruthy();
    expect(screen.getByLabelText('Price per unit (₪)')).toBeTruthy();
  });

  it('offers exactly 1/1, 1/6, 1/24 and a custom 1/__ (the old יחידה / מארז / קרטון / אחר buttons are gone)', () => {
    render(<ProductForm onSubmit={() => undefined} />);
    const picker = within(screen.getByTestId('unit-picker'));
    expect(picker.getAllByRole('button').map((b) => b.textContent?.replace(/Default$/, ''))).toEqual(['1/1', '1/6', '1/24', '1/__']);
    for (const old of [/^Unit/, /^Pack/, /^Carton/, /^Other/, /יחידה/, /מארז/, /קרטון/, /אחר/]) {
      expect(picker.queryByRole('button', { name: old })).toBeNull();
    }
  });

  it('submits a plain product with the price converted to agorot and no type or pack fields', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
    await fill(user);
    await user.click(screen.getByRole('button', { name: '1/6' }));
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith({ barcode: '7290001', name: 'Olive Oil 1L', unitPriceAgorot: 3590, unitLabel: '1/6' });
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

  it('1/1 is highlighted as the default, but the worker must still confirm it', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
    await user.type(screen.getByLabelText('Product name'), 'Rice');
    await user.type(screen.getByLabelText('Price per unit (₪)'), '9');
    const def = screen.getByRole('button', { name: /^1\/1/ });
    expect(def.getAttribute('aria-pressed')).toBe('false'); // outlined and labelled, NOT chosen
    expect(def.textContent).toContain('Default');
    expect(screen.getByRole('button', { name: '1/6' }).textContent).not.toContain('Default');
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    expect(screen.getByText('Choose a unit of measure.')).toBeTruthy();
    expect(onSubmit).not.toHaveBeenCalled();
    await user.click(def);
    expect(screen.getByRole('button', { name: /^1\/1/ }).getAttribute('aria-pressed')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ unitLabel: '1/1' })));
  });

  it('1/24 is a quick button too', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
    await fill(user);
    await user.click(screen.getByRole('button', { name: '1/24' }));
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ unitLabel: '1/24' })));
  });

  describe('the custom "1/__" button (digits only, 1 to 999)', () => {
    const open = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(screen.getByRole('button', { name: '1/__' }));
      return screen.getByLabelText<HTMLInputElement>('The number after 1/ (whole number, 1 to 999)');
    };

    it('4 becomes "1/4" and 8 becomes "1/8", from a numeric keypad', async () => {
      for (const [digits, label] of [['4', '1/4'], ['8', '1/8'], ['999', '1/999'], ['1', '1/1']] as const) {
        const onSubmit = vi.fn();
        const user = userEvent.setup();
        const { unmount } = render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
        await fill(user);
        const input = await open(user);
        expect(input.getAttribute('inputmode')).toBe('numeric');
        await user.type(input, digits);
        await user.click(screen.getByRole('button', { name: 'Save product' }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ unitLabel: label })));
        unmount();
      }
    });

    it('letters and symbols are rejected as they are typed', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
      await fill(user);
      const input = await open(user);
      await user.type(input, 'abc');
      expect(input.value).toBe('');
      await user.type(input, '-+.,/ ק"ג');
      expect(input.value).toBe('');
      await user.type(input, '1a2b');
      expect(input.value).toBe('12');
      await user.click(screen.getByRole('button', { name: 'Save product' }));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ unitLabel: '1/12' })));
    });

    it('letters only leave nothing chosen, so the form cannot be saved', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
      await fill(user);
      await user.type(await open(user), 'xyz');
      await user.click(screen.getByRole('button', { name: 'Save product' }));
      expect(screen.getByText('Choose a unit of measure.')).toBeTruthy();
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it.each([['0'], ['00'], ['000'], ['1000'], ['07']])('"%s" is rejected: an error shows and the form cannot be saved', async (digits) => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
      await fill(user);
      await user.type(await open(user), digits);
      expect(screen.getByText('Enter a whole number from 1 to 999 (digits only).')).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Save product' }));
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('an error goes away once the number is valid, and a quick button replaces the custom value', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<ProductForm initial={{ barcode: '7290001' }} onSubmit={onSubmit} />);
      await fill(user);
      const input = await open(user);
      await user.type(input, '0');
      expect(screen.getByText('Enter a whole number from 1 to 999 (digits only).')).toBeTruthy();
      await user.clear(input);
      await user.type(input, '5');
      expect(screen.queryByText('Enter a whole number from 1 to 999 (digits only).')).toBeNull();
      await user.click(screen.getByRole('button', { name: '1/6' }));
      await user.click(screen.getByRole('button', { name: 'Save product' }));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ unitLabel: '1/6' })));
    });
  });

  it('shows the server error and disables the buttons while submitting', () => {
    render(<ProductForm initial={{ barcode: '7290003' }} onSubmit={() => undefined} submitting error="This barcode already exists in the session." />);
    expect(screen.getByRole('alert').textContent).toContain('already exists');
    expect(screen.getByRole('button', { name: /Saving/ }).hasAttribute('disabled')).toBe(true);
  });
});
