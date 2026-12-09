import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setSetting } from '../src/db/app-settings.js';
import { createPrismaClient } from '../src/db/client.js';
import { retireLegacyReferenceRows, seedReferenceDatabase } from '../src/modules/reference/data-db.js';
import { cachedDownload, downloadPath, pruneDownloads } from '../src/modules/reference/import/download-cache.js';
import { createOpenFactsImporter } from '../src/modules/reference/import/off.js';
import { createBinaPortal } from '../src/modules/reference/import/portals/bina.js';
import { createLaibPortal } from '../src/modules/reference/import/portals/laib.js';
import type { PortalContext, PricePortal } from '../src/modules/reference/import/portals/portal.js';
import { createCityMarketShopsPortal, createSuperPharmPortal, createWoltPortal } from '../src/modules/reference/import/portals/web-lists.js';
import { createPriceFilesImporter } from '../src/modules/reference/import/price-files-source.js';
import { createUpcItemDbClient, toPrintedBarcode } from '../src/modules/reference/live/upcitemdb.js';
import { createReferenceModule } from '../src/modules/reference/module.js';
import type { ReferenceModule } from '../src/modules/reference/module.js';
import { searchIndexInSync, upsertRecords } from '../src/modules/reference/store.js';
import type { SourceImporter } from '../src/modules/reference/sync/types.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createUserAndLogin, opId } from './helpers/fixtures.js';
import { TEMPLATE_DB, TEST_TMP_DIR } from './helpers/paths.js';
import { bytesResponse, createFakeFetch, createTestClock, gtin13, gz, jsonResponse, offlineError, priceFullXml } from './helpers/reference-fixtures.js';
import type { FakeFetch } from './helpers/reference-fixtures.js';

const offline = createFakeFetch(() => {
  throw offlineError();
});

function makeModule(t: TestApp, extra: { importers?: SourceImporter[]; fetchImpl?: FakeFetch['fetch']; now?: () => Date } = {}): ReferenceModule {
  return createReferenceModule({
    prisma: t.prisma,
    config: { wizstoreApiKey: null, dataDir: join(TEST_TMP_DIR, `data-${randomUUID()}`) },
    now: extra.now ?? t.ctx.now,
    pauseMs: 0,
    nightly: false,
    fetchImpl: extra.fetchImpl ?? offline.fetch,
    ...(extra.importers ? { importers: extra.importers } : {}),
  });
}

