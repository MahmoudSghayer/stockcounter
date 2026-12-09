import { readFileSync, existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setSetting } from '../src/db/app-settings.js';
import { createReferenceLookup } from '../src/modules/reference/lookup-service.js';
import type { ReferenceLookupService } from '../src/modules/reference/lookup-service.js';
import type { FetchLike } from '../src/modules/reference/net/http.js';
import { USER_AGENT } from '../src/modules/reference/net/http.js';
import type { UpcItemDbClient } from '../src/modules/reference/live/upcitemdb.js';
import { WIZSTORE_USAGE_KEY } from '../src/modules/reference/live/wizstore.js';
import { SpacedLimiter } from '../src/modules/reference/net/limits.js';
import { deleteStaleRows, rebuildSearchIndex, searchIndexInSync, upsertRecords } from '../src/modules/reference/store.js';
import type { ReferenceRecord } from '../src/modules/reference/store.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createFakeFetch, createTestClock, gtin13, jsonResponse, offlineError } from './helpers/reference-fixtures.js';
import type { FakeFetch, TestClock } from './helpers/reference-fixtures.js';

const STAMP = new Date('2026-12-07T00:00:00.000Z');
const BAMBA = '7290000066318';
const COLA = '5449000000996';
const KEY = 'fake_test_key_DO_NOT_LEAK_0123456789';

type Source = Parameters<typeof upsertRecords>[1];

function seed(t: TestApp, source: Source, records: Array<Partial<ReferenceRecord> & { gtin: string }>, stamp = STAMP): Promise<number> {
  return upsertRecords(t.prisma, source, records.map((r) => ({ sourceUpdatedAt: STAMP, ...r })), stamp);
}

const created: ReferenceLookupService[] = [];

/** These tests count the calls of the two Israeli live sources: UPCitemdb (tested on its own below) stays silent. */
const silentUpcItemDb: UpcItemDbClient = {
  lookup: () => Promise.resolve(null),
  usedToday: () => Promise.resolve(0),
  clearCache: () => undefined,
  flush: () => Promise.resolve(),
};

function makeLookup(t: TestApp, fake: FakeFetch, clock: TestClock, config: { wizstoreApiKey: string | null } = { wizstoreApiKey: null }): ReferenceLookupService {
  const lookup = createReferenceLookup({ prisma: t.prisma, config, fetchImpl: fake.fetch, clock, upcitemdb: silentUpcItemDb });
  created.push(lookup);
  return lookup;
}

/** Let pending WizStore counter writes finish before the database file is deleted (Windows keeps it locked). */
async function closeApp(t: TestApp): Promise<void> {
  await Promise.all(created.splice(0).map((lookup) => lookup.wizstore.flush()));
  await t.close();
}

const noNetwork = (): FakeFetch =>
  createFakeFetch(() => {
    throw new Error('the network must not be touched in this test');
  });

