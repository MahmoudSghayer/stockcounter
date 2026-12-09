/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setSetting } from '../src/db/app-settings.js';
import { AppError } from '../src/errors.js';
import { createGs1Importer } from '../src/modules/reference/import/gs1.js';
import { createBoiExportImporter } from '../src/modules/reference/import/boi-export.js';
import { createOffImporter } from '../src/modules/reference/import/off.js';
import { createPriceFilesImporter } from '../src/modules/reference/import/price-files-source.js';
import { createCarrefourPortal } from '../src/modules/reference/import/portals/carrefour.js';
import { createShufersalPortal } from '../src/modules/reference/import/portals/shufersal.js';
import { createReferenceModule } from '../src/modules/reference/module.js';
import type { ReferenceModule } from '../src/modules/reference/module.js';
import { USER_AGENT } from '../src/modules/reference/net/http.js';
import { searchIndexInSync, upsertRecords } from '../src/modules/reference/store.js';
import type { SyncManager } from '../src/modules/reference/sync/manager.js';
import { createNightlyScheduler } from '../src/modules/reference/sync/scheduler.js';
import type { ImportContext, ImportResult, SourceImporter } from '../src/modules/reference/sync/types.js';
import { ImportError } from '../src/modules/reference/sync/types.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createUserAndLogin } from './helpers/fixtures.js';
import { bytesResponse, createFakeFetch, createTestClock, gtin13, gz, offlineError, priceFullXml } from './helpers/reference-fixtures.js';
import type { FakeFetch } from './helpers/reference-fixtures.js';