describe('learning from the team (source LOCAL)', () => {
  const UNIT = gtin13('729999900001');
  const PACK = gtin13('729999900002');
  let t: TestApp;
  let module: ReferenceModule;
  let agent: ReturnType<TestApp['agent']>;
  let productId = '';
  let version = 0;

  beforeAll(async () => {
    t = await createTestApp();
    await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', false, null);
    await setSetting(t.prisma, 'reference.upcitemdb.enabled', false, null);
    module = makeModule(t);
    t.ctx.reference = module; // as server.ts wires it
    const admin = await createUserAndLogin(t);
    agent = admin.agent;
    await createCountSession(t, admin.user.id);
  });
  afterAll(async () => {
    await module.learningIdle();
    await t.close();
  });

  const learned = async (barcode: string) => {
    await module.learningIdle();
    return (await module.lookupBarcode(barcode)).filter((hit) => hit.source === 'LOCAL');
  };

  it('a product created from an unknown barcode is suggested from then on, first and without a price', async () => {
    const res = await agent
      .post('/api/products')
      .send({ clientOpId: opId(), barcode: UNIT, name: 'משקה אנרגיה מיובא', unitPriceAgorot: 650 });
    expect(res.status).toBe(201);
    const product = (res.body as { product: { id: string; version: number } }).product;
    productId = product.id;
    version = product.version;

    await upsertRecords(t.prisma, 'PRICE_FILE', [{ gtin: UNIT, nameHe: 'שם מקובץ המחירים', retailPriceAgorot: 700 }], new Date());
    await module.learningIdle();
    const hits = await module.lookupBarcode(UNIT);
    expect(hits.map((hit) => hit.source)).toEqual(['LOCAL', 'PRICE_FILE']);
    expect(hits[0]).toMatchObject({ name: 'משקה אנרגיה מיובא', live: false });
    expect(hits[0]?.retailPriceAgorot).toBeUndefined();
  });

  it('follows a rename', async () => {
    const res = await agent.patch(`/api/products/${productId}`).send({ clientOpId: opId(), name: 'Energy drink 500ml', expectedVersion: version });
    expect(res.status).toBe(200);
    expect(await learned(UNIT)).toMatchObject([{ name: 'Energy drink 500ml' }]);
  });

  it('learns a pack barcode with its size, and forgets it when the link is removed', async () => {
    const added = await agent.post(`/api/products/${productId}/barcodes`).send({ clientOpId: opId(), barcode: PACK, unitsPerScan: 6 });
    expect(added.status).toBe(201);
    expect(await learned(PACK)).toMatchObject([{ name: 'Energy drink 500ml', sizeText: '×6' }]);

    const link = await t.prisma.productBarcode.findFirstOrThrow({ where: { barcode: PACK } });
    const removed = await agent.delete(`/api/products/${productId}/barcodes/${link.id}`).send({ clientOpId: opId() });
    expect(removed.status).toBe(200);
    expect(await learned(PACK)).toEqual([]);
    expect(await learned(UNIT)).toHaveLength(1);
  });

  it('the daily rebuild learns products that reached the database another way (imports, copied sessions)', async () => {
    await t.prisma.$executeRawUnsafe(`DELETE FROM "BarcodeReference" WHERE "source" = 'LOCAL'`);
    await module.sync.request('LOCAL');
    await module.sync.idle();
    expect(await learned(UNIT)).toMatchObject([{ name: 'Energy drink 500ml' }]);
  });

  it('forgets what only a session in the trash knows, and learns it again once restored', async () => {
    const setDeleted = (deletedAt: Date | null) => t.prisma.countSession.updateMany({ data: { deletedAt } });
    await setDeleted(new Date());
    module.learn([UNIT]);
    expect(await learned(UNIT)).toEqual([]);

    await setDeleted(null);
    module.learn([UNIT]);
    expect(await learned(UNIT)).toHaveLength(1);

    // The daily rebuild leaves trashed sessions out too.
    await t.prisma.$executeRawUnsafe(`DELETE FROM "BarcodeReference" WHERE "source" = 'LOCAL'`);
    await setDeleted(new Date());
    await module.sync.request('LOCAL');
    await module.sync.idle();
    expect(await learned(UNIT)).toEqual([]);
    await setDeleted(null);
  });
});

