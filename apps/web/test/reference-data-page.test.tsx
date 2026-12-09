import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReferenceHit, ReferenceSourceDto, ReferenceStatusResponse } from '@stockcounter/shared';
import { REFERENCE_ATTRIBUTIONS } from '@stockcounter/shared';
import { createQueryClient } from '../src/app/queryClient';
import ReferenceDataPage from '../src/features/reference-data/ReferenceDataPage';
import i18n from '../src/i18n';
import enReferenceData from '../src/i18n/en/reference-data.json';
import heReferenceData from '../src/i18n/he/reference-data.json';

function source(overrides: Partial<ReferenceSourceDto> & Pick<ReferenceSourceDto, 'id'>): ReferenceSourceDto {
  return {
    enabled: true,
    configured: true,
    lastSyncAt: null,
    lastSyncStatus: null,
    lastError: null,
    itemCount: 0,
    meta: null,
    progress: null,
    attribution: REFERENCE_ATTRIBUTIONS[overrides.id],
    ...overrides,
  };
}

function statusBody(overrides: Partial<ReferenceStatusResponse> = {}): ReferenceStatusResponse {
  const sources = [
    source({ id: 'PRICE_FILE', lastSyncAt: '2026-12-07T08:00:00.000Z', lastSyncStatus: 'OK', itemCount: 22669, meta: { products: 22669 } }),
    source({
      id: 'OPEN_FOOD_FACTS',
      lastSyncStatus: 'RUNNING',
      progress: { phase: 'IMPORTING', processed: 500, imported: 42, total: 1000, message: '12000 lines scanned', startedAt: '2026-12-07T08:00:00.000Z' },
    }),
    source({ id: 'BARCODE_OF_ISRAEL', enabled: false, lastSyncStatus: 'ERROR', lastError: 'HTTP 500 from barcodeofisrael.co.il' }),
    source({ id: 'GS1', enabled: false, configured: false }),
  ];
  return {
    sources,
    totalItems: 22669,
    syncing: true,
    live: {
      barcodeOfIsrael: { enabled: true },
      wizstore: { enabled: false, keyConfigured: false, dailyBudget: 800, usedToday: 12 },
      upcitemdb: { enabled: true, dailyBudget: 90, usedToday: 3 },
    },
    ...overrides,
  };
}

const idleStatus = (): ReferenceStatusResponse => statusBody({ syncing: false, sources: statusBody().sources.map((s) => ({ ...s, progress: null })) });

const priceHit: ReferenceHit = {
  gtin: '7290000066318',
  source: 'PRICE_FILE',
  name: 'במבה קלאסי 80 גרם',
  brand: 'אסם',
  sizeText: '80 גרם',
  retailPriceAgorot: 390,
  chainName: 'קרפור',
  attribution: REFERENCE_ATTRIBUTIONS.PRICE_FILE,
  live: false,
};
const liveHit: ReferenceHit = {
  gtin: '7290000066318',
  source: 'WIZSTORE',
  name: 'במבה נוגט',
  attribution: REFERENCE_ATTRIBUTIONS.WIZSTORE,
  live: true,
};

interface Call {
  method: string;
  path: string;
  body: unknown;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubApi(options: { status?: ReferenceStatusResponse; statusFails?: boolean } = {}): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, path: `${url.pathname}${url.search}`, body });
      if (url.pathname === '/api/reference/status') {
        return Promise.resolve(options.statusFails ? json(500, { error: { code: 'INTERNAL', message: 'boom' } }) : json(200, options.status ?? statusBody()));
      }
      if (url.pathname === '/api/reference/sync') return Promise.resolve(json(202, { started: ['PRICE_FILE'], skipped: [] }));
      if (url.pathname.startsWith('/api/reference/sources/')) return Promise.resolve(json(200, source({ id: 'GS1' })));
      if (url.pathname.startsWith('/api/reference/live/')) return Promise.resolve(json(200, options.status ?? statusBody()));
      if (url.pathname.startsWith('/api/reference/lookup/')) {
        return Promise.resolve(json(200, { gtin: url.pathname.split('/').pop(), hits: [priceHit, liveHit] }));
      }
      if (url.pathname === '/api/reference/search') return Promise.resolve(json(200, { hits: [priceHit] }));
      return Promise.resolve(json(404, { error: { code: 'NOT_FOUND', message: 'not stubbed' } }));
    }),
  );
  return calls;
}

function renderPage() {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <ReferenceDataPage />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await i18n.changeLanguage('he');
});

