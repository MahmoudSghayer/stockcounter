/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NameSuggestion } from '@stockcounter/shared';
import { setSetting } from '../src/db/app-settings.js';
import { createReferenceModule } from '../src/modules/reference/module.js';
import type { ReferenceModule } from '../src/modules/reference/module.js';
import { buildSearchText } from '../src/modules/reference/text.js';
import { backfillPhonetic, countPhoneticBacklog, upsertRecords } from '../src/modules/reference/store.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createFakeFetch, gtin13, offlineError } from './helpers/reference-fixtures.js';
import { createCountSession, createProduct, createUserAndLogin, opId } from './helpers/fixtures.js';

/**
 * Name autocomplete across Hebrew, Arabic and Latin spellings (GET /api/catalog/suggest): the "sounds like" key, the reference
 * index, the background job that indexes older rows, ranking, and speed on a large table.
 */

type Agent = ReturnType<TestApp['agent']>;

let t: TestApp;
let reference: ReferenceModule;
let admin: { user: { id: string }; agent: Agent };
let worker: { user: { id: string }; agent: Agent };
let n = 0;
const nextGtin = (): string => gtin13(String(729_100_000_000 + (n += 1)));

const suggest = async (agent: Agent, q: string, limit?: number): Promise<NameSuggestion[]> => {
  const res = await agent.get('/api/catalog/suggest').query({ q, ...(limit ? { limit } : {}) });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.suggestions as NameSuggestion[];
};
const names = (list: NameSuggestion[]): string[] => list.map((s) => s.name);
const addToCatalog = (name: string, extra: Record<string, unknown> = {}) =>
  admin.agent.post('/api/catalog/items').send({ clientOpId: opId(), name, unitLabel: '1/1', priceAgorot: 590, barcode: nextGtin(), ...extra });

/** A row as a database upgraded from before this release holds it: the text index is there, the "sounds like" tokens are not. */
const insertOldRow = (gtin: string, name: string) =>
  t.prisma.$executeRawUnsafe(
    `INSERT INTO "BarcodeReference" ("gtin","source","nameHe","importedAt","searchText","phoneticDone") VALUES (?,?,?,?,?,0)`,
    gtin,
    'PRICE_FILE',
    name,
    new Date().toISOString(),
    buildSearchText({ nameHe: name }),
  );

beforeAll(async () => {
  t = await createTestApp();
  await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', false, null);
  await setSetting(t.prisma, 'reference.upcitemdb.enabled', false, null);
  const fake = createFakeFetch(() => {
    throw offlineError();
  });
  reference = createReferenceModule({ prisma: t.prisma, config: t.ctx.config, now: t.ctx.now, nightly: false, fetchImpl: fake.fetch });
  t.ctx.reference = reference;
  admin = await createUserAndLogin(t, { displayName: 'Admin A' });
  worker = await createUserAndLogin(t, { role: 'COUNTER', displayName: 'Worker W' });
});
afterAll(async () => {
  await reference.learningIdle();
  await t.close();
});

describe('GET /api/catalog/suggest: access and input', () => {
  it('needs a login, takes workers and admins, and wants two characters', async () => {
    expect((await t.agent().get('/api/catalog/suggest').query({ q: 'ra' })).status).toBe(401);
    expect((await worker.agent.get('/api/catalog/suggest').query({ q: 'ra' })).status).toBe(200);
    expect((await admin.agent.get('/api/catalog/suggest').query({ q: 'r' })).status).toBe(400);
    expect((await admin.agent.get('/api/catalog/suggest').query({ q: 'ra', limit: 9 })).status).toBe(400);
    expect((await admin.agent.get('/api/catalog/suggest')).status).toBe(400);
  });

  it('finds nothing for punctuation only, and never fails on odd text', async () => {
    expect(await suggest(admin.agent, '!!')).toEqual([]);
    expect(await suggest(admin.agent, '日本')).toEqual([]);
    await suggest(admin.agent, "' OR 1=1 --");
    await suggest(admin.agent, '"*(');
    await suggest(admin.agent, 'NEAR AND OR');
  });
});

