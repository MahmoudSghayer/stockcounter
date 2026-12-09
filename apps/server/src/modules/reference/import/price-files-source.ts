import { rm } from 'node:fs/promises';
import { getSettings } from '../../../db/app-settings.js';
import { assertPublicHttpsUrl, isNetworkFailure, sleep, withRetry } from '../net/http.js';
import { upsertRecords } from '../store.js';
import type { ImportContext, ImportResult, SourceImporter } from '../sync/types.js';
import { ImportError } from '../sync/types.js';
import { openPriceFile } from './archive.js';
import { cachedDownload, clearDownloads, downloadPath } from './download-cache.js';
import { downloadToFile } from './download.js';
import { BINA_SHOPS, createBinaPortal } from './portals/bina.js';
import { createCarrefourPortal } from './portals/carrefour.js';
import { LAIB_CHAINS, createLaibPortal } from './portals/laib.js';
import type { PortalContext, PortalFileRef, PricePortal } from './portals/portal.js';
import { createBePortal, createShufersalPortal } from './portals/shufersal.js';
import {
  createCityMarketShopsPortal,
  createHaziHinamPortal,
  createNetivHaHesedPortal,
  createSuperPharmPortal,
  createWoltPortal,
} from './portals/web-lists.js';
import { PriceAggregator, parsePriceItem } from './price-files.js';
import { createRobotsGuard } from './robots.js';
import type { RobotsGuard } from './robots.js';
import { iterateXmlItems } from './xml-items.js';

/**
 * The Israeli price-transparency source (PRICE_FILE). For each chain portal: list the newest PriceFull of several
 * branches (formats in turn), download them politely (a pause between requests, a size cap, resumable), stream-parse
 * the XML, keep items whose ItemCode is a valid GS1 barcode, and aggregate one row per GTIN (longest name, median
 * price, chain of the lowest price). A chain stops after at least two branches once a branch adds fewer new barcodes
 * than the owner's threshold. A chain that fails does not stop the others; the run is then marked incomplete, so
 * rows from earlier runs are kept instead of being treated as stale.
 */

const BATCH_SIZE = 1000;
const MAX_FILE_BYTES = 80 * 1024 * 1024;
const MIN_BRANCHES_BEFORE_STOPPING = 2;
/** A barcode no longer in the sampled files is still a real product (old stock): forget it only after this long. */
const KEEP_UNSEEN_DAYS = 60;

export interface PriceFilesImporterOptions {
  portals?: PricePortal[];
}

/** Chains with public, login-free price files. The order is the order "new barcodes" are credited in. */
export function defaultPortals(): PricePortal[] {
  return [
    createShufersalPortal(),
    createCarrefourPortal(),
    createBePortal(),
    createSuperPharmPortal(),
    ...LAIB_CHAINS.map((chain) => createLaibPortal(chain)),
    createHaziHinamPortal(),
    createNetivHaHesedPortal(),
    createWoltPortal(),
    createCityMarketShopsPortal(),
    ...BINA_SHOPS.map((shop) => createBinaPortal(shop)),
  ];
}

interface ChainReport {
  chain: string;
  files: string[];
  itemsRead: number;
  itemsKept: number;
  /** Distinct barcodes in this chain's files. */
  barcodes: number;
  /** Barcodes no chain before it had. */
  added: number;
  error?: string;
}

interface Run {
  ctx: ImportContext;
  robots: RobotsGuard;
  aggregator: PriceAggregator;
  downloadedBytes: number;
}

/** Download (or reuse) one branch file and add its items. Returns how many barcodes were new to the chain. */
async function readBranch(run: Run, portal: PricePortal, file: PortalFileRef, report: ChainReport, seen: Set<string>): Promise<number> {
  const { ctx, robots } = run;
  const path = downloadPath(ctx.tmpDir, portal.id, file.name);
  ctx.progress({ phase: 'DOWNLOADING', message: file.label });
  await cachedDownload(path, async (part) => {
    if (ctx.pauseMs > 0) await sleep(ctx.pauseMs, ctx.signal);
    const url = file.resolveUrl === undefined ? file.url : await file.resolveUrl();
    assertPublicHttpsUrl(url); // the link came out of a web page: only public https hosts
    // The portal's own pages were checked against its robots.txt; a signed link on a cloud-storage host
    // (Shufersal and Hazi Hinam serve files from Azure blob storage) has no robots.txt of its own to ask.
    if (!new URL(url).host.endsWith('.blob.core.windows.net')) await robots.assertAllowed(url);
    // A dropped connection or a 5xx is tried again (3 tries); each try starts from a clean temp file.
    run.downloadedBytes += await withRetry(
      async () => {
        await rm(part, { force: true });
        return downloadToFile(ctx.fetchImpl, url, part, { signal: ctx.signal, maxBytes: MAX_FILE_BYTES });
      },
      {
        attempts: 3,
        delayMs: ctx.pauseMs * 2,
        signal: ctx.signal,
        onRetry: (e, n) => ctx.log(`price files: ${file.name} try ${n} failed (${e instanceof Error ? e.message : String(e)}), trying again`),
      },
    );
  });

  ctx.progress({ phase: 'IMPORTING', message: file.label });
  const before = seen.size;
  try {
    for await (const entry of openPriceFile(path)) {
      for await (const raw of iterateXmlItems(entry.stream)) {
        report.itemsRead += 1;
        const item = parsePriceItem(raw);
        if (item === null) continue;
        report.itemsKept += 1;
        seen.add(item.gtin);
        run.aggregator.add(portal.chainName, item);
        if (report.itemsRead % 5000 === 0) ctx.progress({ message: `${file.label}: ${report.itemsRead} items` });
      }
    }
  } catch (error) {
    await rm(path, { force: true }); // a damaged download must not be reused
    throw error;
  }
  return seen.size - before;
}