const BAMBA = '7290000066318';
const COLA = '5449000000996';
const STAMP = new Date('2026-12-01T00:00:00.000Z');
type SourceId = SourceImporter['id'];

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}
function deferred(): Deferred {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function fakeImporter(id: SourceId, run: (ctx: ImportContext) => Promise<ImportResult>, minIntervalHours = 24): SourceImporter {
  return { id, minIntervalHours, isConfigured: () => true, run };
}

/** A clock that advances one second on every reading, so every sync run gets its own stamp. */
function tickingNow(): () => Date {
  let tick = 0;
  return () => new Date(Date.parse('2026-12-07T00:00:00.000Z') + tick++ * 1000);
}

function makeModule(t: TestApp, importers: SourceImporter[], extra: { fetchImpl?: FakeFetch['fetch']; isOnline?: () => Promise<boolean>; now?: () => Date } = {}): ReferenceModule {
  return createReferenceModule({
    prisma: t.prisma,
    config: { wizstoreApiKey: null, dataDir: t.ctx.config.dataDir },
    now: extra.now ?? tickingNow(),
    importers,
    pauseMs: 0,
    nightly: false,
    ...(extra.fetchImpl ? { fetchImpl: extra.fetchImpl } : {}),
    ...(extra.isOnline ? { isOnline: extra.isOnline } : {}),
  });
}

async function source(module: ReferenceModule, id: SourceId) {
  const found = (await module.sync.listSources()).find((s) => s.id === id);
  if (!found) throw new Error(`no source ${id}`);
  return found;
}

describe('sync manager: status transitions, queue and concurrency protection', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    // The BarcodeOfIsrael export is ON by default since integration; these tests use it as their "switched off" source.
    await setSetting(t.prisma, 'reference.barcodeOfIsrael.enabled', false, null);
  });
  afterAll(async () => {
    await t.close();
  });

  it('goes RUNNING (with progress) then OK, with the item count, the finish time and the importer metadata', async () => {
    const gate = deferred();
    const importer = fakeImporter('OPEN_FOOD_FACTS', async (ctx) => {
      ctx.progress({ phase: 'DOWNLOADING', total: 10, processed: 3, message: 'file.gz' });
      await gate.promise;
      await upsertRecords(ctx.prisma, 'OPEN_FOOD_FACTS', [{ gtin: BAMBA, nameHe: 'במבה', sourceUpdatedAt: STAMP }, { gtin: COLA, nameEn: 'Cola', sourceUpdatedAt: STAMP }], ctx.stamp);
      return { complete: true, meta: { files: 2 } };
    });
    const module = makeModule(t, [importer]);
    const before = await source(module, 'OPEN_FOOD_FACTS');
    expect(before).toMatchObject({ lastSyncStatus: null, lastSyncAt: null, itemCount: 0, progress: null, configured: true });

    const response = await module.sync.request('OPEN_FOOD_FACTS');
    expect(response).toEqual({ started: ['OPEN_FOOD_FACTS'], skipped: [] });
    await waitFor(async () => (await source(module, 'OPEN_FOOD_FACTS')).progress?.phase === 'DOWNLOADING', 'the importer to report progress');
    const during = await source(module, 'OPEN_FOOD_FACTS');
    expect(during.lastSyncStatus).toBe('RUNNING');
    expect(during.progress).toMatchObject({ phase: 'DOWNLOADING', total: 10, processed: 3, message: 'file.gz' });
    expect(module.sync.busy).toBe(true);

    gate.resolve();
    await module.sync.idle();
    const after = await source(module, 'OPEN_FOOD_FACTS');
    expect(after).toMatchObject({ lastSyncStatus: 'OK', lastError: null, itemCount: 2, progress: null });
    expect(after.lastSyncAt).not.toBeNull();
    expect(after.meta).toMatchObject({ files: 2, complete: true, removedStale: 0 });
    expect(module.sync.busy).toBe(false);
  });

  it('goes ERROR with a readable message, keeps the last good sync time and the rows, and recovers on the next run', async () => {
    let attempt = 0;
    const importer = fakeImporter('PRICE_FILE', async (ctx) => {
      attempt += 1;
      if (attempt === 2) throw new ImportError('No price file could be read: boom');
      if (attempt === 3) throw offlineError();
      await upsertRecords(ctx.prisma, 'PRICE_FILE', [{ gtin: BAMBA, nameHe: 'במבה', sourceUpdatedAt: STAMP }], ctx.stamp);
      return { complete: true, meta: {} };
    });
    const module = makeModule(t, [importer]);
    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    const ok = await source(module, 'PRICE_FILE');
    expect(ok.lastSyncStatus).toBe('OK');

    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    const failed = await source(module, 'PRICE_FILE');
    expect(failed).toMatchObject({ lastSyncStatus: 'ERROR', lastError: 'No price file could be read: boom', itemCount: 1, progress: null });
    expect(failed.lastSyncAt).toBe(ok.lastSyncAt);

    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    const offline = await source(module, 'PRICE_FILE');
    expect(offline.lastSyncStatus).toBe('ERROR');
    expect(offline.lastError).toMatch(/No connection/);

    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    expect(await source(module, 'PRICE_FILE')).toMatchObject({ lastSyncStatus: 'OK', lastError: null });
  });

  it('refuses a second sync of a source that is queued or running, and runs different sources one at a time', async () => {
    await setSetting(t.prisma, 'reference.priceFile.enabled', true, null);
    await setSetting(t.prisma, 'reference.openFoodFacts.enabled', true, null);
    const gate = deferred();
    const order: string[] = [];
    let active = 0;
    let maxActive = 0;
    const track = (id: SourceId, wait?: Deferred) =>
      fakeImporter(id, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`start ${id}`);
        if (wait) await wait.promise;
        order.push(`end ${id}`);
        active -= 1;
        return { complete: false, meta: {} };
      });
    const module = makeModule(t, [track('PRICE_FILE', gate), track('OPEN_FOOD_FACTS')]);

    expect(await module.sync.request()).toEqual({
      started: ['PRICE_FILE', 'OPEN_FOOD_FACTS'],
      skipped: [
        { source: 'LOCAL', reason: 'NOT_CONFIGURED' },
        { source: 'BARCODE_OF_ISRAEL', reason: 'DISABLED' },
        { source: 'OPEN_PRODUCTS_FACTS', reason: 'NOT_CONFIGURED' },
        { source: 'OPEN_BEAUTY_FACTS', reason: 'NOT_CONFIGURED' },
        { source: 'OPEN_PET_FOOD_FACTS', reason: 'NOT_CONFIGURED' },
        { source: 'GS1', reason: 'DISABLED' },
      ],
    });
    await waitFor(() => order.length === 1, 'the first source to start');
    const queued = await source(module, 'OPEN_FOOD_FACTS');
    expect(queued.progress?.phase).toBe('QUEUED');

    const again = await module.sync.request('PRICE_FILE').catch((e: unknown) => e);
    expect(again).toBeInstanceOf(AppError);
    expect((again as AppError).code).toBe('CONFLICT');
    expect((again as AppError).details).toEqual({ reason: 'ALREADY_RUNNING' });
    expect((await module.sync.request('OPEN_FOOD_FACTS').catch((e: unknown) => e) as AppError).code).toBe('CONFLICT'); // queued counts too
    expect((await module.sync.request()).skipped).toEqual(expect.arrayContaining([{ source: 'PRICE_FILE', reason: 'ALREADY_RUNNING' }, { source: 'OPEN_FOOD_FACTS', reason: 'ALREADY_RUNNING' }]));

    gate.resolve();
    await module.sync.idle();
    expect(order).toEqual(['start PRICE_FILE', 'end PRICE_FILE', 'start OPEN_FOOD_FACTS', 'end OPEN_FOOD_FACTS']);
    expect(maxActive).toBe(1);
  });

  it('refuses a switched-off source and an unconfigured one by name, and skips them quietly in "all"', async () => {
    const module = makeModule(t, [createGs1Importer(), fakeImporter('BARCODE_OF_ISRAEL', () => Promise.resolve({ complete: true, meta: {} }))]);
    const disabled = (await module.sync.request('BARCODE_OF_ISRAEL').catch((e: unknown) => e)) as AppError;
    expect(disabled.code).toBe('UNPROCESSABLE');
    expect(disabled.details).toEqual({ reason: 'DISABLED' });
    await setSetting(t.prisma, 'reference.gs1.enabled', true, null);
    const unconfigured = (await module.sync.request('GS1').catch((e: unknown) => e)) as AppError;
    expect(unconfigured.details).toEqual({ reason: 'NOT_CONFIGURED' });
    const all = await module.sync.request();
    expect(all.skipped).toEqual(expect.arrayContaining([{ source: 'GS1', reason: 'NOT_CONFIGURED' }, { source: 'BARCODE_OF_ISRAEL', reason: 'DISABLED' }]));
    expect(await source(module, 'GS1')).toMatchObject({ configured: false, lastSyncStatus: null });
    await module.sync.idle();
    await setSetting(t.prisma, 'reference.gs1.enabled', false, null);
  });

  it('removes what a COMPLETE run no longer sees, and keeps everything after a partial run', async () => {
    const gtins = [gtin13('729100000001'), gtin13('729100000002'), gtin13('729100000003')];
    const plan: Array<{ keep: number[]; complete: boolean }> = [
      { keep: [0, 1, 2], complete: true },
      { keep: [0, 1], complete: true },
      { keep: [0], complete: false },
    ];
    let run = 0;
    const importer = fakeImporter('OPEN_FOOD_FACTS', async (ctx) => {
      const step = plan[run++];
      await upsertRecords(ctx.prisma, 'OPEN_FOOD_FACTS', (step?.keep ?? []).map((i) => ({ gtin: gtins[i] ?? '', nameHe: `מוצר ${i}`, sourceUpdatedAt: STAMP })), ctx.stamp);
      return { complete: step?.complete ?? true, meta: {} };
    });
    const module = makeModule(t, [importer]);
    const present = async (): Promise<string[]> =>
      (await t.prisma.barcodeReference.findMany({ where: { source: 'OPEN_FOOD_FACTS', gtin: { in: gtins } }, select: { gtin: true } })).map((r) => r.gtin).sort();

    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.idle();
    expect(await present()).toEqual([...gtins].sort());
    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.idle();
    expect(await present()).toEqual([gtins[0], gtins[1]].sort()); // the third product left the source
    const removed = ((await source(module, 'OPEN_FOOD_FACTS')).meta as { removedStale: number }).removedStale;
    expect(removed).toBeGreaterThanOrEqual(1); // the third product, plus rows of this source left by earlier tests
    expect(await module.searchByName('מוצר 2', 5)).toEqual(expect.not.arrayContaining([expect.objectContaining({ gtin: gtins[2] })]));
    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.idle();
    expect(await present()).toEqual([gtins[0], gtins[1]].sort()); // partial run: nothing removed
    expect((await source(module, 'OPEN_FOOD_FACTS')).meta).toMatchObject({ complete: false, removedStale: 0 });
  });

  it('on start, a sync left RUNNING by a crash becomes ERROR, stale downloads are deleted and a stale search index is rebuilt', async () => {
    await t.prisma.referenceSource.upsert({
      where: { id: 'PRICE_FILE' },
      create: { id: 'PRICE_FILE', lastSyncStatus: 'RUNNING' },
      update: { lastSyncStatus: 'RUNNING', lastError: null },
    });
    const tmpDir = join(t.ctx.config.dataDir, 'tmp', 'reference');
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(join(tmpDir, 'leftover.download'), 'half a file');
    await t.prisma.$executeRawUnsafe(`INSERT INTO "BarcodeReferenceFts"("BarcodeReferenceFts") VALUES ('delete-all')`); // the index forgets everything
    expect(await searchIndexInSync(t.prisma)).toBe(false);

    const module = makeModule(t, []);
    await module.start();
    expect(await source(module, 'PRICE_FILE')).toMatchObject({ lastSyncStatus: 'ERROR', lastError: expect.stringContaining('Interrupted') as string });
    expect(existsSync(tmpDir)).toBe(false);
    expect(await searchIndexInSync(t.prisma)).toBe(true);
    await module.stop();
  });
});