describe('the same name written in three scripts finds the same products', () => {
  const CHIPS = 'Rambo chips';
  let chipsBarcode = '';

  beforeAll(async () => {
    const res = await addToCatalog(CHIPS, { unitLabel: '1/24', priceAgorot: 450 });
    expect(res.status).toBe(201);
    chipsBarcode = res.body.item.barcode as string;
    await addToCatalog('Tahini 500g');
    await addToCatalog('Bamba nougat');
    await reference.learningIdle();
  });

  it.each(['rambo', 'Rambo', 'RAMBO', 'ראמבו', 'רמבו', 'رامبو', 'رمبو', 'ramb', 'רמב', 'رام'])('"%s" finds Rambo chips from the catalog', async (typed) => {
    const found = await suggest(worker.agent, typed);
    const hit = found.find((s) => s.name === CHIPS);
    expect(hit, `${typed} → ${names(found).join(' | ')}`).toBeTruthy();
    expect(hit).toMatchObject({ source: 'CATALOG', barcode: chipsBarcode, unitLabel: '1/24', priceAgorot: 450 });
    expect(names(found)).not.toContain('Tahini 500g');
  });

  it('the Hebrew and Arabic spellings of two words ("rambo chips") find it too', async () => {
    for (const typed of ["רמבו צ'יפס", 'ראמבו צ׳יפס', 'رامبو تشيبس', 'rambo chi']) {
      expect(names(await suggest(worker.agent, typed)), typed).toContain(CHIPS);
    }
  });

  it('every suggestion carries its source, match kind, barcode, unit and price', async () => {
    const [first] = await suggest(worker.agent, 'rambo');
    expect(first).toMatchObject({ source: 'CATALOG', match: 'PREFIX', name: CHIPS, barcode: chipsBarcode });
    const [sound] = await suggest(worker.agent, 'ראמבו');
    expect(sound).toMatchObject({ source: 'CATALOG', match: 'SOUND', name: CHIPS });
  });
});

describe('the reference data is searched by sound too', () => {
  const HE = nextGtin();
  const AR = nextGtin();
  const EN = nextGtin();

  beforeAll(async () => {
    await upsertRecords(
      t.prisma,
      'PRICE_FILE',
      [
        { gtin: HE, nameHe: 'פופקורן מתוק 90 גרם', retailPriceAgorot: 790 },
        { gtin: AR, nameHe: 'عصير برتقال طبيعي', retailPriceAgorot: 1190 },
        { gtin: EN, nameEn: 'Choco Wafer Hazelnut', retailPriceAgorot: 350 },
      ],
      new Date(),
    );
  });

  it('a Hebrew name is found from Latin and Arabic letters', async () => {
    for (const typed of ['popcorn', 'بوبكورن', 'פופקורן']) {
      const hit = (await suggest(admin.agent, typed)).find((s) => s.barcode === HE);
      expect(hit, typed).toMatchObject({ source: 'REFERENCE', referenceSource: 'PRICE_FILE', priceAgorot: 790 });
    }
  });

  it('an Arabic name is found from Hebrew and Latin letters', async () => {
    for (const typed of ['عصير', 'עציר', 'asir']) {
      expect((await suggest(admin.agent, typed)).map((s) => s.barcode), typed).toContain(AR);
    }
  });

  it('a Latin name is found from Hebrew and Arabic letters', async () => {
    for (const typed of ['שוקו וופר', 'شوكو ويفر', 'choco waf']) {
      expect((await suggest(admin.agent, typed)).map((s) => s.barcode), typed).toContain(EN);
    }
  });

  it('a reference price is only a hint: asking for suggestions writes nothing', async () => {
    const before = await t.prisma.catalogItem.count();
    await suggest(admin.agent, 'popcorn');
    expect(await t.prisma.catalogItem.count()).toBe(before);
  });
});