describe('Reference data admin page', () => {
  it('shows every source with its status, counts, progress and errors', async () => {
    stubApi();
    renderPage();
    const price = await screen.findByTestId('source-PRICE_FILE');
    expect(within(price).getByText('Price transparency files')).toBeTruthy();
    expect(within(price).getByTestId('status-PRICE_FILE').textContent).toBe('OK');
    expect(within(price).getByText('22,669')).toBeTruthy();

    const off = screen.getByTestId('source-OPEN_FOOD_FACTS');
    expect(within(off).getByTestId('status-OPEN_FOOD_FACTS').textContent).toBe('Updating');
    expect(within(off).getByText(/Importing/)).toBeTruthy();
    const bar = within(off).getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('50');

    const boi = screen.getByTestId('source-BARCODE_OF_ISRAEL');
    expect(within(boi).getByRole('alert').textContent).toContain('HTTP 500');
    expect(within(boi).getByRole('switch').getAttribute('aria-checked')).toBe('false');

    const gs1 = screen.getByTestId('source-GS1');
    expect(within(gs1).getByTestId('status-GS1').textContent).toBe('Not configured');
    expect(screen.getByText('22,669 items in the local database')).toBeTruthy();
  });

  it('starts a sync for one source or for all of them, and does not allow it for a source that is off or not configured', async () => {
    const user = userEvent.setup();
    const calls = stubApi({ status: idleStatus() });
    renderPage();
    const price = await screen.findByTestId('source-PRICE_FILE');

    expect(within(screen.getByTestId('source-BARCODE_OF_ISRAEL')).getByRole<HTMLButtonElement>('button', { name: 'Update now' }).disabled).toBe(true);
    expect(within(screen.getByTestId('source-GS1')).getByRole<HTMLButtonElement>('button', { name: 'Update now' }).disabled).toBe(true);

    await user.click(within(price).getByRole('button', { name: 'Update now' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/reference/sync')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ source: 'PRICE_FILE' });
    expect(await screen.findByRole('status')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Update all' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST').length).toBe(2));
    expect(calls.filter((c) => c.method === 'POST')[1]?.body).toEqual({});
  });

  it('disables "Update all" and every "Update now" while something is syncing', async () => {
    stubApi();
    renderPage();
    await screen.findByTestId('source-PRICE_FILE');
    const updating = screen.getAllByRole<HTMLButtonElement>('button', { name: 'Updating…' });
    expect(updating.length).toBeGreaterThanOrEqual(2); // "Update all" and the running source
    expect(updating.every((b) => b.disabled)).toBe(true);
    expect(within(screen.getByTestId('source-PRICE_FILE')).getByRole<HTMLButtonElement>('button', { name: 'Update now' }).disabled).toBe(false);
  });

  it('switches a source on and off through the API', async () => {
    const user = userEvent.setup();
    const calls = stubApi();
    renderPage();
    const boi = await screen.findByTestId('source-BARCODE_OF_ISRAEL');
    await user.click(within(boi).getByRole('switch'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.path).toBe('/api/reference/sources/BARCODE_OF_ISRAEL');
    expect(patch?.body).toEqual({ enabled: true });
  });

  it('shows the live sources, the key status and the daily budget, and saves a new budget', async () => {
    const user = userEvent.setup();
    const calls = stubApi();
    renderPage();
    const wizstore = await screen.findByTestId('live-wizstore');
    expect(within(wizstore).getByText('No key (WIZSTORE_API_KEY)')).toBeTruthy();
    expect(within(wizstore).getByText('12 of 800 calls used today')).toBeTruthy();
    const input = within(wizstore).getByLabelText<HTMLInputElement>('Daily budget');
    expect(within(wizstore).getByRole<HTMLButtonElement>('button', { name: 'Save budget' }).disabled).toBe(true);
    await user.clear(input);
    await user.type(input, '500');
    await user.click(within(wizstore).getByRole('button', { name: 'Save budget' }));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/reference/live/wizstore')).toBe(true));
    expect(calls.find((c) => c.path === '/api/reference/live/wizstore')?.body).toEqual({ dailyBudget: 500 });
    await user.click(within(screen.getByTestId('live-boi')).getByRole('switch'));
    await waitFor(() => expect(calls.some((c) => c.path === '/api/reference/live/barcodeOfIsrael')).toBe(true));
    expect(calls.find((c) => c.path === '/api/reference/live/barcodeOfIsrael')?.body).toEqual({ enabled: false });
  });

  it('shows UPCitemdb with its own budget, capped at the free trial limit', async () => {
    const user = userEvent.setup();
    const calls = stubApi();
    renderPage();
    const card = await screen.findByTestId('live-upcitemdb');
    expect(within(card).getByText('3 of 90 calls used today')).toBeTruthy();
    const input = within(card).getByLabelText<HTMLInputElement>('Daily budget');
    const save = within(card).getByRole<HTMLButtonElement>('button', { name: 'Save budget' });
    await user.clear(input);
    await user.type(input, '101');
    expect(save.disabled).toBe(true);
    await user.clear(input);
    await user.type(input, '40');
    await user.click(save);
    await waitFor(() => expect(calls.some((c) => c.path === '/api/reference/live/upcitemdb')).toBe(true));
    expect(calls.find((c) => c.path === '/api/reference/live/upcitemdb')?.body).toEqual({ dailyBudget: 40 });
  });

  it('still renders against a server that does not know UPCitemdb yet (before its restart)', async () => {
    const old = statusBody();
    stubApi({ status: { ...old, live: { barcodeOfIsrael: old.live.barcodeOfIsrael, wizstore: old.live.wizstore } as ReferenceStatusResponse['live'] } });
    renderPage();
    expect(await screen.findByTestId('live-wizstore')).toBeTruthy();
    expect(screen.queryByTestId('live-upcitemdb')).toBeNull();
  });

  it('tests a barcode: rejects an invalid one without calling the API, shows hits with source badges, live flag, price hint and attribution', async () => {
    const user = userEvent.setup();
    const calls = stubApi({ status: idleStatus() });
    renderPage();
    await screen.findByTestId('source-PRICE_FILE');
    const box = screen.getByLabelText('Barcode');
    await user.type(box, '7290000066319'); // wrong check digit
    await user.click(screen.getByRole('button', { name: 'Look up barcode' }));
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('not valid'))).toBe(true);
    expect(calls.some((c) => c.path.startsWith('/api/reference/lookup/'))).toBe(false);

    await user.clear(box);
    await user.type(box, '7290000066318');
    await user.click(screen.getByRole('button', { name: 'Look up barcode' }));
    const hits = await screen.findAllByTestId('hit');
    expect(hits).toHaveLength(2);
    expect(calls.some((c) => c.path === '/api/reference/lookup/7290000066318')).toBe(true);
    const first = hits[0];
    expect(first && within(first).getByText('במבה קלאסי 80 גרם')).toBeTruthy();
    expect(first && within(first).getByTestId('hit-source').textContent).toMatch(/Israeli price transparency/);
    expect(first && within(first).getByText('local')).toBeTruthy();
    expect(first && within(first).getByText(/₪3\.90/)).toBeTruthy(); // 390 agorot, shown as a hint
    expect(first && within(first).getByText(/Shelf price \(hint only\)/)).toBeTruthy();
    const second = hits[1];
    expect(second && within(second).getByText('live')).toBeTruthy();
    const link = second && within(second).getByRole('link');
    expect(link?.getAttribute('href')).toBe('https://wizstore.co.il');
    expect(link?.getAttribute('rel')).toContain('noopener');
  });

  it('searches by name, and refuses a one-character query', async () => {
    const user = userEvent.setup();
    const calls = stubApi({ status: idleStatus() });
    renderPage();
    await screen.findByTestId('source-PRICE_FILE');
    const name = screen.getByLabelText('Product name');
    await user.type(name, 'במבה');
    await user.click(screen.getByRole('button', { name: 'Search by name' }));
    expect((await screen.findAllByTestId('hit')).length).toBe(1);
    expect(calls.some((c) => c.path.startsWith('/api/reference/search?') && c.path.includes('limit=10'))).toBe(true);

    await user.clear(name);
    await user.type(name, 'x');
    await user.click(screen.getByRole('button', { name: 'Search by name' }));
    expect((await screen.findAllByRole('alert')).some((a) => a.textContent?.includes('at least two'))).toBe(true);
  });

  it('shows the required attributions: ODbL for Open Food Facts and BarcodeOfIsrael, and "Source: WizStore" with a link', async () => {
    stubApi();
    renderPage();
    const heading = await screen.findByRole('heading', { name: 'Sources and licences' });
    const section = heading.closest('section');
    expect(section).toBeTruthy();
    if (!section) return;
    const hrefs = within(section).getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(
      expect.arrayContaining(['https://opendatacommons.org/licenses/odbl/1-0/', 'https://wizstore.co.il', 'https://world.openfoodfacts.org', 'https://barcodeofisrael.co.il']),
    );
    expect(hrefs).toEqual(
      expect.arrayContaining([
        'https://world.openproductsfacts.org',
        'https://world.openbeautyfacts.org',
        'https://world.openpetfoodfacts.org',
        'https://www.upcitemdb.com',
      ]),
    );
    expect(within(section).getByRole('link', { name: 'Source: WizStore' })).toBeTruthy();
  });

  it('survives a failing status call with a message and a retry button, and the page itself still renders', async () => {
    const user = userEvent.setup();
    stubApi({ statusFails: true });
    renderPage();
    expect(await screen.findByText('Could not load the reference data status.', undefined, { timeout: 8000 })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Reference data', level: 1 })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
  });

  it('renders in Hebrew too', async () => {
    await i18n.changeLanguage('he');
    stubApi();
    renderPage();
    expect(await screen.findByRole('heading', { name: 'נתוני ייחוס', level: 1 })).toBeTruthy();
    expect(await screen.findByText('קבצי שקיפות מחירים')).toBeTruthy();
    expect(screen.getByText('מקור: WizStore')).toBeTruthy();
  });
});

describe('reference-data translations', () => {
  function keys(value: unknown, prefix = ''): string[] {
    if (typeof value !== 'object' || value === null) return [prefix];
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => keys(v, prefix ? `${prefix}.${k}` : k));
  }
  it('has the same keys in Hebrew and English', () => {
    expect(keys(enReferenceData).sort()).toEqual(keys(heReferenceData).sort());
  });
});