describe('nightly job', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    await setSetting(t.prisma, 'reference.priceFile.enabled', true, null);
    await setSetting(t.prisma, 'reference.openFoodFacts.enabled', true, null);
    await setSetting(t.prisma, 'reference.barcodeOfIsrael.enabled', false, null); // ON by default since integration; the test below expects it off
  });
  afterAll(async () => {
    await t.close();
  });

  it('does nothing, quietly, when offline', async () => {
    const started: string[] = [];
    const logs: string[] = [];
    const module = createReferenceModule({
      prisma: t.prisma,
      config: { wizstoreApiKey: null, dataDir: t.ctx.config.dataDir },
      importers: [fakeImporter('PRICE_FILE', () => { started.push('PRICE_FILE'); return Promise.resolve({ complete: true, meta: {} }); })],
      isOnline: () => Promise.resolve(false),
      pauseMs: 0,
      nightly: false,
      log: (m) => logs.push(m),
    });
    expect(await module.scheduler.runOnce()).toBe('offline');
    await module.sync.idle();
    expect(started).toEqual([]);
    expect(logs).toEqual([]);
    expect(await source(module, 'PRICE_FILE')).toMatchObject({ lastSyncStatus: null });
  });

  it('queues the enabled sources that are due: never synced, failed last time, or older than their interval', async () => {
    const ran: string[] = [];
    const run = (id: SourceId, hours = 24) => fakeImporter(id, () => { ran.push(id); return Promise.resolve({ complete: true, meta: {} }); }, hours);
    const module = makeModule(t, [run('PRICE_FILE'), run('OPEN_FOOD_FACTS', 168), run('BARCODE_OF_ISRAEL'), createGs1Importer()], { isOnline: () => Promise.resolve(true) });
    const now = new Date('2026-12-07T00:00:00.000Z').getTime();
    const hoursAgo = (h: number): Date => new Date(now - h * 3_600_000);

    // price files: OK 30 h ago (due); open food facts: OK 2 days ago but weekly (not due); BoI export disabled; GS1 slot
    await t.prisma.referenceSource.createMany({
      data: [
        { id: 'PRICE_FILE', lastSyncStatus: 'OK', lastSyncAt: hoursAgo(30) },
        { id: 'OPEN_FOOD_FACTS', lastSyncStatus: 'OK', lastSyncAt: hoursAgo(48) },
      ],
    });
    expect(await module.scheduler.runOnce()).toBe('started');
    await module.sync.idle();
    expect(ran).toEqual(['PRICE_FILE']);

    // right after, nothing is due; a failed source is due again; a source weekly-old by 8 days is due
    expect(await module.scheduler.runOnce()).toBe('nothing-due');
    await t.prisma.referenceSource.update({ where: { id: 'PRICE_FILE' }, data: { lastSyncStatus: 'ERROR' } });
    await t.prisma.referenceSource.update({ where: { id: 'OPEN_FOOD_FACTS' }, data: { lastSyncAt: hoursAgo(24 * 8) } });
    expect(await module.scheduler.runOnce()).toBe('started');
    await module.sync.idle();
    expect(ran).toEqual(['PRICE_FILE', 'PRICE_FILE', 'OPEN_FOOD_FACTS']);
    expect(createTestClock('2026-12-07T00:00:00Z').now()).toBe(now);
  });
});