describe('rows written before the migration are indexed in the background', () => {
  it('an old row is not found by sound until the job has run, and is found after it (running twice is harmless)', async () => {
    const gtin = nextGtin();
    await insertOldRow(gtin, 'ויטמינים לילדים');
    expect(await countPhoneticBacklog(t.prisma)).toBeGreaterThanOrEqual(1);
    expect((await suggest(admin.agent, 'vitamin')).map((s) => s.barcode)).not.toContain(gtin);
    expect((await suggest(admin.agent, 'ויטמינים')).map((s) => s.barcode)).toContain(gtin); // its own spelling always worked

    const done = await reference.indexPhonetics({ pauseMs: 0 });
    expect(done).toBeGreaterThanOrEqual(1);
    expect(await countPhoneticBacklog(t.prisma)).toBe(0);
    expect((await suggest(admin.agent, 'vitamin')).map((s) => s.barcode)).toContain(gtin);
    expect((await suggest(admin.agent, 'فيتامين')).map((s) => s.barcode)).toContain(gtin);

    expect(await reference.indexPhonetics({ pauseMs: 0 })).toBe(0);
    expect(await backfillPhonetic(t.prisma, { pauseMs: 0 })).toBe(0);
  });

  it('works in small batches and can be stopped and resumed', async () => {
    for (let i = 0; i < 7; i += 1) await insertOldRow(nextGtin(), `משקה בננה ${i}`);
    let batches = 0;
    let stop = false;
    const first = await backfillPhonetic(t.prisma, {
      batch: 3,
      pauseMs: 0,
      shouldStop: () => stop,
      onProgress: () => {
        batches += 1;
        stop = true; // stop after the first batch
      },
    });
    expect(first).toBe(3);
    expect(batches).toBe(1);
    expect(await countPhoneticBacklog(t.prisma)).toBe(4);
    expect(await backfillPhonetic(t.prisma, { batch: 3, pauseMs: 0 })).toBe(4);
    expect(await countPhoneticBacklog(t.prisma)).toBe(0);
  });

  it('a row an importer rewrites while it waits is flagged at once and never indexed twice', async () => {
    const gtin = nextGtin();
    await insertOldRow(gtin, 'גבינה צהובה');
    await upsertRecords(t.prisma, 'PRICE_FILE', [{ gtin, nameHe: 'גבינה צהובה', retailPriceAgorot: 1500 }], new Date());
    const row = await t.prisma.barcodeReference.findFirstOrThrow({ where: { gtin, source: 'PRICE_FILE' } });
    expect(row.phoneticDone).toBe(1);
    expect(row.searchText?.match(/zq/g)?.length).toBe(2); // one token per word
    await reference.indexPhonetics({ pauseMs: 0 });
    const after = await t.prisma.barcodeReference.findFirstOrThrow({ where: { gtin, source: 'PRICE_FILE' } });
    expect(after.searchText).toBe(row.searchText);
  });
});

describe('ranking', () => {
  beforeAll(async () => {
    const session = await createCountSession(t, admin.user.id, { name: 'Earlier count' });
    await addToCatalog('Milka chocolate bar');
    await createProduct(t, { countSessionId: session.id, userId: admin.user.id, name: 'Milka cookies', barcode: nextGtin(), unitPriceAgorot: 850 });
    await upsertRecords(
      t.prisma,
      'PRICE_FILE',
      [
        { gtin: nextGtin(), nameEn: 'Milka alpine milk', retailPriceAgorot: 900 },
        { gtin: nextGtin(), nameHe: 'מילקה שוקולד חלב', retailPriceAgorot: 900 },
        { gtin: nextGtin(), nameEn: 'Dark Milka reserve', retailPriceAgorot: 900 },
      ],
      new Date(),
    );
  });

  it('the catalog first, then earlier counts, then the reference data; the same spelling before another script', async () => {
    const found = await suggest(admin.agent, 'milka');
    expect(found[0]).toMatchObject({ source: 'CATALOG', name: 'Milka chocolate bar', match: 'PREFIX' });
    expect(found[1]).toMatchObject({ source: 'COUNT', name: 'Milka cookies' });
    const fromReference = found.filter((s) => s.source === 'REFERENCE');
    expect(names(fromReference)).toEqual(expect.arrayContaining(['Milka alpine milk', 'Dark Milka reserve', 'מילקה שוקולד חלב']));
    // inside the reference group: starts with the text, then the word elsewhere, then the Hebrew spelling by sound
    const order = names(fromReference);
    expect(order.indexOf('Milka alpine milk')).toBeLessThan(order.indexOf('Dark Milka reserve'));
    expect(order.indexOf('Dark Milka reserve')).toBeLessThan(order.indexOf('מילקה שוקולד חלב'));
    expect(fromReference.find((s) => s.name === 'מילקה שוקולד חלב')?.match).toBe('SOUND');
  });

  it('an earlier count product shows the price that was used there, as a hint', async () => {
    const found = await suggest(admin.agent, 'milka coo');
    expect(found[0]).toMatchObject({ source: 'COUNT', name: 'Milka cookies', priceAgorot: 850 });
  });

  it('the exact name comes before longer names', async () => {
    await addToCatalog('Oreo double cream');
    await addToCatalog('Oreo');
    const found = await suggest(admin.agent, 'oreo');
    expect(names(found).slice(0, 2)).toEqual(['Oreo', 'Oreo double cream']);
    expect(found[0]?.match).toBe('EXACT');
  });

  it('a barcode is listed once, and a catalog edit shows at once (no stale cache)', async () => {
    const created = await addToCatalog('Halva pistachio');
    const item = created.body.item as { id: string; barcode: string };
    expect(names(await suggest(admin.agent, 'halva'))).toContain('Halva pistachio');
    const patched = await admin.agent.patch(`/api/catalog/items/${item.id}`).send({ name: 'Halva with cocoa' });
    expect(patched.status).toBe(200);
    const after = await suggest(admin.agent, 'halva');
    expect(names(after)).toContain('Halva with cocoa');
    expect(names(after)).not.toContain('Halva pistachio');
    expect(after.filter((s) => s.barcode === item.barcode)).toHaveLength(1);
  });

  it('returns at most eight suggestions, or the limit asked for', async () => {
    for (let i = 0; i < 12; i += 1) await addToCatalog(`Zimbo snack ${i}`);
    expect(await suggest(admin.agent, 'zimbo')).toHaveLength(8);
    expect(await suggest(admin.agent, 'zimbo', 3)).toHaveLength(3);
  });
});

