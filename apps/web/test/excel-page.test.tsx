import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CountSessionDto, ImportBatchDto, ImportRowDto } from '@stockcounter/shared';
import i18n from '../src/i18n';
import { json, renderAt, stubServer } from './stub-server';
import type { Handler } from './stub-server';

const session: CountSessionDto = {
  id: 's1',
  name: 'December count',
  status: 'ACTIVE',
  createdById: 'u1',
  createdByName: 'Test ADMIN',
  createdAt: '2026-12-01T08:00:00.000Z',
  startedAt: '2026-12-01T08:00:00.000Z',
  endedAt: null,
  copiedFromId: null,
  totals: { productCount: 1, unitCount: 10, valueAgorot: 6900 },
};

const rows: ImportRowDto[] = [
  { rowNumber: 2, status: 'VALID', reasons: [], warnings: [], rawBarcode: '7290000000012', barcode: '7290000000012', name: 'Fresh milk', unitPriceAgorot: 690, quantity: 24, packBarcode: null, unitsPerPack: null, duplicateOfRow: null, existing: null },
  {
    rowNumber: 3,
    status: 'EXISTS',
    reasons: [],
    warnings: [],
    rawBarcode: '7290000000029',
    barcode: '7290000000029',
    name: 'Bread NEW',
    unitPriceAgorot: 1250,
    quantity: 5,
    packBarcode: null,
    unitsPerPack: null,
    duplicateOfRow: null,
    existing: { productId: 'p1', primaryBarcode: '7290000000029', name: 'Bread', unitPriceAgorot: 1000, quantity: 10, version: 0 },
  },
  {
    rowNumber: 4,
    status: 'INVALID',
    reasons: [{ code: 'INVALID_PRICE', message: 'bad price', params: { value: 'abc' } }],
    warnings: [{ code: 'LEADING_ZEROS_RESTORED', message: 'zero', params: { from: '12345678905', to: '012345678905' } }],
    rawBarcode: '12345678905',
    barcode: null,
    name: 'Cheese',
    unitPriceAgorot: null,
    quantity: 3,
    packBarcode: null,
    unitsPerPack: null,
    duplicateOfRow: null,
    existing: null,
  },
];

const batch: ImportBatchDto = {
  id: 'b1',
  fileName: 'count.xlsx',
  countSessionId: 's1',
  sessionName: 'December count',
  status: 'PREVIEW',
  createdAt: '2026-12-07T10:00:00.000Z',
  expiresAt: '2026-12-07T10:30:00.000Z',
  counts: { total: 3, valid: 1, invalid: 1, duplicateInFile: 0, exists: 1, withPackLink: 0 },
  columns: ['barcode', 'name', 'unitPrice', 'quantity'],
  ignoredColumns: ['Notes'],
  sheetName: 'Products',
  result: null,
};

const withActiveSession: Handler = (call) => (call.path === '/api/count-sessions/active' ? json(200, { session }) : undefined);

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openImport() {
  renderAt('/excel?tab=import');
  await screen.findByRole('heading', { name: 'Excel Import/Export', level: 1 }, { timeout: 5000 });
}

async function openCountBook() {
  renderAt('/excel');
  await screen.findByRole('heading', { name: 'Excel Import/Export', level: 1 }, { timeout: 5000 });
}