describe('first start with a separate reference database', () => {
  it('moves the existing rows over once, with a working search index', async () => {
    const files = [join(TEST_TMP_DIR, `${randomUUID()}-app.db`), join(TEST_TMP_DIR, `${randomUUID()}-ref.db`)] as const;
    for (const file of files) copyFileSync(TEMPLATE_DB, file);
    const [appUrl, refUrl] = files.map((file) => `file:${file.replaceAll('\\', '/')}`) as [string, string];
    const app = createPrismaClient(appUrl);
    await upsertRecords(app, 'PRICE_FILE', [{ gtin: gtin13('729999900010'), nameHe: 'קוקה קולה' }], new Date());
    await upsertRecords(app, 'OPEN_FOOD_FACTS', [{ gtin: gtin13('729999900011'), nameEn: 'Mixed nuts' }], new Date());
    await app.$disconnect();

    expect(seedReferenceDatabase(appUrl, refUrl)).toBe(2);
    expect(seedReferenceDatabase(appUrl, refUrl)).toBe(0);
    const data = createPrismaClient(refUrl);
    expect(await data.barcodeReference.count()).toBe(2);
    expect(await searchIndexInSync(data)).toBe(true);
    await data.$disconnect();
    for (const file of files) rmSync(file, { force: true });
  });

  it('then empties the app database of its old copy (backups stay small), but only once the new file holds every row', async () => {
    const files = [join(TEST_TMP_DIR, `${randomUUID()}-app.db`), join(TEST_TMP_DIR, `${randomUUID()}-ref.db`)] as const;
    for (const file of files) copyFileSync(TEMPLATE_DB, file);
    const [appUrl, refUrl] = files.map((file) => `file:${file.replaceAll('\\', '/')}`) as [string, string];
    const app = createPrismaClient(appUrl);
    const records = Array.from({ length: 3000 }, (_, i) => ({ gtin: gtin13(String(729999100000 + i)), nameEn: `Product ${i} chocolate hazelnut`, brand: 'Test' }));
    await upsertRecords(app, 'OPEN_FOOD_FACTS', records, new Date());
    await app.$disconnect();
    const grown = statSync(files[0]).size;

    // The new file is still empty: removing the only copy would lose the catalogue.
    expect(retireLegacyReferenceRows(appUrl, refUrl)).toBe(0);
    expect(seedReferenceDatabase(appUrl, refUrl)).toBe(3000);

    expect(retireLegacyReferenceRows(appUrl, refUrl)).toBe(3000);
    expect(retireLegacyReferenceRows(appUrl, refUrl)).toBe(0);
    expect(statSync(files[0]).size).toBeLessThan(grown / 2); // the space went back, not just the rows

    const appAfter = createPrismaClient(appUrl);
    const data = createPrismaClient(refUrl);
    expect(await appAfter.barcodeReference.count()).toBe(0);
    expect(await searchIndexInSync(appAfter)).toBe(true);
    expect(await data.barcodeReference.count()).toBe(3000); // the catalogue itself is untouched
    expect(await searchIndexInSync(data)).toBe(true);
    await appAfter.$disconnect();
    await data.$disconnect();
    for (const file of files) rmSync(file, { force: true });
  });
});