describe('local table: store, FTS5 search and lookups', () => {
  let t: TestApp;
  const clock = createTestClock('2026-12-07T08:00:00Z');
  const fake = noNetwork();
  let lookup: ReferenceLookupService;

  beforeAll(async () => {
    t = await createTestApp();
    lookup = makeLookup(t, fake, clock);
    await setSetting(t.prisma, 'reference.barcodeOfIsrael.enabled', true, null); // off by default until the owner turns the export on
    await seed(t, 'PRICE_FILE', [
      { gtin: BAMBA, nameHe: 'במבה אסם נוגט 60 גרם', manufacturer: 'אסם', sizeText: '60 גרם', retailPriceAgorot: 590, chainName: 'שופרסל' },
      { gtin: COLA, nameHe: 'קוקה קולה 1.5 ליטר', manufacturer: 'קוקה קולה', sizeText: '1.5 ליטר', retailPriceAgorot: 950, chainName: 'קרפור' },
      { gtin: gtin13('729000000001'), nameHe: 'שמן זית כתית מעולה', manufacturer: 'יד מרדכי', sizeText: '750 מיליליטר' },
      { gtin: gtin13('729000000002'), nameEn: 'Chocolate Spread Crème', brand: 'Nestlé' },
    ]);
    await seed(t, 'OPEN_FOOD_FACTS', [
      { gtin: BAMBA, nameHe: 'במבה', nameEn: 'Bamba', brand: 'Osem', sizeText: '60 g' },
      { gtin: gtin13('729000000003'), nameHe: 'חלב 3% תנובה', brand: 'תנובה', sizeText: '1 ליטר' },
    ]);
    await seed(t, 'BARCODE_OF_ISRAEL', [
      { gtin: BAMBA, nameHe: 'במבה', brand: 'Osem' },
      { gtin: gtin13('729000000004'), nameHe: 'ממרח שוקולד', brand: 'שטראוס' },
    ]);
  });
  afterAll(async () => {
    await closeApp(t);
  });

  it('finds products by Hebrew and English names, prefixes, several words, niqqud, quotes and unit spellings', async () => {
    const names = async (text: string, limit = 10): Promise<string[]> => (await lookup.searchByName(text, limit)).map((h) => h.name);
    expect(await names('במבה')).toContain('במבה אסם נוגט 60 גרם');
    expect(await names('במב')).toContain('במבה אסם נוגט 60 גרם'); // prefix: search-as-you-type
    expect(await names('בָּמְבָּה אסם')).toEqual(['במבה אסם נוגט 60 גרם']); // niqqud, two words
    expect(await names('במבה 60 ג׳')).toContain('במבה אסם נוגט 60 גרם'); // ג׳ ≙ גרם
    expect(await names('במבה 60gr')).toContain('במבה אסם נוגט 60 גרם');
    expect((await names('קוקה קולה 1,5 ל'))[0]).toBe('קוקה קולה 1.5 ליטר'); // 1,5 ל ≙ 1.5 ליטר
    expect(await names('שמנ זית')).toEqual(['שמן זית כתית מעולה']); // final letters: ן ≙ נ
    expect(await names('שמן זית')).toEqual(['שמן זית כתית מעולה']);
    expect(await names('חלב 3%')).toEqual(['חלב 3% תנובה']);
    expect(await names('creme')).toEqual(['Chocolate Spread Crème']); // Latin accents folded
    expect(await names('nestle')).toEqual(['Chocolate Spread Crème']); // the brand is searchable too
    expect(await names('זית מעולה כתית')).toEqual(['שמן זית כתית מעולה']); // word order does not matter
  });

  it('falls back to "any word" and to a substring scan, and returns nothing for nothing', async () => {
    const names = async (text: string): Promise<string[]> => (await lookup.searchByName(text, 10)).map((h) => h.name);
    expect(await names('במבה פיצה')).toContain('במבה אסם נוגט 60 גרם'); // one word unknown: still finds the bamba
    expect(await names('ocol')).toEqual(['Chocolate Spread Crème']); // middle of a word
    expect(await names('zzzzqqqq')).toEqual([]);
    expect(await names('!!! ??')).toEqual([]);
  });

  it('returns one hit per GTIN (its best source), limited, with source, attribution and live=false', async () => {
    const hits = await lookup.searchByName('במבה', 10);
    expect(hits.filter((h) => h.gtin === BAMBA)).toHaveLength(1);
    expect(hits.every((h) => !h.live && h.attribution.label.length > 0)).toBe(true);
    expect(await lookup.searchByName('ממרח', 1)).toHaveLength(1);
    const many = await lookup.searchByName('במבה ממרח שמן קולה חלב', 2);
    expect(many.length).toBeLessThanOrEqual(2);
  });

  it('merges one barcode across sources: one hit per source, best first, a mirror repeat of the Open Food Facts name dropped', async () => {
    const hits = await lookup.lookupBarcode(BAMBA);
    expect(hits.map((h) => h.source)).toEqual(['PRICE_FILE', 'OPEN_FOOD_FACTS']); // BarcodeOfIsrael repeated the OFF name: deduped
    const priceHit = hits[0];
    expect(priceHit).toMatchObject({
      gtin: BAMBA,
      name: 'במבה אסם נוגט 60 גרם',
      brand: 'אסם',
      sizeText: '60 גרם',
      retailPriceAgorot: 590,
      chainName: 'שופרסל',
      live: false,
    });
    expect(priceHit?.attribution.label).toMatch(/מחירון|price/i);
    expect(hits[1]).toMatchObject({ name: 'במבה', brand: 'Osem', live: false });
    expect(hits[1]?.attribution.label).toContain('Open Food Facts');
    expect(hits[1]?.retailPriceAgorot).toBeUndefined(); // price only where a source has one
  });

  it('keeps a BarcodeOfIsrael hit when it is the only source, and when its name differs', async () => {
    const only = await lookup.lookupBarcode(gtin13('729000000004'));
    expect(only.map((h) => h.source)).toEqual(['BARCODE_OF_ISRAEL']);
    await seed(t, 'BARCODE_OF_ISRAEL', [{ gtin: COLA, nameHe: 'קולה בקבוק', brand: 'CC' }]);
    expect((await lookup.lookupBarcode(COLA)).map((h) => h.source)).toEqual(['PRICE_FILE', 'BARCODE_OF_ISRAEL']);
  });

  it('hides the rows of a source the owner switched off', async () => {
    await setSetting(t.prisma, 'reference.openFoodFacts.enabled', false, null);
    // without the Open Food Facts hit the BarcodeOfIsrael mirror is no longer a repeat, so it shows
    expect((await lookup.lookupBarcode(BAMBA)).map((h) => h.source)).toEqual(['PRICE_FILE', 'BARCODE_OF_ISRAEL']);
    expect(await lookup.searchByName('חלב 3%', 5)).toEqual([]);
    await setSetting(t.prisma, 'reference.openFoodFacts.enabled', true, null);
    expect((await lookup.searchByName('חלב 3%', 5)).length).toBe(1);
  });

  it('answers "not found" with [] and never touches the network when the table has the barcode', async () => {
    await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', false, null);
    expect(await lookup.lookupBarcode(gtin13('999999999999'))).toEqual([]);
    expect(fake.calls).toHaveLength(0);
    await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', true, null);
    expect((await lookup.lookupBarcode(BAMBA)).length).toBe(2);
    expect(fake.calls).toHaveLength(0); // a local hit never reaches the live sources
  });

  it('keeps the FTS index in step with updates, stale deletes and a rebuild', async () => {
    const g = gtin13('729000000010');
    await seed(t, 'PRICE_FILE', [{ gtin: g, nameHe: 'ספגטי ברילה' }]);
    expect((await lookup.searchByName('ספגטי', 5)).map((h) => h.gtin)).toEqual([g]);
    await seed(t, 'PRICE_FILE', [{ gtin: g, nameHe: 'פסטה פנה' }]); // the same row, renamed
    expect(await lookup.searchByName('ספגטי', 5)).toEqual([]);
    expect((await lookup.searchByName('פנה', 5)).map((h) => h.gtin)).toEqual([g]);

    const later = new Date('2026-12-08T00:00:00.000Z');
    await seed(t, 'PRICE_FILE', [{ gtin: BAMBA, nameHe: 'במבה אסם נוגט 60 גרם' }], later); // touched by the later run
    const removed = await deleteStaleRows(t.prisma, 'PRICE_FILE', later); // everything else of that source is stale
    expect(removed).toBeGreaterThan(0);
    expect(await lookup.searchByName('פנה', 5)).toEqual([]);
    expect(await searchIndexInSync(t.prisma)).toBe(true);
    await rebuildSearchIndex(t.prisma);
    expect(await searchIndexInSync(t.prisma)).toBe(true);
    expect((await lookup.searchByName('במבה', 5)).length).toBeGreaterThan(0);
  });

  it('upserts in batches: a few thousand rows, the same barcode twice in one batch, one row per (gtin, source)', async () => {
    const records: Array<Partial<ReferenceRecord> & { gtin: string }> = [];
    for (let i = 0; i < 1500; i += 1) records.push({ gtin: gtin13(String(710000000000 + i)), nameHe: `מוצר בדיקה ${i}`, retailPriceAgorot: 100 + i });
    records.push({ gtin: records[0]?.gtin ?? '', nameHe: 'מוצר בדיקה כפול' }); // duplicate inside the batch
    expect(await seed(t, 'GS1', records)).toBe(1501);
    expect(await t.prisma.barcodeReference.count({ where: { source: 'GS1' } })).toBe(1500);
    expect(await searchIndexInSync(t.prisma)).toBe(true);
    await setSetting(t.prisma, 'reference.gs1.enabled', true, null);
    const [top] = await lookup.searchByName('בדיקה כפול', 5);
    expect(top).toMatchObject({ gtin: records[0]?.gtin, name: 'מוצר בדיקה כפול' }); // the later duplicate won, the row exists once
    await setSetting(t.prisma, 'reference.gs1.enabled', false, null);
  });
});