describe('Excel page tabs', () => {
  it('lists the count book first and import second, and opens the count book by default', async () => {
    stubServer('ADMIN', [withActiveSession, twoSessions]);
    await openCountBook();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Count book', 'Import']); // DOM order = tab order = reading order
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false');
    expect(await screen.findByTestId('notebook-export')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Choose an Excel file' })).toBeNull();
  });

  it('lists the tabs in Hebrew too: the count book first (the rightmost in RTL)', async () => {
    stubServer('ADMIN', [withActiveSession, twoSessions], 'he'); // the signed-in user's locale decides the language
    renderAt('/excel');
    await screen.findByTestId('notebook-export', undefined, { timeout: 5000 });
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['פנקס להדפסה', 'ייבוא']);
  });

  it('opens import from /excel?tab=import and switches between the tabs', async () => {
    stubServer('ADMIN', [withActiveSession, twoSessions]);
    await openImport();
    expect(screen.getByRole('tab', { name: 'Import' }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByRole('button', { name: 'Choose an Excel file' })).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Count book' }));
    expect(await screen.findByTestId('notebook-export')).toBeTruthy();
  });

  it('opens the count book from /excel?tab=notebook', async () => {
    stubServer('ADMIN', [withActiveSession, twoSessions]);
    renderAt('/excel?tab=notebook');
    expect(await screen.findByTestId('notebook-export', undefined, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Count book' }).getAttribute('aria-selected')).toBe('true');
  });
});

describe('Excel import page', () => {
  it('tells the user there is no active session and disables the file button', async () => {
    stubServer('ADMIN', []);
    await openImport();
    expect(await screen.findByText(/There is no active inventory session/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Choose an Excel file' }).disabled).toBe(true);
  });

  it('uploads a workbook, shows the preview with reasons, lets the user choose per row, and commits the decisions', async () => {
    const calls = stubServer('ADMIN', [
      withActiveSession,
      (call) => (call.method === 'POST' && call.path === '/api/excel/import/preview' ? json(201, { batch }) : undefined),
      (call) => (call.method === 'GET' && call.path === '/api/excel/import/b1/rows' ? json(200, { items: rows, total: 3, page: 1, pageSize: 50 }) : undefined),
      (call) =>
        call.method === 'POST' && call.path === '/api/excel/import/b1/commit'
          ? json(200, {
              result: {
                batchId: 'b1', operationId: 'op1', countSessionId: 's1', created: 1, updated: 1, updatedNameAndPrice: 0, replacedQuantity: 0, addedQuantity: 1,
                skippedExisting: 0, skippedInvalid: 1, skippedDuplicates: 0, conflicts: [], packLinksCreated: 0, totalRows: 3, committedAt: '2026-12-07T10:05:00.000Z',
              },
            })
          : undefined,
    ]);
    await openImport();
    const user = userEvent.setup();
    expect(await screen.findByText('The import goes into the active session: December count')).toBeTruthy();

    const file = new File([new Uint8Array([0x50, 0x4b, 3, 4])], 'count.xlsx', { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    await user.upload(screen.getByLabelText('Choose an Excel file', { selector: 'input' }), file);

    // the upload is multipart with the file in the `file` field
    expect(await screen.findByRole('heading', { name: 'Preview' })).toBeTruthy();
    const upload = calls.find((c) => c.path === '/api/excel/import/preview');
    expect(upload?.rawBody).toBeInstanceOf(FormData);
    expect(((upload?.rawBody as FormData).get('file') as File).name).toBe('count.xlsx');

    expect(await screen.findByText('Fresh milk')).toBeTruthy();
    expect(screen.getByText('Columns that were not recognised and are ignored: Notes')).toBeTruthy();
    expect(screen.getByText('Invalid price: abc (a ₪ amount with at most 2 decimals)')).toBeTruthy();
    expect(screen.getByText('Excel removed a leading zero: 12345678905 was read as 012345678905')).toBeTruthy();
    expect(screen.getByText(/In the session now: Bread/)).toBeTruthy();
    expect(screen.getByText('1 new products will be created, 0 existing products will change, and the rest are skipped.')).toBeTruthy();

    // the safe default: nothing existing changes
    expect(screen.getByLabelText('What to do with existing products')).toHaveProperty('value', 'SKIP');

    // a bulk choice, then a per-row exception
    await user.selectOptions(screen.getByLabelText('What to do with existing products'), 'ADD_QUANTITY');
    expect(screen.getByText('1 new products will be created, 1 existing products will change, and the rest are skipped.')).toBeTruthy();
    await user.selectOptions(screen.getByLabelText('Action 3'), 'SKIP');
    expect(screen.getByText('1 new products will be created, 0 existing products will change, and the rest are skipped.')).toBeTruthy();
    await user.selectOptions(screen.getByLabelText('Action 3'), '');
    expect(screen.getByText('1 new products will be created, 1 existing products will change, and the rest are skipped.')).toBeTruthy();

    // changing existing products asks for one more confirmation
    await user.click(screen.getByRole('button', { name: 'Confirm and import' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('1 existing products will change as you chose. Every change is recorded in the activity log.')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Yes, import' }));

    expect(await screen.findByText('Import finished')).toBeTruthy();
    expect(screen.getByText('1 new products created')).toBeTruthy();
    expect(screen.getByText('1 existing products updated')).toBeTruthy();
    const commit = calls.find((c) => c.path === '/api/excel/import/b1/commit');
    expect(commit?.body).toMatchObject({ defaultExistingAction: 'ADD_QUANTITY', overrides: {} });
    expect((commit?.body as { clientOpId: string }).clientOpId.length).toBeGreaterThan(8);
  });

  it('shows a translated reason when the upload is refused', async () => {
    stubServer('ADMIN', [
      withActiveSession,
      (call) =>
        call.path === '/api/excel/import/preview'
          ? json(400, { error: { code: 'BAD_REQUEST', message: 'x', details: { code: 'MISSING_COLUMNS', missing: ['unitPrice', 'quantity'], found: ['barcode', 'name'] } } })
          : undefined,
    ]);
    await openImport();
    const user = userEvent.setup();
    await screen.findByText('The import goes into the active session: December count');
    await user.upload(screen.getByLabelText('Choose an Excel file', { selector: 'input' }), new File(['x'], 'bad.xlsx'));
    expect(await screen.findByText('Required columns are missing: Unit Price, Quantity.')).toBeTruthy();
  });

});

const twoSessions: Handler = (call) =>
  call.path === '/api/count-sessions'
    ? json(200, { items: [{ ...session, id: 's0', name: 'November count', status: 'COMPLETED', createdAt: '2026-11-01T08:00:00.000Z' }, session], total: 2, page: 1, pageSize: 100 })
    : undefined;
const notebookFile: Handler = (call) =>
  call.path === '/api/excel/export/template'
    ? new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent('ספירת מלאי 2026 - December count - 2026-12-09.xlsx')}` },
      })
    : undefined;

describe('Excel count book tab (the only export)', () => {
  it('has one big button for the printable count book, for the active session, and no other export', async () => {
    const calls = stubServer('ADMIN', [withActiveSession, twoSessions, notebookFile]);
    URL.createObjectURL = vi.fn(() => 'blob:notebook');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await openCountBook();
    const user = userEvent.setup();
    expect(screen.queryByRole('tab', { name: 'Export' })).toBeNull();
    expect(screen.queryByRole('button', { name: /template/i })).toBeNull(); // the import template download is gone too
    const section = await screen.findByTestId('notebook-export');
    expect(within(section).getByRole('heading', { name: 'Printable count book' })).toBeTruthy();
    const select = within(section).getByLabelText<HTMLSelectElement>('Session');
    await waitFor(() => expect(select.value).toBe('s1'));
    expect(within(section).getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Download Excel file' })).toBeNull();
    await user.click(within(section).getByRole('button', { name: 'Download printable count book' }));
    expect(await screen.findByText('Notebook downloaded: ספירת מלאי 2026 - December count - 2026-12-09.xlsx')).toBeTruthy();
    expect(calls.find((c) => c.path === '/api/excel/export/template')?.query.get('countSessionId')).toBe('s1');
    expect(calls.some((c) => c.path === '/api/excel/export' || c.path === '/api/excel/import/template')).toBe(false);
  });

  it('downloads the session the user picks', async () => {
    const calls = stubServer('ADMIN', [withActiveSession, twoSessions, notebookFile]);
    URL.createObjectURL = vi.fn(() => 'blob:notebook');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await openCountBook();
    const user = userEvent.setup();
    await user.selectOptions(await screen.findByLabelText('Session'), 's0');
    await user.click(screen.getByRole('button', { name: 'Download printable count book' }));
    await screen.findByText(/Notebook downloaded/);
    expect(calls.find((c) => c.path === '/api/excel/export/template')?.query.get('countSessionId')).toBe('s0');
  });

  it('opens the count book on the session from a /excel?session=<id> link, not the import form', async () => {
    stubServer('ADMIN', [withActiveSession, twoSessions]);
    renderAt('/excel?session=s0');
    const select = await screen.findByLabelText<HTMLSelectElement>('Session', undefined, { timeout: 5000 });
    await waitFor(() => expect(select.value).toBe('s0'));
    expect(screen.getByRole('tab', { name: 'Count book' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Choose an Excel file' })).toBeNull();
  });

  it('opens the count book from /excel?tab=notebook&session=<id> and downloads that session', async () => {
    const calls = stubServer('ADMIN', [withActiveSession, twoSessions, notebookFile]);
    URL.createObjectURL = vi.fn(() => 'blob:book');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    renderAt('/excel?tab=notebook&session=s0');
    const section = await screen.findByTestId('notebook-export', undefined, { timeout: 5000 });
    await waitFor(() => expect(within(section).getByLabelText<HTMLSelectElement>('Session').value).toBe('s0'));
    await userEvent.setup().click(within(section).getByRole('button', { name: 'Download printable count book' }));
    await screen.findByText(/Notebook downloaded/);
    expect(calls.find((c) => c.path === '/api/excel/export/template')?.query.get('countSessionId')).toBe('s0');
  });

  it('shows an error when the download fails', async () => {
    stubServer('ADMIN', [
      withActiveSession,
      (call) => (call.path === '/api/count-sessions' ? json(200, { items: [session], total: 1, page: 1, pageSize: 100 }) : undefined),
      (call) => (call.path === '/api/excel/export/template' ? json(503, { error: { code: 'MAINTENANCE', message: 'maintenance' } }) : undefined),
    ]);
    await openCountBook();
    const user = userEvent.setup();
    await screen.findByLabelText('Session');
    await user.click(screen.getByRole('button', { name: 'Download printable count book' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});

describe('Excel page for a worker (role COUNTER)', () => {
  it('shows the not-allowed screen instead of the page and never calls an Excel endpoint', async () => {
    const calls = stubServer('COUNTER', [withActiveSession]);
    renderAt('/excel');
    const forbidden = i18n.t('forbidden.title', { ns: 'common', lng: 'en' });
    expect(await screen.findByRole('heading', { name: forbidden }, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Excel Import/Export' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Count book' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Choose an Excel file' })).toBeNull();
    expect(calls.some((c) => c.path.startsWith('/api/excel'))).toBe(false);
  });
});