describe('the scheduled job catches up after a start', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    await setSetting(t.prisma, 'reference.priceFile.enabled', true, null);
    await setSetting(t.prisma, 'reference.openFoodFacts.enabled', true, null);
    await setSetting(t.prisma, 'reference.barcodeOfIsrael.enabled', true, null);
  });
  afterAll(async () => {
    await t.close();
  });

  it('runs the small sources that never ran or are overdue, and leaves a failed source and the big download for their slot', async () => {
    const ran: string[] = [];
    const run = (id: SourceId, hours = 24) => fakeImporter(id, () => { ran.push(id); return Promise.resolve({ complete: true, meta: {} }); }, hours);
    const bigDump: SourceImporter = { ...run('OPEN_FOOD_FACTS', 168), bulk: true };
    const module = makeModule(t, [run('PRICE_FILE'), bigDump, run('BARCODE_OF_ISRAEL')], { isOnline: () => Promise.resolve(true) });
    await t.prisma.referenceSource.create({ data: { id: 'PRICE_FILE', lastSyncStatus: 'ERROR' } });

    // The BoI export never ran: due and small. The price files failed last time and the world dump is 1.5 GB: both wait.
    expect(await module.scheduler.runOnce(undefined, true)).toBe('started');
    await module.sync.idle();
    expect(ran).toEqual(['BARCODE_OF_ISRAEL']);

    // The scheduled slot itself still retries a failed source and runs the big one.
    expect(await module.scheduler.runOnce()).toBe('started');
    await module.sync.idle();
    expect(ran).toEqual(['BARCODE_OF_ISRAEL', 'PRICE_FILE', 'OPEN_FOOD_FACTS']);
  });

  it('runs once a little after start, and does not run when stopped first', async () => {
    const calls: Array<boolean | undefined> = [];
    const manager = {
      requestDue: (_slot?: string, catchUp?: boolean) => {
        calls.push(catchUp);
        return Promise.resolve([]);
      },
    } as unknown as SyncManager;
    const make = (isOnline: () => Promise<boolean>) =>
      createNightlyScheduler({ prisma: t.prisma, manager, clock: createTestClock('2026-12-07T00:00:00Z'), isOnline, catchUpAfterMs: 15, catchUpRetryMs: 15 });
    const pause = () => new Promise((resolve) => setTimeout(resolve, 80));

    const first = make(() => Promise.resolve(true));
    first.start();
    expect(calls).toEqual([]); // not at once: the start-up work comes first
    await waitFor(() => calls.length === 1, 'the catch-up run');
    expect(calls).toEqual([true]);
    await pause();
    expect(calls).toHaveLength(1); // online and done: it does not run again
    first.stop();

    const stopped = make(() => Promise.resolve(true));
    stopped.start();
    stopped.stop();
    await pause();
    expect(calls).toHaveLength(1);
  });

  it('keeps trying while the PC is offline (Wi-Fi comes up after the server starts), quietly, and stops trying once it ran', async () => {
    let online = false;
    let checks = 0;
    const calls: Array<boolean | undefined> = [];
    const logs: string[] = [];
    const manager = {
      requestDue: (_slot?: string, catchUp?: boolean) => {
        calls.push(catchUp);
        return Promise.resolve([]);
      },
    } as unknown as SyncManager;
    const scheduler = createNightlyScheduler({
      prisma: t.prisma,
      manager,
      clock: createTestClock('2026-12-07T00:00:00Z'),
      isOnline: () => {
        checks += 1;
        return Promise.resolve(online);
      },
      catchUpAfterMs: 10,
      catchUpRetryMs: 10,
      log: (message) => logs.push(message),
    });
    scheduler.start();
    await waitFor(() => checks >= 3, 'three offline attempts');
    expect(calls).toEqual([]); // nothing asked of the manager while offline
    expect(logs).toEqual([]); // and no noise

    online = true; // the Wi-Fi is up
    await waitFor(() => calls.length === 1, 'the run once online');
    const checked = checks;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(calls).toEqual([true]);
    expect(checks).toBe(checked); // done: no more attempts
    scheduler.stop();
  });
});