describe('live lookups: BarcodeOfIsrael, then WizStore', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await closeApp(t);
  });

  const boiRecord = { barcode: BAMBA, name: 'במבה', brand: 'אסם', category: 'food', image: 'https://x/y.jpg', source: 'Open Food Facts', is_israeli_729: true, supplier_verified: false };

  it('asks BarcodeOfIsrael after a local miss, normalized, with the generic User-Agent, and tags the hit as live', async () => {
    const clock = createTestClock('2026-12-07T08:00:00Z');
    const fake = createFakeFetch(() => jsonResponse(200, boiRecord));
    const lookup = makeLookup(t, fake, clock);
    const hits = await lookup.lookupBarcode(BAMBA);
    expect(hits).toEqual([
      {
        gtin: BAMBA,
        source: 'BARCODE_OF_ISRAEL',
        name: 'במבה',
        brand: 'אסם',
        attribution: { label: 'BarcodeOfIsrael', url: 'https://barcodeofisrael.co.il' },
        live: true,
      },
    ]); // only the fields of the contract: no image, category, source_url...
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.url).toBe(`https://barcodeofisrael.co.il/api/v1/barcode/${BAMBA}`);
    expect(fake.calls[0]?.headers['user-agent']).toBe(USER_AGENT);
    expect(USER_AGENT).toBe('StockCounter/1.0 (personal, non-commercial)');
    expect(await lookup.lookupBarcode(BAMBA)).toHaveLength(1);
    expect(fake.calls).toHaveLength(1); // cached for a while
  });

  it('handles the BarcodeOfIsrael status codes: 400, 404, 403 and an unreadable 200 are "not found"; 503 pauses the source', async () => {
    const clock = createTestClock('2026-12-07T08:00:00Z');
    const status = new Map<string, number>();
    const fake = createFakeFetch((url) => {
      const code = url.pathname.split('/').pop() ?? '';
      const s = status.get(code) ?? 200;
      return s === 200 ? new Response('<html>not json</html>', { status: 200 }) : jsonResponse(s, { error: 'x' });
    });
    const lookup = makeLookup(t, fake, clock);
    const codes = [gtin13('729111000001'), gtin13('729111000002'), gtin13('729111000003'), gtin13('729111000004')];
    status.set(codes[0] ?? '', 400);
    status.set(codes[1] ?? '', 404);
    status.set(codes[2] ?? '', 403); // commercial-only record
    // codes[3] answers 200 with a body that is not JSON
    for (const code of codes) expect(await lookup.lookupBarcode(code), code).toEqual([]);
    const before = fake.calls.length;
    for (const code of codes.slice(0, 3)) await lookup.lookupBarcode(code); // negative answers are remembered...
    expect(fake.calls.length).toBe(before); // ...so none of them is asked twice

    const sick = gtin13('729111000005');
    status.set(sick, 503);
    expect(await lookup.lookupBarcode(sick)).toEqual([]);
    const afterOutage = fake.calls.length;
    expect(await lookup.lookupBarcode(gtin13('729111000006'))).toEqual([]); // paused: not even asked
    expect(fake.calls.length).toBe(afterOutage);
    clock.advance(61_000);
    expect(await lookup.lookupBarcode(gtin13('729111000006'))).toEqual([]); // asked again after the pause
    expect(fake.calls.length).toBe(afterOutage + 1);
  });

  it('keeps to 1 request per second and skips the live source rather than making a scanner wait too long', async () => {
    const clock = createTestClock('2026-12-07T08:00:00Z');
    const stamps: number[] = [];
    const fake = createFakeFetch(() => {
      stamps.push(clock.now());
      return jsonResponse(404, { error: 'not_found' });
    });
    const lookup = makeLookup(t, fake, clock);
    const codes = Array.from({ length: 4 }, (_, i) => gtin13(`7292220000${String(i).padStart(2, '0')}`));
    for (const code of codes) await lookup.lookupBarcode(code); // one scanner, one barcode after the other
    expect(stamps).toEqual([0, 1000, 2000, 3000].map((offset) => Date.parse('2026-12-07T08:00:00Z') + offset));
  });

  it('refuses a request instead of queueing it behind more than 3 seconds of waiting', async () => {
    const waits: number[] = [];
    const idle = { now: () => 1_000_000, sleep: (ms: number) => { waits.push(ms); return Promise.resolve(); } };
    const limiter = new SpacedLimiter(1000, idle);
    const results = await Promise.all(Array.from({ length: 6 }, () => limiter.acquire(3000)));
    expect(results).toEqual([true, true, true, true, false, false]); // waits of 0, 1, 2, 3 s are fine; 4 s and 5 s are refused
    expect(waits).toEqual([1000, 2000, 3000]);
  });

  it('survives being offline: network errors give [] (no throw), the source pauses, and it recovers', async () => {
    const clock = createTestClock('2026-12-07T08:00:00Z');
    let online = false;
    const fake = createFakeFetch(() => {
      if (!online) throw offlineError();
      return jsonResponse(200, boiRecord);
    });
    const lookup = makeLookup(t, fake, clock, { wizstoreApiKey: KEY });
    await setSetting(t.prisma, 'reference.wizstore.enabled', true, null);
    try {
      expect(await lookup.lookupBarcode(BAMBA)).toEqual([]); // BarcodeOfIsrael fails, WizStore fails: still [], no exception
      const calls = fake.calls.length;
      expect(calls).toBe(2);
      expect(await lookup.lookupBarcode(BAMBA)).toEqual([]);
      expect(fake.calls.length).toBe(calls); // both sources are paused: the scanner is not slowed down
      online = true;
      clock.advance(61_000);
      expect((await lookup.lookupBarcode(BAMBA)).map((h) => h.source)).toEqual(['BARCODE_OF_ISRAEL']);
    } finally {
      await setSetting(t.prisma, 'reference.wizstore.enabled', false, null);
    }
  });

  it('treats a timeout like being offline', async () => {
    const clock = createTestClock('2026-12-07T08:00:00Z');
    const fake = createFakeFetch(() => {
      throw new DOMException('The operation timed out', 'TimeoutError');
    });
    const lookup = makeLookup(t, fake, clock);
    expect(await lookup.lookupBarcode(BAMBA)).toEqual([]);
    expect(await lookup.lookupBarcode(COLA)).toEqual([]);
    expect(fake.calls).toHaveLength(1);
  });

  it('respects the switch: BarcodeOfIsrael live off means no request', async () => {
    const clock = createTestClock('2026-12-07T08:00:00Z');
    const fake = noNetwork();
    const lookup = makeLookup(t, fake, clock);
    await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', false, null);
    try {
      expect(await lookup.lookupBarcode(BAMBA)).toEqual([]);
      expect(fake.calls).toHaveLength(0);
    } finally {
      await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', true, null);
    }
  });
});