describe('price files: several branches per chain', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    await setSetting(t.prisma, 'reference.priceFile.enabled', true, null);
  });
  afterAll(async () => {
    await t.close();
  });

  const codes = Array.from({ length: 6 }, (_, i) => gtin13(`72999990002${i}`));
  /** Branch number → the products on its shelf. */
  const SHELVES: Record<string, number[]> = { '1': [0, 1], '2': [2, 3], '3': [0, 1, 2], '4': [4, 5] };

  const portal: PricePortal = {
    id: 'test-chain',
    chainName: 'רשת בדיקה',
    listFiles: () =>
      Promise.resolve(
        Object.keys(SHELVES).map((branch) => ({ name: `PriceFull-${branch}.gz`, url: `https://files.example.test/${branch}.gz`, label: branch })),
      ),
  };

  function shelfFetch(): FakeFetch {
    return createFakeFetch((url) => {
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      const shelf = SHELVES[url.pathname.replace(/\D/g, '')] ?? [];
      return bytesResponse(gz(priceFullXml(shelf.map((i) => ({ code: codes[i]!, name: `מוצר ${i}`, price: '5.00' })))));
    });
  }

  it('stops once another branch adds (almost) nothing new', async () => {
    const fake = shelfFetch();
    const module = makeModule(t, { importers: [createPriceFilesImporter({ portals: [portal] })], fetchImpl: fake.fetch });
    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    const state = (await module.sync.listSources()).find((s) => s.id === 'PRICE_FILE');
    expect(state).toMatchObject({ lastSyncStatus: 'OK', itemCount: 4 });
    expect(fake.calls.filter((c) => !c.url.endsWith('/robots.txt')).map((c) => new URL(c.url).pathname)).toEqual(['/1.gz', '/2.gz', '/3.gz']);
    expect((state?.meta as { chains: Array<{ files: string[]; added: number }> }).chains[0]).toMatchObject({ added: 4 });
  });

  it('reads at most the number of branches the owner allows', async () => {
    await setSetting(t.prisma, 'reference.priceFile.maxStoresPerChain', 1, null);
    const fake = shelfFetch();
    const module = makeModule(t, { importers: [createPriceFilesImporter({ portals: [portal] })], fetchImpl: fake.fetch });
    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    expect(fake.calls.filter((c) => !c.url.endsWith('/robots.txt'))).toHaveLength(1);
    await setSetting(t.prisma, 'reference.priceFile.maxStoresPerChain', 6, null);
  });

  it('keeps a barcode that left the sampled shelves for 60 days, then forgets it', async () => {
    const now = new Date('2026-12-07T09:00:00.000Z');
    const old = gtin13('729999900030');
    const recent = gtin13('729999900031');
    await upsertRecords(t.prisma, 'PRICE_FILE', [{ gtin: old, nameHe: 'ישן מאוד' }], new Date('2026-09-01T00:00:00.000Z'));
    await upsertRecords(t.prisma, 'PRICE_FILE', [{ gtin: recent, nameHe: 'מהשבוע שעבר' }], new Date('2026-12-01T00:00:00.000Z'));
    const module = makeModule(t, { importers: [createPriceFilesImporter({ portals: [portal] })], fetchImpl: shelfFetch().fetch, now: () => now });
    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    expect(await t.prisma.barcodeReference.count({ where: { gtin: old } })).toBe(0);
    expect(await t.prisma.barcodeReference.count({ where: { gtin: recent } })).toBe(1);
  });

  it('resumes from files already downloaded, and never reuses a half-written one', async () => {
    const tmp = join(TEST_TMP_DIR, `resume-${randomUUID()}`);
    const path = downloadPath(tmp, 'chain', 'PriceFull 1.gz');
    let downloads = 0;
    const ok = (part: string): Promise<void> => {
      downloads += 1;
      writeFileSync(part, 'data');
      return Promise.resolve();
    };
    await expect(
      cachedDownload(path, (part) => {
        writeFileSync(part, 'half');
        return Promise.reject(new Error('connection dropped'));
      }),
    ).rejects.toThrow('connection dropped');
    expect(existsSync(path)).toBe(false);
    expect(existsSync(`${path}.part`)).toBe(false);

    await cachedDownload(path, ok);
    await cachedDownload(path, ok);
    expect(downloads).toBe(1);

    writeFileSync(`${path}.part`, 'half');
    writeFileSync(join(tmp, 'other.tmp'), 'x');
    await pruneDownloads(tmp);
    expect(readdirSync(tmp)).toEqual(['cache']);
    expect(readdirSync(join(tmp, 'cache'))).toHaveLength(1);
    rmSync(tmp, { recursive: true, force: true });
  });
});

describe('the Open Facts catalogues, worldwide', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    for (const key of ['reference.openFoodFacts.enabled', 'reference.openBeautyFacts.enabled'] as const) await setSetting(t.prisma, key, true, null);
  });
  afterAll(async () => {
    await t.close();
  });

  const IMPORTED = gtin13('400999900001');
  const LOCAL_ONE = gtin13('729999900040');
  const dump = gz(
    [
      'code\tproduct_name\tgeneric_name\tquantity\tbrands\tcountries_tags',
      `${IMPORTED}\tHazelnut chocolate\t\t100 g\tAcme\ten:germany`,
      `${LOCAL_ONE}\tפיסטוק קלוי\t\t200 g\t\ten:israel`,
      ...Array.from({ length: 200 }, (_, i) => `${gtin13(String(500999900000 + i))}\tProduct ${i}\t\t\t\ten:united-kingdom`),
    ].join('\n'),
  );
  const dumpFetch = (body: Buffer): FakeFetch =>
    createFakeFetch((url) => (url.pathname === '/robots.txt' ? new Response('User-agent: *\nAllow: /') : bytesResponse(body)));

  it('keeps products from every country by default, each catalogue under its own source', async () => {
    const module = makeModule(t, {
      importers: [createOpenFactsImporter('OPEN_FOOD_FACTS'), createOpenFactsImporter('OPEN_BEAUTY_FACTS')],
      fetchImpl: dumpFetch(dump).fetch,
    });
    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.request('OPEN_BEAUTY_FACTS');
    await module.sync.idle();
    const sources = await module.sync.listSources();
    expect(sources.find((s) => s.id === 'OPEN_FOOD_FACTS')).toMatchObject({ lastSyncStatus: 'OK', itemCount: 202 });
    expect(sources.find((s) => s.id === 'OPEN_BEAUTY_FACTS')).toMatchObject({ lastSyncStatus: 'OK', itemCount: 202 });
    expect((await module.lookupBarcode(IMPORTED)).map((hit) => hit.source).sort()).toEqual(['OPEN_BEAUTY_FACTS', 'OPEN_FOOD_FACTS']);
    expect((await module.searchByName('Hazelnut', 5)).map((hit) => hit.gtin)).toContain(IMPORTED);
    expect(await searchIndexInSync(t.prisma)).toBe(true);
  });

  it('a cut-off download is an error and removes nothing, never "the whole catalogue"', async () => {
    const module = makeModule(t, {
      importers: [createOpenFactsImporter('OPEN_FOOD_FACTS')],
      fetchImpl: dumpFetch(dump.subarray(0, Math.floor(dump.length / 2))).fetch,
    });
    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.idle();
    expect((await module.sync.listSources()).find((s) => s.id === 'OPEN_FOOD_FACTS')).toMatchObject({ lastSyncStatus: 'ERROR' });
    expect(await t.prisma.barcodeReference.count({ where: { source: 'OPEN_FOOD_FACTS' } })).toBe(202);
  });
});