describe('importers end to end (fake network)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    await setSetting(t.prisma, 'reference.priceFile.enabled', true, null);
    await setSetting(t.prisma, 'reference.openFoodFacts.enabled', true, null);
    await setSetting(t.prisma, 'reference.barcodeOfIsrael.enabled', true, null);
    // The Open Food Facts tests below exercise the Israel filter; "all countries" (the default) has its own test.
    await setSetting(t.prisma, 'reference.openFoodFacts.israelOnly', true, null);
  });
  afterAll(async () => {
    await t.close();
  });

  const tmpFiles = (): string[] => {
    const dir = join(t.ctx.config.dataDir, 'tmp', 'reference');
    return existsSync(dir) ? readdirSync(dir) : [];
  };

  const SHUF_PAGE = (blob: string): string => `<table><tr><td><a href="${blob}">x</a></td><td>12/7/2026 3:40:00 AM</td><td>600 KB</td><td>GZ</td><td>pricefull</td><td>413 - שופרסל ONLINE</td><td>n</td><td>1</td></tr></table>`;
  const CARR_PAGE = `<script>const path = '20261207'; const files = [{"name":"PriceFull7290055700007-001-009-20261207-051008.gz","size":900000,"modified":"05:10 07-12-2026"}];</script>`;

  function portalFetch(options: { carrefourDown?: boolean; offline?: boolean } = {}): FakeFetch {
    const shufersalXml = priceFullXml([
      { code: BAMBA, name: 'במבה אס', price: '6.90', manufacturer: 'אסם', quantity: '60', unit: 'גרם' },
      { code: '10181040009', name: 'חמאת קקאו', price: '46.50' }, // an internal shop code
    ]);
    const carrefourXml = priceFullXml([
      { code: BAMBA, name: 'במבה אסם נוגט 60 גרם', price: '5.50' },
      { code: COLA, name: 'קוקה קולה', price: '9.50', quantity: '1.5', unit: 'ליטר' },
      { code: '2000000123457', name: 'גבינה שקולה', price: '40.00' }, // in-store weighed code
    ]);
    return createFakeFetch((url) => {
      if (options.offline) throw offlineError();
      if (url.pathname === '/robots.txt') return url.host === 'shufersal.test' ? new Response('', { status: 404 }) : new Response('User-agent: *\nAllow: /', { status: 200 });
      if (url.host === 'shufersal.test') return new Response(SHUF_PAGE('https://files.blob.core.windows.net/pricefull/PriceFull7290027600007-002-413-20261207-034000.gz?sig=1'), { status: 200 });
      if (url.host.endsWith('.blob.core.windows.net')) return bytesResponse(gz(shufersalXml));
      if (options.carrefourDown) return new Response('down', { status: 503 });
      if (url.pathname === '/') return new Response(CARR_PAGE, { status: 200 });
      return bytesResponse(gz(carrefourXml));
    });
  }

  const priceImporter = (): SourceImporter =>
    createPriceFilesImporter({
      portals: [createShufersalPortal({ baseUrl: 'https://shufersal.test', storeIds: ['413'] }), createCarrefourPortal({ baseUrl: 'https://carrefour.test', branches: 1 })],
    });

  it('price files: lists, downloads, parses and aggregates one row per GTIN across chains, politely, leaving no temp files', async () => {
    const fake = portalFetch();
    const module = makeModule(t, [priceImporter()], { fetchImpl: fake.fetch });
    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    const state = await source(module, 'PRICE_FILE');
    expect(state).toMatchObject({ lastSyncStatus: 'OK', itemCount: 2 }); // BAMBA (merged) and COLA; internal and weighed codes dropped
    expect(state.meta).toMatchObject({ complete: true, products: 2, itemsRead: 5 });
    const bamba = await t.prisma.barcodeReference.findUnique({ where: { gtin_source: { gtin: BAMBA, source: 'PRICE_FILE' } } });
    expect(bamba).toMatchObject({ nameHe: 'במבה אסם נוגט 60 גרם', manufacturer: 'אסם', sizeText: '60 גרם', retailPriceAgorot: 620, chainName: 'קרפור' });
    expect((await module.lookupBarcode(COLA)).map((h) => h.name)).toEqual(['קוקה קולה']);
    expect(tmpFiles()).toEqual([]);
    expect(fake.calls.every((c) => c.headers['user-agent'] === USER_AGENT)).toBe(true);
    expect(fake.calls.some((c) => c.url.includes('/FileObject/UpdateCategory?catID=2&storeId=413'))).toBe(true);
    expect(fake.calls.filter((c) => c.url.startsWith('https://files.blob.core.windows.net/')).length).toBe(1); // robots.txt of a storage host is not asked
  });

  it('price files: one chain being down does not stop the other, and keeps the old rows (a partial run)', async () => {
    const old = gtin13('729200000001');
    // Last seen more than 60 days ago: this partial run must still keep it; the next complete run removes it.
    await upsertRecords(t.prisma, 'PRICE_FILE', [{ gtin: old, nameHe: 'מוצר ישן', sourceUpdatedAt: STAMP }], new Date('2026-09-01T00:00:00Z'));
    const module = makeModule(t, [priceImporter()], { fetchImpl: portalFetch({ carrefourDown: true }).fetch });
    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    const state = await source(module, 'PRICE_FILE');
    expect(state.lastSyncStatus).toBe('OK');
    const chains = (state.meta as { chains: Array<{ chain: string; error?: string }> }).chains;
    expect(chains.find((c) => c.chain === 'קרפור')?.error).toMatch(/503/);
    expect(chains.find((c) => c.chain === 'שופרסל')?.error).toBeUndefined();
    expect(state.meta).toMatchObject({ complete: false });
    expect(await t.prisma.barcodeReference.count({ where: { gtin: old, source: 'PRICE_FILE' } })).toBe(1);
    expect(tmpFiles()).toEqual([]);
  });

  it('price files: every chain unreachable is an ERROR ("no connection"), never a crash, and the table is untouched', async () => {
    const before = await t.prisma.barcodeReference.count({ where: { source: 'PRICE_FILE' } });
    const module = makeModule(t, [priceImporter()], { fetchImpl: portalFetch({ offline: true }).fetch });
    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    expect(await source(module, 'PRICE_FILE')).toMatchObject({ lastSyncStatus: 'ERROR', lastError: expect.stringMatching(/No connection/) as string });
    expect(await t.prisma.barcodeReference.count({ where: { source: 'PRICE_FILE' } })).toBe(before);
  });

  /** A fetch that fails the first `failures` calls whose URL matches, then behaves like `inner`. */
  function flaky(inner: FakeFetch, matches: (url: string) => boolean, failures: number, fail: () => Error): FakeFetch {
    let remaining = failures;
    const calls = inner.calls;
    return {
      calls,
      fetch: (input, init) => {
        if (matches(String(input)) && remaining > 0) {
          remaining -= 1;
          calls.push({ url: String(input), headers: {} });
          return Promise.reject(fail());
        }
        return inner.fetch(input, init);
      },
    };
  }

  it('price files: a dropped connection and a 503 are retried (3 tries) and the sync still succeeds', async () => {
    const inner = portalFetch();
    let pageFailures = 1;
    const wrapped = flaky(inner, (url) => url.includes('files.blob.core.windows.net'), 1, offlineError);
    const fetchImpl: FakeFetch['fetch'] = (input, init) => {
      if (String(input).startsWith('https://shufersal.test/FileObject') && pageFailures > 0) {
        pageFailures -= 1;
        return Promise.resolve(new Response('busy', { status: 503 }));
      }
      return wrapped.fetch(input, init);
    };
    const module = makeModule(t, [priceImporter()], { fetchImpl });
    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    const state = await source(module, 'PRICE_FILE');
    expect(state).toMatchObject({ lastSyncStatus: 'OK', itemCount: 2 });
    expect(state.meta).toMatchObject({ complete: true });
    expect(inner.calls.filter((c) => c.url.startsWith('https://files.blob.core.windows.net/')).length).toBe(2); // one dropped, one good
    expect(tmpFiles()).toEqual([]);
  });

  it('price files: a 404 is not retried (it will not change) and fails that chain only', async () => {
    const inner = portalFetch();
    const fetchImpl: FakeFetch['fetch'] = (input, init) =>
      String(input).startsWith('https://shufersal.test/FileObject') ? Promise.resolve(new Response('gone', { status: 404 })) : inner.fetch(input, init);
    const module = makeModule(t, [priceImporter()], { fetchImpl });
    await module.sync.request('PRICE_FILE');
    await module.sync.idle();
    const state = await source(module, 'PRICE_FILE');
    expect(state.lastSyncStatus).toBe('OK'); // Carrefour still delivered
    expect((state.meta as { chains: Array<{ chain: string; error?: string }> }).chains.find((c) => c.chain === 'שופרסל')?.error).toMatch(/404/);
    expect(inner.calls.filter((c) => c.url.startsWith('https://shufersal.test/FileObject')).length).toBe(0); // answered by the wrapper once: not asked again
  });

  it('every import is idempotent: running the same sync twice leaves the same rows (same ids), no duplicates', async () => {
    const now = tickingNow(); // one clock for both runs, so the second run has a later stamp
    const run = async (): Promise<void> => {
      const module = makeModule(t, [priceImporter()], { fetchImpl: portalFetch().fetch, now });
      await module.sync.request('PRICE_FILE');
      await module.sync.idle();
    };
    await run();
    const first = await t.prisma.barcodeReference.findMany({ where: { source: 'PRICE_FILE' }, orderBy: { gtin: 'asc' } });
    await run();
    const second = await t.prisma.barcodeReference.findMany({ where: { source: 'PRICE_FILE' }, orderBy: { gtin: 'asc' } });
    expect(second.map((r) => r.seq)).toEqual(first.map((r) => r.seq));
    expect(second.map((r) => r.gtin)).toEqual(first.map((r) => r.gtin));
    expect(new Set(second.map((r) => r.gtin)).size).toBe(second.length);
    expect(second[0]?.importedAt.getTime()).toBeGreaterThan(first[0]?.importedAt.getTime() ?? Number.MAX_SAFE_INTEGER); // refreshed, not duplicated
    expect(await searchIndexInSync(t.prisma)).toBe(true);
  });

  const offCsv = (rows: string[]): Buffer =>
    gz(['code\tlast_modified_t\tproduct_name\tgeneric_name\tquantity\tbrands\tcountries_tags', ...rows].join('\n'));
  const offFetch = (body: Buffer, robots = 'User-agent: *\nAllow: /'): FakeFetch =>
    createFakeFetch((url) => (url.pathname === '/robots.txt' ? new Response(robots, { status: 200 }) : bytesResponse(body, 200, { 'content-length': String(body.length) })));

  it('Open Food Facts: streams the gzip, keeps only Israeli products, never stores the dump', async () => {
    const rows = [
      `${BAMBA}\t1796000000\tבמבה\t\t60 g\tOsem,Strauss\ten:israel`,
      `${COLA}\t1796000000\tCola\t\t1.5 l\tCoca-Cola\ten:france`, // not sold in Israel
      `${gtin13('729300000001')}\t1796000000\tNo country tag but 729\t\t\t\t`, // 729 prefix
      `1234567890123\t1796000000\tbad check digit\t\t\t\ten:israel`,
      'garbage line without tabs',
      ...Array.from({ length: 3000 }, (_, i) => `${gtin13(String(400000000000 + i))}\t1796000000\tOther ${i}\t\t\t\ten:germany`),
    ];
    const fake = offFetch(offCsv(rows));
    const importer = createOffImporter({ url: 'https://off.test/export.csv.gz' });
    const module = makeModule(t, [importer], { fetchImpl: fake.fetch });
    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.idle();
    const state = await source(module, 'OPEN_FOOD_FACTS');
    expect(state).toMatchObject({ lastSyncStatus: 'OK', itemCount: 2 });
    expect(state.meta).toMatchObject({ format: 'csv', matched: 2, written: 2, partialSample: false, license: 'ODbL' });
    const hit = (await module.lookupBarcode(BAMBA)).find((h) => h.source === 'OPEN_FOOD_FACTS'); // the price-file hit of the earlier test ranks first
    expect(hit).toMatchObject({ source: 'OPEN_FOOD_FACTS', name: 'במבה', brand: 'Osem', sizeText: '60 g', live: false });
    expect(hit?.attribution.label).toContain('ODbL');
    expect(tmpFiles()).toEqual([]);
    expect(fake.calls.map((c) => new URL(c.url).pathname)).toEqual(['/robots.txt', '/export.csv.gz']);
  });

  it('Open Food Facts: progress keeps moving while almost no line matches (most of the dump is not Israeli)', async () => {
    const rows = [`${BAMBA}\t1796000000\tבמבה\t\t60 g\tOsem\ten:israel`, ...Array.from({ length: 45_000 }, (_, i) => `${gtin13(String(600000000000 + i))}\t1796000000\tFiller ${i}\t\t\t\ten:germany`)];
    const body = offCsv(rows);
    const updates: Array<{ processed?: number; total?: number | null }> = [];
    const importer = createOffImporter({ url: 'https://off.test/export.csv.gz' });
    const result = await importer.run({
      prisma: t.prisma,
      appPrisma: t.prisma,
      fetchImpl: offFetch(body).fetch,
      signal: new AbortController().signal,
      stamp: new Date('2026-12-07T00:00:00Z'),
      now: () => new Date('2026-12-07T00:00:00Z'),
      tmpDir: join(t.ctx.config.dataDir, 'tmp', 'reference'),
      pauseMs: 0,
      progress: (update) => updates.push(update),
      log: () => undefined,
    });
    expect(result.complete).toBe(true);
    const reports = updates.filter((u) => u.processed !== undefined && u.processed > 0);
    expect(reports.length).toBeGreaterThanOrEqual(2); // at 20,000 and 40,000 lines, plus the final one
    expect(reports.at(-1)?.total).toBe(body.length); // the compressed size is the total
  });

  it('Open Food Facts: a sample run stops early without error, is marked partial and removes nothing', async () => {
    const rows = [`${BAMBA}\t1796000000\tבמבה\t\t60 g\tOsem\ten:israel`, ...Array.from({ length: 20_000 }, (_, i) => `${gtin13(String(500000000000 + i))}\t1796000000\tFiller product number ${i}\t\t\t\ten:germany`)];
    const body = offCsv(rows);
    const module = makeModule(t, [createOffImporter({ url: 'https://off.test/export.csv.gz', maxCompressedBytes: 2000 })], { fetchImpl: offFetch(body).fetch });
    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.idle();
    const state = await source(module, 'OPEN_FOOD_FACTS');
    expect(state.lastSyncStatus).toBe('OK');
    expect(state.meta).toMatchObject({ partialSample: true, complete: false });
    expect(state.itemCount).toBe(2); // still there from the full run
  });

  it('Open Food Facts: a connection that breaks half way starts the pass over; the rows are written once (idempotent)', async () => {
    const rows = [
      `${BAMBA}\t1796000000\tבמבה\t\t60 g\tOsem\ten:israel`,
      ...Array.from({ length: 2000 }, (_, i) => `${gtin13(String(729500000000 + i))}\t1796000000\tמוצר ${i}\t\t\t\ten:israel`),
    ];
    const body = offCsv(rows);
    let attempt = 0;
    const fake = createFakeFetch((url) => {
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      attempt += 1;
      if (attempt > 1) return bytesResponse(body, 200, { 'content-length': String(body.length) });
      const broken = new TypeError('terminated');
      (broken as TypeError & { cause?: unknown }).cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
      const half = body.subarray(0, Math.floor(body.length / 2));
      return new Response(new ReadableStream({ start: (controller) => { controller.enqueue(new Uint8Array(half)); controller.error(broken); } }), { status: 200 });
    });
    const module = makeModule(t, [createOffImporter({ url: 'https://off.test/retry.csv.gz' })], { fetchImpl: fake.fetch });
    await t.prisma.barcodeReference.deleteMany({ where: { source: 'OPEN_FOOD_FACTS' } });
    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.idle();
    const state = await source(module, 'OPEN_FOOD_FACTS');
    expect(state).toMatchObject({ lastSyncStatus: 'OK', itemCount: 2001 });
    expect(state.meta).toMatchObject({ attempts: 2, matched: 2001 });
    expect(await t.prisma.barcodeReference.count({ where: { source: 'OPEN_FOOD_FACTS' } })).toBe(2001);
  });

  it('Open Food Facts: gives up after 3 broken tries with the "no connection" message, and keeps what was written', async () => {
    const fake = createFakeFetch((url) => {
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      throw offlineError();
    });
    const module = makeModule(t, [createOffImporter({ url: 'https://off.test/never.csv.gz' })], { fetchImpl: fake.fetch });
    const before = await t.prisma.barcodeReference.count({ where: { source: 'OPEN_FOOD_FACTS' } });
    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.idle();
    expect(await source(module, 'OPEN_FOOD_FACTS')).toMatchObject({ lastSyncStatus: 'ERROR', lastError: expect.stringMatching(/No connection/) as string });
    expect(fake.calls.filter((c) => c.url.endsWith('/never.csv.gz')).length).toBe(3);
    expect(await t.prisma.barcodeReference.count({ where: { source: 'OPEN_FOOD_FACTS' } })).toBe(before);
  });

  it('Open Food Facts: the JSONL export works too', async () => {
    const lines = [
      JSON.stringify({ code: BAMBA, product_name_he: 'במבה', brands: 'Osem', quantity: '60 g', countries_tags: ['en:israel'], last_modified_t: 1796000000 }),
      JSON.stringify({ code: COLA, product_name: 'Cola', countries_tags: ['en:france'] }),
    ].join('\n');
    const module = makeModule(t, [createOffImporter({ url: 'https://off.test/export.jsonl.gz', format: 'jsonl' })], { fetchImpl: offFetch(gz(lines)).fetch });
    await module.sync.request('OPEN_FOOD_FACTS');
    await module.sync.idle();
    expect(await source(module, 'OPEN_FOOD_FACTS')).toMatchObject({ lastSyncStatus: 'OK', meta: expect.objectContaining({ format: 'jsonl', matched: 1 }) as unknown });
  });

  it('Open Food Facts: refuses robots.txt, a changed format and an export with no Israeli products (the table stays as it was)', async () => {
    const importer = createOffImporter({ url: 'https://off.test/export.csv.gz' });
    const run = async (fake: FakeFetch) => {
      const module = makeModule(t, [importer], { fetchImpl: fake.fetch });
      await module.sync.request('OPEN_FOOD_FACTS');
      await module.sync.idle();
      return source(module, 'OPEN_FOOD_FACTS');
    };
    expect((await run(offFetch(offCsv([]), 'User-agent: *\nDisallow: /'))).lastError).toMatch(/does not allow/);
    expect((await run(offFetch(gz('a\tb\n1\t2')))).lastError).toMatch(/format changed/);
    const rowsBefore = await t.prisma.barcodeReference.count({ where: { source: 'OPEN_FOOD_FACTS' } });
    const none = await run(offFetch(offCsv([`${COLA}\t1796000000\tCola\t\t\t\ten:france`])));
    expect(none.lastError).toMatch(/refusing to replace/);
    expect(none.itemCount).toBe(rowsBefore);
    expect((await run(createFakeFetch(() => { throw offlineError(); }))).lastError).toMatch(/No connection/);
  });

  const BOI_CSV = '﻿barcode,name,brand,category,quantity,source_url,license,image_url,image_license,original_source,original_source_url\r\n' +
    `"72917367","טעמי","עלית","food","","https://x","ODbL-1.0","","CC-BY-SA-3.0","Open Food Facts","https://x"\r\n` +
    `"${BAMBA}","במבה","אסם","food","60g","https://x","ODbL-1.0","","CC-BY-SA-3.0","Open Food Facts","https://x"\r\n` +
    `"1234567890123","bad","","food","","","ODbL-1.0","","","",""\r\n`;

  it('BarcodeOfIsrael export: imports the ODbL community CSV (BOM, CRLF, quoted cells) and skips invalid rows', async () => {
    const fake = createFakeFetch((url) => (url.pathname === '/robots.txt' ? new Response('', { status: 404 }) : new Response(BOI_CSV, { status: 200, headers: { 'content-type': 'text/csv' } })));
    const module = makeModule(t, [createBoiExportImporter({ url: 'https://boi.test/api/export?layer=community' })], { fetchImpl: fake.fetch });
    await module.sync.request('BARCODE_OF_ISRAEL');
    await module.sync.idle();
    const state = await source(module, 'BARCODE_OF_ISRAEL');
    expect(state).toMatchObject({ lastSyncStatus: 'OK', itemCount: 2 });
    expect(state.meta).toMatchObject({ rows: 3, written: 2, skippedInvalid: 1, license: 'ODbL-1.0' });
    const found = await t.prisma.barcodeReference.findUnique({ where: { gtin_source: { gtin: '0000072917367', source: 'BARCODE_OF_ISRAEL' } } });
    expect(found).toMatchObject({ nameHe: 'טעמי', brand: 'עלית' });
    expect(fake.calls[1]?.url).toBe('https://boi.test/api/export?layer=community');
  });

  it('BarcodeOfIsrael export: an HTTP error or an empty/changed file is an ERROR with a message', async () => {
    const run = async (handler: () => Response) => {
      const fake = createFakeFetch((url) => (url.pathname === '/robots.txt' ? new Response('', { status: 404 }) : handler()));
      const module = makeModule(t, [createBoiExportImporter({ url: 'https://boi.test/api/export?layer=community' })], { fetchImpl: fake.fetch });
      await module.sync.request('BARCODE_OF_ISRAEL');
      await module.sync.idle();
      return source(module, 'BARCODE_OF_ISRAEL');
    };
    expect((await run(() => new Response('oops', { status: 500 }))).lastError).toMatch(/HTTP 500/);
    expect((await run(() => new Response('name,brand\nx,y', { status: 200 }))).lastError).toMatch(/format changed/);
    expect((await run(() => new Response('', { status: 200 }))).lastError).toMatch(/format changed/);
    expect((await run(() => new Response('barcode,name\n1234567890123,bad', { status: 200 }))).lastError).toMatch(/no usable rows/);
  });
});