describe('WizStore: live only, budgeted, cached for at most 24 h, never stored', () => {
  let t: TestApp;
  const wizProduct = (name = 'במבה נוגט 60 גרם') => ({
    as_of: '2026-12-07',
    source: 'WizStore (wizstore.co.il)',
    attribution: { required: true, text: 'מקור: WizStore (wizstore.co.il)', link: 'https://wizstore.co.il' },
    data: {
      code: BAMBA,
      name,
      manufacturer: 'אסם',
      chains: 32,
      stores: 2151,
      min_shelf: 3.3,
      median_shelf: 6.5,
      max_shelf: 9.9,
      url: 'https://wizstore.co.il/p/7290100687109',
      per_chain: [
        { chain_name: 'שופרסל', min_shelf: 4.5, median_shelf: 6.5 },
        { chain_name: 'רמי לוי', min_shelf: 3.3, median_shelf: 5.9 },
      ],
      history_90d: [{ d: '2026-12-01', median_shelf: 6.4, min_shelf: 3.3 }],
    },
  });

  beforeAll(async () => {
    t = await createTestApp();
    await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', false, null); // isolate WizStore
    await setSetting(t.prisma, 'reference.wizstore.enabled', true, null);
  });
  afterAll(async () => {
    await closeApp(t);
  });

  it('calls only the documented product endpoint with the key in x-api-key, and returns a hint with the attribution', async () => {
    const clock = createTestClock('2026-12-07T08:00:00Z');
    const fake = createFakeFetch(() => jsonResponse(200, wizProduct()));
    const lookup = makeLookup(t, fake, clock, { wizstoreApiKey: KEY });
    const hits = await lookup.lookupBarcode(BAMBA);
    expect(hits).toEqual([
      {
        gtin: BAMBA,
        source: 'WIZSTORE',
        name: 'במבה נוגט 60 גרם',
        brand: 'אסם',
        retailPriceAgorot: 650, // the median shelf price, a hint only
        chainName: 'רמי לוי', // the chain with the lowest shelf price
        attribution: { label: 'מקור: WizStore', url: 'https://wizstore.co.il' },
        live: true,
      },
    ]);
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0];
    expect(call?.url).toBe(`https://wizstore.co.il/api/v1/products/${BAMBA}`);
    expect(call?.headers['x-api-key']).toBe(KEY);
    expect(call?.headers['user-agent']).toBe(USER_AGENT);
    expect(call?.url).not.toContain(KEY); // never in the URL
    for (const c of fake.calls) expect(new URL(c.url).pathname.startsWith('/api/v1/products/')).toBe(true); // never /p/ or /search
    expect(JSON.stringify(hits)).not.toContain(KEY);
  });

  it('does nothing without a key or while switched off', async () => {
    const clock = createTestClock('2026-12-07T08:00:00Z');
    const noKey = noNetwork();
    expect(await makeLookup(t, noKey, clock, { wizstoreApiKey: null }).lookupBarcode(BAMBA)).toEqual([]);
    expect(await makeLookup(t, noKey, clock, { wizstoreApiKey: '' }).lookupBarcode(BAMBA)).toEqual([]);
    expect(noKey.calls).toHaveLength(0);
    await setSetting(t.prisma, 'reference.wizstore.enabled', false, null);
    try {
      const off = noNetwork();
      expect(await makeLookup(t, off, clock, { wizstoreApiKey: KEY }).lookupBarcode(BAMBA)).toEqual([]);
      expect(off.calls).toHaveLength(0);
    } finally {
      await setSetting(t.prisma, 'reference.wizstore.enabled', true, null);
    }
    expect(await makeLookup(t, noKey, clock, { wizstoreApiKey: null }).wizstoreKeyConfigured()).toBe(false);
    expect(await makeLookup(t, noKey, clock, { wizstoreApiKey: KEY }).wizstoreKeyConfigured()).toBe(true);
  });

  it('only runs after BarcodeOfIsrael had nothing, and the first live hit wins (no WizStore call is spent)', async () => {
    await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', true, null);
    try {
      const clock = createTestClock('2026-12-07T08:00:00Z');
      const fake = createFakeFetch((url) =>
        url.hostname === 'barcodeofisrael.co.il' ? jsonResponse(200, { name: 'במבה', brand: 'אסם' }) : jsonResponse(200, wizProduct()),
      );
      const lookup = makeLookup(t, fake, clock, { wizstoreApiKey: KEY });
      expect((await lookup.lookupBarcode(BAMBA)).map((h) => h.source)).toEqual(['BARCODE_OF_ISRAEL']);
      expect(fake.calls.map((c) => new URL(c.url).hostname)).toEqual(['barcodeofisrael.co.il']);
      expect(await lookup.wizstore.usedToday()).toBe(0);

      const miss = createFakeFetch((url) => (url.hostname === 'barcodeofisrael.co.il' ? jsonResponse(404, { error: 'not_found' }) : jsonResponse(200, wizProduct())));
      const second = makeLookup(t, miss, clock, { wizstoreApiKey: KEY });
      expect((await second.lookupBarcode(COLA)).map((h) => h.source)).toEqual(['WIZSTORE']);
      expect(miss.calls.map((c) => new URL(c.url).hostname)).toEqual(['barcodeofisrael.co.il', 'wizstore.co.il']);
    } finally {
      await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', false, null);
    }
  });

  it('enforces the daily budget before calling, counts per Israeli day, and keeps the count across a restart', async () => {
    const clock = createTestClock('2026-12-20T12:00:00Z'); // 14:00 in Israel, a day no other test used
    await setSetting(t.prisma, 'reference.wizstore.dailyBudget', 3, null);
    const fake = createFakeFetch(() => jsonResponse(404, { error: 'not_found' }));
    const lookup = makeLookup(t, fake, clock, { wizstoreApiKey: KEY });
    const codes = Array.from({ length: 6 }, (_, i) => gtin13(`7293330000${String(i).padStart(2, '0')}`));
    for (const code of codes) expect(await lookup.lookupBarcode(code)).toEqual([]);
    expect(fake.calls).toHaveLength(3); // the 4th, 5th and 6th were never sent
    expect(await lookup.wizstore.usedToday()).toBe(3);
    await lookup.wizstore.flush();
    const row = await t.prisma.appSetting.findUnique({ where: { key: WIZSTORE_USAGE_KEY } });
    expect(JSON.parse(row?.value ?? '{}')).toEqual({ day: '2026-12-20', count: 3 });

    // a "restart": a new client starts from the persisted counter, so the budget still holds
    const restarted = makeLookup(t, fake, clock, { wizstoreApiKey: KEY });
    expect(await restarted.wizstore.usedToday()).toBe(3);
    expect(await restarted.lookupBarcode(gtin13('729333000099'))).toEqual([]);
    expect(fake.calls).toHaveLength(3);

    // 22:30 UTC on the 7th = 00:30 on the 8th in Israel: a new day, a fresh budget
    clock.advance(10.5 * 3_600_000);
    expect(await restarted.wizstore.usedToday()).toBe(0);
    expect(await restarted.lookupBarcode(gtin13('729333000098'))).toEqual([]);
    expect(fake.calls).toHaveLength(4);
    await setSetting(t.prisma, 'reference.wizstore.dailyBudget', 800, null);
  });

  it('a budget of 0 means no calls at all', async () => {
    const clock = createTestClock('2026-12-07T12:00:00Z');
    await setSetting(t.prisma, 'reference.wizstore.dailyBudget', 0, null);
    const fake = noNetwork();
    expect(await makeLookup(t, fake, clock, { wizstoreApiKey: KEY }).lookupBarcode(BAMBA)).toEqual([]);
    expect(fake.calls).toHaveLength(0);
    await setSetting(t.prisma, 'reference.wizstore.dailyBudget', 800, null);
  });

  it('stays under WizStore\'s 60 calls per minute', async () => {
    const clock = createTestClock('2099-01-01T12:00:00Z'); // a day of its own: the counter is per Israeli day
    await setSetting(t.prisma, 'reference.wizstore.dailyBudget', 1000, null);
    const fake = createFakeFetch(() => jsonResponse(404, { error: 'not_found' }));
    const lookup = makeLookup(t, fake, clock, { wizstoreApiKey: KEY });
    for (let i = 0; i < 70; i += 1) await lookup.lookupBarcode(gtin13(`7294440000${String(i).padStart(2, '0')}`));
    expect(fake.calls.length).toBe(50);
    clock.advance(61_000);
    await lookup.lookupBarcode(gtin13('729444000099'));
    expect(fake.calls.length).toBe(51);
    await setSetting(t.prisma, 'reference.wizstore.dailyBudget', 800, null);
  });

  it('caches an answer in memory for at most 24 h, and never past the next daily data refresh (15:00 Israel time)', async () => {
    // fetched at 16:00 Israel time (14:00Z): the data refreshes at 15:00 next day, 23 h later
    const clock = createTestClock('2026-12-10T14:00:00Z');
    const fake = createFakeFetch(() => jsonResponse(200, wizProduct()));
    const lookup = makeLookup(t, fake, clock, { wizstoreApiKey: KEY });
    await lookup.lookupBarcode(BAMBA);
    await lookup.lookupBarcode(BAMBA);
    expect(fake.calls).toHaveLength(1); // cached
    clock.advance(22 * 3_600_000 + 59 * 60_000);
    await lookup.lookupBarcode(BAMBA);
    expect(fake.calls).toHaveLength(1); // 22 h 59 min: still cached
    clock.advance(2 * 60_000);
    await lookup.lookupBarcode(BAMBA);
    expect(fake.calls).toHaveLength(2); // past 15:00 the next day: asked again

    // fetched at 10:00 Israel time: the data refreshes the same day at 15:00, 5 h later
    const morning = createTestClock('2026-12-11T08:00:00Z');
    const fake2 = createFakeFetch(() => jsonResponse(200, wizProduct()));
    const lookup2 = makeLookup(t, fake2, morning, { wizstoreApiKey: KEY });
    await lookup2.lookupBarcode(BAMBA);
    morning.advance(4 * 3_600_000 + 59 * 60_000);
    await lookup2.lookupBarcode(BAMBA);
    expect(fake2.calls).toHaveLength(1);
    morning.advance(2 * 60_000);
    await lookup2.lookupBarcode(BAMBA);
    expect(fake2.calls).toHaveLength(2);

    // whatever the hour it was fetched, nothing is served 24 h later
    for (let hour = 0; hour < 24; hour += 1) {
      const c = createTestClock(`2026-12-12T${String(hour).padStart(2, '0')}:07:00Z`);
      const f = createFakeFetch(() => jsonResponse(200, wizProduct()));
      const l = makeLookup(t, f, c, { wizstoreApiKey: KEY });
      await l.lookupBarcode(BAMBA);
      c.advance(24 * 3_600_000);
      await l.lookupBarcode(BAMBA);
      expect(f.calls.length, `hour ${hour}`).toBe(2);
    }
  });

  it('remembers "unknown" for the same time, and pauses after 401 (bad key), 429 and server errors', async () => {
    const clock = createTestClock('2026-12-13T08:00:00Z');
    const answers = new Map<string, Response>();
    const fake = createFakeFetch((url) => answers.get(url.pathname.split('/').pop() ?? '') ?? jsonResponse(404, { error: 'not_found' }));
    const lookup = makeLookup(t, fake, clock, { wizstoreApiKey: KEY });
    const unknown = gtin13('729555000001');
    await lookup.lookupBarcode(unknown);
    await lookup.lookupBarcode(unknown);
    expect(fake.calls).toHaveLength(1);

    answers.set(gtin13('729555000002'), jsonResponse(401, { error: 'unauthorized' }));
    await lookup.lookupBarcode(gtin13('729555000002'));
    const n = fake.calls.length;
    await lookup.lookupBarcode(gtin13('729555000003'));
    expect(fake.calls.length).toBe(n); // paused for a while after a rejected key
    clock.advance(11 * 60_000);
    await lookup.lookupBarcode(gtin13('729555000003'));
    expect(fake.calls.length).toBe(n + 1);

    answers.set(gtin13('729555000004'), jsonResponse(429, { error: 'rate' }, { 'retry-after': '120' }));
    await lookup.lookupBarcode(gtin13('729555000004'));
    const m = fake.calls.length;
    clock.advance(60_000);
    await lookup.lookupBarcode(gtin13('729555000005'));
    expect(fake.calls.length).toBe(m); // 120 s pause from Retry-After
    clock.advance(61_000);
    await lookup.lookupBarcode(gtin13('729555000005'));
    expect(fake.calls.length).toBe(m + 1);
  });

  it('NEVER persists anything from WizStore: no table rows, no product text and no key anywhere in the database files', async () => {
    const clock = createTestClock('2026-12-14T08:00:00Z');
    const marker = 'מוצר-סודי-של-וויזסטור-12345';
    const fake = createFakeFetch(() => jsonResponse(200, wizProduct(marker)));
    const lookup = makeLookup(t, fake, clock, { wizstoreApiKey: KEY });
    const before = await t.prisma.barcodeReference.count();
    const hits = await lookup.lookupBarcode(gtin13('729666000001'));
    expect(hits[0]?.name).toBe(marker);
    await lookup.wizstore.flush();

    expect(await t.prisma.barcodeReference.count()).toBe(before);
    expect(await t.prisma.barcodeReference.count({ where: { source: 'WIZSTORE' } })).toBe(0);
    const settings = await t.prisma.appSetting.findMany();
    expect(JSON.stringify(settings)).not.toContain('וויזסטור');
    expect(JSON.stringify(settings)).not.toContain(KEY);
    const usage = settings.find((s) => s.key === WIZSTORE_USAGE_KEY);
    expect(Object.keys(JSON.parse(usage?.value ?? '{}') as object).sort()).toEqual(['count', 'day']); // a counter, nothing else

    // the raw files too (the WAL may still hold pages): the product text and the key appear nowhere
    for (const suffix of ['', '-wal']) {
      const file = `${t.dbFile}${suffix}`;
      if (!existsSync(file)) continue;
      const bytes = readFileSync(file);
      for (const needle of [Buffer.from(marker, 'utf8'), Buffer.from(marker, 'utf16le'), Buffer.from(KEY, 'utf8'), Buffer.from('רמי לוי', 'utf8')]) {
        expect(bytes.includes(needle), `${suffix || 'main'} file contains ${needle.toString('utf8').slice(0, 12)}`).toBe(false);
      }
    }
  });
});

describe('fetch typing', () => {
  it('FetchLike is the shape the tests inject', () => {
    const f: FetchLike = () => Promise.resolve(new Response('x'));
    expect(typeof f).toBe('function');
  });
});