describe('speed on a large reference table', () => {
  const ROWS = 60_000;
  const TARGET_MS = 100;

  beforeAll(async () => {
    const syllables = ['ba', 'ko', 'ri', 'mo', 'ta', 'ne', 'su', 'li', 'pa', 'do', 'ra', 'fi', 'gu', 'he', 'ze', 'no'];
    const syllable = (k: number): string => syllables[((k % 16) + 16) % 16] ?? 'ba';
    const word = (i: number, k: number): string => syllable(i >> (k * 2)) + syllable(i * 7 + k) + syllable(i * 13 + k * 3);
    const records = Array.from({ length: ROWS }, (_, i) => ({
      gtin: gtin13(String(730_000_000_000 + i)),
      nameEn: `${word(i, 0)} ${word(i, 1)} ${word(i, 2)}`,
      retailPriceAgorot: 100 + (i % 900),
    }));
    await upsertRecords(t.prisma, 'PRICE_FILE', records, new Date());
    await upsertRecords(t.prisma, 'PRICE_FILE', [{ gtin: gtin13('739999999001'), nameHe: 'ראמבו מיוחד לבדיקה', retailPriceAgorot: 100 }], new Date());
  }, 240_000);

  it(`finds a Hebrew spelling of a Latin name in under ${TARGET_MS} ms (reference search, ${ROWS} rows, warm)`, async () => {
    const run = (): Promise<unknown> => reference.searchByPhonetic?.('rambo', 8) ?? Promise.resolve([]);
    await run(); // warm the statement and the page cache
    const started = performance.now();
    for (let i = 0; i < 5; i += 1) await run();
    const each = (performance.now() - started) / 5;
    const hits = (await reference.searchByPhonetic?.('rambo', 8)) ?? [];
    expect(hits.map((h) => h.name)).toContain('ראמבו מיוחד לבדיקה');
    expect(each, `average ${each.toFixed(1)} ms`).toBeLessThan(TARGET_MS);
  });

  it(`the whole endpoint (catalog + counts + reference, both searches) answers in about ${TARGET_MS} ms`, async () => {
    await suggest(admin.agent, 'rambo');
    const timings: number[] = [];
    for (const typed of ['rambo', 'רמבו', 'رامبو', 'bako', 'milka']) {
      const started = performance.now();
      const found = await suggest(admin.agent, typed);
      timings.push(performance.now() - started);
      expect(found.length).toBeGreaterThan(0);
    }
    // the HTTP round trip itself is in these numbers, so the bound is looser than the reference search's own
    expect(Math.max(...timings), timings.map((x) => x.toFixed(0)).join('/')).toBeLessThan(TARGET_MS * 2.5);
  });
});