export function createPriceFilesImporter(options: PriceFilesImporterOptions = {}): SourceImporter {
  const portals = options.portals ?? defaultPortals();
  return {
    id: 'PRICE_FILE',
    minIntervalHours: 24,
    // Several portals only list the day's files, which appear during the early morning.
    slot: 'morning',
    isConfigured: () => portals.length > 0,

    async run(ctx: ImportContext): Promise<ImportResult> {
      const settings = await getSettings(ctx.appPrisma);
      const maxBranches = settings['reference.priceFile.maxStoresPerChain'];
      const minGain = settings['reference.priceFile.minStoreGainPercent'] / 100;
      const run: Run = { ctx, robots: createRobotsGuard(ctx.fetchImpl, ctx.signal), aggregator: new PriceAggregator(), downloadedBytes: 0 };
      const reports: ChainReport[] = [];
      const errors: unknown[] = [];

      for (const [index, portal] of portals.entries()) {
        const report: ChainReport = { chain: portal.chainName, files: [], itemsRead: 0, itemsKept: 0, barcodes: 0, added: 0 };
        reports.push(report);
        const portalContext: PortalContext = {
          fetchImpl: ctx.fetchImpl,
          signal: ctx.signal,
          robots: run.robots,
          pause: () => (ctx.pauseMs > 0 ? sleep(ctx.pauseMs, ctx.signal) : Promise.resolve()),
          retryDelayMs: ctx.pauseMs * 2,
          now: ctx.now,
        };
        const before = run.aggregator.size;
        const seen = new Set<string>();
        try {
          ctx.progress({ phase: 'LISTING', message: portal.chainName, processed: index, total: portals.length });
          const files = await portal.listFiles(portalContext, maxBranches);
          if (files.length === 0) throw new ImportError(`${portal.chainName}: the portal lists no PriceFull files right now`);
          let failure: unknown;
          for (const file of files.slice(0, maxBranches)) {
            if (ctx.signal.aborted) throw new Error('Sync cancelled');
            try {
              const added = await readBranch(run, portal, file, report, seen);
              report.files.push(file.name);
              if (report.files.length >= MIN_BRANCHES_BEFORE_STOPPING && added < minGain * seen.size) break;
            } catch (error) {
              if (ctx.signal.aborted) throw error;
              failure = error; // one branch failing does not drop the chain's other branches
              ctx.log(`price files: ${portal.chainName} ${file.name}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          if (report.files.length === 0) throw (failure as Error | undefined) ?? new ImportError(`${portal.chainName}: no price file could be read`);
        } catch (error) {
          if (ctx.signal.aborted) throw error; // cancelled: the downloads stay for the next run
          errors.push(error);
          report.error = error instanceof Error ? error.message : String(error);
          ctx.log(`price files: ${portal.chainName} failed: ${report.error}`);
        }
        report.barcodes = seen.size;
        report.added = run.aggregator.size - before;
      }

      const failed = reports.filter((r) => r.error !== undefined);
      const aggregator = run.aggregator;
      if (aggregator.size === 0) {
        await clearDownloads(ctx.tmpDir);
        // Nothing usable came out. If every chain failed on the network this is "offline", not a data problem.
        if (errors.length > 0 && errors.every((e) => isNetworkFailure(e))) throw errors[0] as Error;
        throw new ImportError(
          failed.length > 0
            ? `No price file could be read: ${failed.map((r) => `${r.chain}: ${r.error}`).join('; ')}`
            : 'The price files held no valid barcodes',
        );
      }

      ctx.progress({ phase: 'IMPORTING', message: `${aggregator.size} products`, total: aggregator.size, processed: 0 });
      const records = aggregator.toRecords(ctx.now());
      let written = 0;
      for (let i = 0; i < records.length; i += BATCH_SIZE) {
        if (ctx.signal.aborted) throw new Error('Sync cancelled');
        written += await upsertRecords(ctx.prisma, 'PRICE_FILE', records.slice(i, i + BATCH_SIZE), ctx.stamp);
        ctx.progress({ processed: Math.min(records.length, i + BATCH_SIZE), imported: written });
      }
      await clearDownloads(ctx.tmpDir);
      return {
        complete: failed.length === 0,
        keepUnseenDays: KEEP_UNSEEN_DAYS,
        meta: {
          chains: reports,
          itemsRead: reports.reduce((sum, r) => sum + r.itemsRead, 0),
          products: aggregator.size,
          written,
          downloadedBytes: run.downloadedBytes,
        },
      };
    },
  };
}