describe('UPCitemdb (free trial, live only)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const GTIN = '0012345678905';
  const item = { code: 'OK', items: [{ title: 'USB-C  charger 20W', brand: 'Acme', offers: [{ price: 9.99 }] }] };

  function client(fake: FakeFetch, budget: number, clock = createTestClock('2026-12-07T08:00:00Z')) {
    return createUpcItemDbClient({ prisma: t.prisma, fetchImpl: fake.fetch, clock, getDailyBudget: () => Promise.resolve(budget) });
  }

  it('suggests the title and brand only, caches the answer and stores nothing', async () => {
    const fake = createFakeFetch(() => jsonResponse(200, item));
    const upc = client(fake, 90);
    const hit = await upc.lookup(GTIN);
    expect(hit).toMatchObject({ source: 'UPCITEMDB', name: 'USB-C charger 20W', brand: 'Acme', live: true });
    expect(hit?.retailPriceAgorot).toBeUndefined();
    expect(await upc.lookup(GTIN)).toEqual(hit);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.url).toContain('upc=012345678905');
    expect(await t.prisma.barcodeReference.count()).toBe(0);
    await upc.flush();
  });

  it('never goes over the daily budget, which survives a restart', async () => {
    const fake = createFakeFetch(() => jsonResponse(200, item));
    const used = await client(fake, 90).usedToday(); // what the test above spent
    const upc = client(fake, used + 1);
    expect(await upc.lookup('0012345678912')).not.toBeNull();
    expect(await upc.lookup('0012345678929')).toBeNull();
    expect(fake.calls).toHaveLength(1);
    expect(await upc.usedToday()).toBe(used + 1);
    await upc.flush();
  });

  it('backs off after "too many requests" until the time the service names', async () => {
    const clock = createTestClock('2026-12-07T08:00:00Z');
    const reset = String(clock.now() / 1000 + 600);
    const fake = createFakeFetch(() => jsonResponse(429, {}, { 'x-ratelimit-reset': reset }));
    const upc = client(fake, 90, clock);
    expect(await upc.lookup('0012345678936')).toBeNull();
    clock.advance(5 * 60_000);
    expect(await upc.lookup('0012345678943')).toBeNull();
    expect(fake.calls).toHaveLength(1);
    clock.advance(6 * 60_000);
    await upc.lookup('0012345678950');
    expect(fake.calls).toHaveLength(2);
    await upc.flush();
  });

  it('asks with the barcode as it is printed', () => {
    expect(toPrintedBarcode('0000040084077')).toBe('40084077');
    expect(toPrintedBarcode('0012345678905')).toBe('012345678905');
    expect(toPrintedBarcode('7290000066318')).toBe('7290000066318');
  });
});