describe('HTTP endpoints with the real module', () => {
  let t: TestApp;
  let module: ReferenceModule;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
  let counter: Awaited<ReturnType<typeof createUserAndLogin>>;
  const gate = deferred();

  beforeAll(async () => {
    t = await createTestApp();
    module = makeModule(t, [
      fakeImporter('PRICE_FILE', async (ctx) => {
        await gate.promise;
        await upsertRecords(ctx.prisma, 'PRICE_FILE', [{ gtin: BAMBA, nameHe: 'במבה אסם', retailPriceAgorot: 590, chainName: 'שופרסל', sourceUpdatedAt: STAMP }], ctx.stamp);
        return { complete: true, meta: { chains: 1 } };
      }),
      fakeImporter('OPEN_FOOD_FACTS', () => Promise.resolve({ complete: true, meta: {} })),
    ]);
    t.ctx.reference = module;
    admin = await createUserAndLogin(t, { username: 'root' });
    counter = await createUserAndLogin(t, { username: 'counter1', role: 'COUNTER' });
  });
  afterAll(async () => {
    await module.stop();
    await t.close();
  });

  it('POST /sync answers 202 at once, GET /status shows the work, a second request conflicts, and the lookups see the result', async () => {
    const start = await admin.agent.post('/api/reference/sync').send({ source: 'PRICE_FILE' });
    expect(start.status).toBe(202);
    expect(start.body).toEqual({ started: ['PRICE_FILE'], skipped: [] });
    const status = await admin.agent.get('/api/reference/status');
    expect(status.body.syncing).toBe(true);
    expect(status.body.sources.find((s: { id: string }) => s.id === 'PRICE_FILE')).toMatchObject({ lastSyncStatus: 'RUNNING', progress: { phase: expect.any(String) as string } });
    const twice = await admin.agent.post('/api/reference/sync').send({ source: 'PRICE_FILE' });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('CONFLICT');
    expect((await counter.agent.post('/api/reference/sync').send({})).status).toBe(403);

    gate.resolve();
    await module.sync.idle();
    const done = await admin.agent.get('/api/reference/status');
    expect(done.body.syncing).toBe(false);
    expect(done.body.sources.find((s: { id: string }) => s.id === 'PRICE_FILE')).toMatchObject({ lastSyncStatus: 'OK', itemCount: 1, progress: null });
    expect(done.body.totalItems).toBe(1);

    const lookup = await counter.agent.get(`/api/reference/lookup/${BAMBA}`);
    expect(lookup.body.hits).toEqual([
      expect.objectContaining({ gtin: BAMBA, source: 'PRICE_FILE', name: 'במבה אסם', retailPriceAgorot: 590, chainName: 'שופרסל', live: false }),
    ]);
    const search = await counter.agent.get('/api/reference/search').query({ q: 'במבה', limit: 5 });
    expect(search.body.hits.map((h: { gtin: string }) => h.gtin)).toEqual([BAMBA]);
  });

  it('PATCH /sources/:id switches a source and records a SETTINGS_CHANGE audit event; counters cannot', async () => {
    // The BarcodeOfIsrael export is ON by default (integration), so switch it OFF first, then back on.
    const res = await admin.agent.patch('/api/reference/sources/BARCODE_OF_ISRAEL').send({ enabled: false });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: 'BARCODE_OF_ISRAEL', enabled: false });
    const audit = await t.prisma.auditEvent.findFirst({ where: { action: 'SETTINGS_CHANGE' }, orderBy: { createdAt: 'desc' } });
    expect(JSON.parse(audit?.prevValue ?? '{}')).toEqual({ 'reference.barcodeOfIsrael.enabled': true });
    expect(JSON.parse(audit?.newValue ?? '{}')).toEqual({ 'reference.barcodeOfIsrael.enabled': false });
    expect(audit?.username).toBe('root');
    expect((await admin.agent.patch('/api/reference/sources/BARCODE_OF_ISRAEL').send({ enabled: true })).body.enabled).toBe(true);
    expect((await counter.agent.patch('/api/reference/sources/GS1').send({ enabled: true })).status).toBe(403);
    expect((await admin.agent.patch('/api/reference/sources/WIZSTORE').send({ enabled: true })).status).toBe(400);
    expect((await admin.agent.patch('/api/reference/sources/GS1').send({})).status).toBe(400);
    expect((await admin.agent.patch('/api/reference/sources/GS1').send({ enabled: 'yes' })).status).toBe(400);
  });

  it('PATCH /live/:id switches the live sources and WizStore\'s daily budget (0..1000), with validation', async () => {
    const res = await admin.agent.patch('/api/reference/live/wizstore').send({ enabled: true, dailyBudget: 500 });
    expect(res.status).toBe(200);
    expect(res.body.live.wizstore).toMatchObject({ enabled: true, dailyBudget: 500, keyConfigured: false, usedToday: 0 });
    expect((await admin.agent.patch('/api/reference/live/barcodeOfIsrael').send({ enabled: false })).body.live.barcodeOfIsrael.enabled).toBe(false);
    for (const bad of [{ dailyBudget: 5000 }, { dailyBudget: -1 }, { dailyBudget: 1.5 }, {}, { enabled: 'x' }]) {
      expect((await admin.agent.patch('/api/reference/live/wizstore').send(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await admin.agent.patch('/api/reference/live/barcodeOfIsrael').send({ dailyBudget: 10 })).status).toBe(400); // only WizStore has a budget
    expect((await admin.agent.patch('/api/reference/live/other').send({ enabled: true })).status).toBe(400);
    expect((await counter.agent.patch('/api/reference/live/wizstore').send({ enabled: false })).status).toBe(403);
    const audits = await t.prisma.auditEvent.findMany({ where: { action: 'SETTINGS_CHANGE' } });
    expect(audits.some((a) => (a.newValue ?? '').includes('"reference.wizstore.dailyBudget":500'))).toBe(true);
  });
});