describe('price portals without a login (page parsing)', () => {
  function context(fake: FakeFetch): PortalContext {
    return {
      fetchImpl: fake.fetch,
      signal: new AbortController().signal,
      robots: { assertAllowed: () => Promise.resolve() },
      pause: () => Promise.resolve(),
      retryDelayMs: 0,
    };
  }
  const name = (branch: string) => `PriceFull7290000000000-001-${branch}-20261207-051000.gz`;
  const row = (cells: string[], href: string) => `<tr>${cells.map((c) => `<td>${c}</td>`).join('')}<td><a href="${href}">x</a></td></tr>`;

  it('Bina: keeps PriceFull only and refuses a download link to another site', async () => {
    const fake = createFakeFetch((url) => {
      if (url.pathname === '/MainIO_Hok.aspx') {
        return jsonResponse(200, [{ FileNm: name('007'), Store: '7  סניף' }, { FileNm: name('008').replace('Full', ''), Store: '8' }]);
      }
      return jsonResponse(200, [{ SPath: 'https://elsewhere.example.test/x.gz' }]);
    });
    const portal = createBinaPortal({ id: 'x', subdomain: 'x', chainName: 'x' }, { baseUrl: 'https://shop.example.test' });
    const files = await portal.listFiles(context(fake));
    expect(files.map((f) => f.name)).toEqual([name('007')]);
    expect(files[0]?.label).toBe('7 סניף');
    await expect(files[0]!.resolveUrl!()).rejects.toThrow(/another site/);
  });

  it('laib: lists the branches of one chain', async () => {
    const fake = createFakeFetch(() => jsonResponse(200, [{ fileName: name('002'), fileSize: '526.34 KB' }, { fileName: 'Stores.xml' }]));
    const portal = createLaibPortal({ id: 'v', chainId: '7290696200003', chainName: 'ויקטורי' }, { baseUrl: 'https://laib.example.test' });
    const files = await portal.listFiles(context(fake));
    expect(files).toMatchObject([{ url: `https://laib.example.test/webapi/7290696200003/${name('002')}` }]);
  });

  it('web lists: a table of files, the "full" column of City Market, and the newest Wolt days', async () => {
    const superPharm = createFakeFetch(() => new Response(`<table>${row([name('003')], '/dl?f=3')}${row(['Stores.xml'], '/dl?f=s')}</table>`));
    const pharmFiles = await createSuperPharmPortal({ baseUrl: 'https://pharm.example.test' }).listFiles(context(superPharm));
    expect(pharmFiles.map((f) => f.url)).toEqual(['https://pharm.example.test/dl?f=3']);

    const partial = 'Price7290000000000-009-202612070510';
    const full = 'Price7290000000000-010-202612070510';
    const city = createFakeFetch(
      () => new Response(`<table>${row(['1', 'a', `${partial}-1.gz`, 'b', 'חלקי'], '/p.gz')}${row(['2', 'a', `${full}-1.gz`, 'b', 'מלא'], '/f.gz')}</table>`),
    );
    const cityFiles = await createCityMarketShopsPortal({ baseUrl: 'https://city.example.test' }).listFiles(context(city));
    expect(cityFiles.every((f) => f.url.endsWith('/f.gz'))).toBe(true);

    const wolt = createFakeFetch((url) => {
      if (url.pathname.endsWith('/index.html')) {
        return new Response('<a href="2026-12-05.html">a</a><a href="2026-12-07.html">b</a><a href="./2026-12-06.html">c</a>');
      }
      return new Response(`<ul><li><a href="${name('004')}">${name('004')}</a></li></ul>`);
    });
    await createWoltPortal({ baseUrl: 'https://wolt.example.test/v1' }).listFiles(context(wolt));
    expect(wolt.calls.map((c) => new URL(c.url).pathname)).toEqual(['/v1/index.html', '/v1/2026-12-07.html', '/v1/2026-12-06.html']);
  });
});
