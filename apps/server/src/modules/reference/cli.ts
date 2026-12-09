/**
 * Command line for the reference data. It works on the same database as the server (`DATA_DIR`), with or
 * without the server running, and uses the real importers and the real network (generic User-Agent, polite
 * pauses, robots.txt, retries on dropped connections).
 *
 *   npm run reference:sync -- [--source <id>]... [--force] [--off-sample-mb=N]
 *   npm run reference:lookup -- <barcode>...
 *   npm run reference:cli -- search <text> [limit]
 *   npm run reference:cli -- status
 *
 * `sync` without `--source` fills every source in the order of `FIRST_SYNC_ORDER` (the quick ones first; the 1.5 GB
 * food dump last). Every import is idempotent: rows are upserted by (barcode, source)
 * in committed batches, so a stopped run keeps what it wrote and running again is always safe. A source that is
 * named (or all of them when none is) is switched on first, because running the command is the owner's request.
 *
 * With the server running: this process does not touch the server's in-memory state. It refuses a source whose
 * status says RUNNING (a sync of the server, or a leftover of a dead run: `--force` overrides), and the server
 * sees the new rows at once. Press Ctrl+C to stop: the running source is marked ERROR "Cancelled", rows stay.
 */
import { REFERENCE_SOURCE_ENABLED_KEYS, normalizeGtin } from '@stockcounter/shared';
import type { ReferenceHit, ReferenceSourceDto, StoredReferenceSource } from '@stockcounter/shared';
import { loadConfig, loadDotEnv } from '../../config/env.js';
import { getSettings, setSetting } from '../../db/app-settings.js';
import { createPrismaClient } from '../../db/client.js';
import { ensureDatabaseMigrated } from '../../db/migrate.js';
import type { PrismaClient } from '../../db/types.js';
import { FIRST_SYNC_ORDER, parseCliArgs } from './cli-args.js';
import { openReferenceDatabase } from './data-db.js';
import { createOffImporter } from './import/off.js';
import { createReferenceModule, defaultImporters } from './module.js';
import type { ReferenceModule } from './module.js';

const out = (line = ''): void => console.log(line);

function megabytes(bytes: unknown): string {
  return typeof bytes === 'number' ? `${(bytes / 1_000_000).toFixed(1)} MB` : 'n/a';
}

interface Count {
  source: string;
  rows: number | bigint;
  gtins: number | bigint;
}

async function printTotals(prisma: PrismaClient): Promise<void> {
  const perSource = await prisma.$queryRawUnsafe<Count[]>(
    'SELECT "source" AS source, COUNT(*) AS rows, COUNT(DISTINCT "gtin") AS gtins FROM "BarcodeReference" GROUP BY "source" ORDER BY "source"',
  );
  const [all] = await prisma.$queryRawUnsafe<Array<{ rows: number | bigint; gtins: number | bigint; multi: number | bigint }>>(
    'SELECT COUNT(*) AS rows, COUNT(DISTINCT "gtin") AS gtins, ' +
      '(SELECT COUNT(*) FROM (SELECT "gtin" FROM "BarcodeReference" GROUP BY "gtin" HAVING COUNT(*) > 1)) AS multi FROM "BarcodeReference"',
  );
  out('\n== Table now');
  for (const row of perSource) out(`  ${row.source.padEnd(18)} rows=${Number(row.rows)}  distinct barcodes=${Number(row.gtins)}`);
  if (all) out(`  ${'ALL SOURCES'.padEnd(18)} rows=${Number(all.rows)}  distinct barcodes=${Number(all.gtins)}  (in 2+ sources: ${Number(all.multi)})`);
}

function describeHit(hit: ReferenceHit): string {
  const price = hit.retailPriceAgorot === undefined ? '' : ` ₪${(hit.retailPriceAgorot / 100).toFixed(2)}${hit.chainName ? ` ${hit.chainName}` : ''}`;
  return `${hit.source}${hit.live ? '(live)' : ''}: ${hit.name}${hit.brand ? ` / ${hit.brand}` : ''}${hit.sizeText ? ` / ${hit.sizeText}` : ''}${price}`;
}

/** `prisma` is the app database (settings), `data` the reference database (rows and sync status). */
async function runSync(
  module: ReferenceModule,
  prisma: PrismaClient,
  data: PrismaClient,
  targets: StoredReferenceSource[],
  force: boolean,
): Promise<boolean> {
  let allOk = true;
  const summary: string[] = [];
  for (const id of targets) {
    if (!module.sync.isConfigured(id)) {
      out(`\n== ${id}: not configured, skipped`);
      continue;
    }
    const before = await data.referenceSource.findUnique({ where: { id } });
    if (before?.lastSyncStatus === 'RUNNING' && !force) {
      out(`\n== ${id}: its status says RUNNING (the server or another run is syncing it, or a run died). Skipped; use --force if it died.`);
      allOk = false;
      continue;
    }
    const settings = await getSettings(prisma);
    if (!settings[REFERENCE_SOURCE_ENABLED_KEYS[id]]) {
      await setSetting(prisma, REFERENCE_SOURCE_ENABLED_KEYS[id], true, null);
      out(`\n== ${id}: was switched off, switched on for this sync`);
    } else {
      out(`\n== ${id}`);
    }

    const started = Date.now();
    await module.sync.request(id);
    const ticker = setInterval(() => {
      void module.sync.listSources().then((sources) => {
        const p = sources.find((s) => s.id === id)?.progress;
        if (!p) return;
        const percent = p.total !== null && p.total > 0 ? ` ${Math.min(100, Math.round((p.processed / p.total) * 100))}%` : '';
        out(`  ${p.phase}${percent} processed=${p.processed} written=${p.imported}${p.message ? `  ${p.message}` : ''}`);
      });
    }, 3000);
    await module.sync.idle();
    clearInterval(ticker);

    const state: ReferenceSourceDto | undefined = (await module.sync.listSources()).find((s) => s.id === id);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const meta = (state?.meta ?? {}) as Record<string, unknown>;
    const bytes = meta.downloadedBytes ?? meta.compressedBytes;
    const [{ gtins = 0 } = {}] = await data.$queryRawUnsafe<Array<{ gtins: number | bigint }>>(
      'SELECT COUNT(DISTINCT "gtin") AS gtins FROM "BarcodeReference" WHERE "source" = ?',
      id,
    );
    out(`  status=${state?.lastSyncStatus ?? '?'}  rows=${state?.itemCount ?? 0}  distinct barcodes=${Number(gtins)}  downloaded=${megabytes(bytes)}  time=${seconds}s`);
    if (state?.lastError) out(`  error: ${state.lastError}`);
    if (state?.lastSyncStatus !== 'OK') allOk = false;
    summary.push(`${id.padEnd(18)} ${String(state?.lastSyncStatus).padEnd(6)} rows=${String(state?.itemCount ?? 0).padEnd(7)} distinct=${String(Number(gtins)).padEnd(7)} ${megabytes(bytes).padEnd(10)} ${seconds}s`);
  }
  out('\n== Summary');
  for (const line of summary) out(`  ${line}`);
  await printTotals(data);
  return allOk;
}

async function main(): Promise<number> {
  const options = parseCliArgs(process.argv.slice(2));
  loadDotEnv();
  const config = loadConfig();
  ensureDatabaseMigrated(config.databaseUrl);
  const prisma = createPrismaClient(config.databaseUrl);
  const data = openReferenceDatabase(config);
  const sample = options.offSampleMb === null ? null : options.offSampleMb * 1024 * 1024;
  const module = createReferenceModule({
    prisma,
    data,
    config,
    nightly: false,
    log: (message) => out(`  [log] ${message}`),
    importers: defaultImporters().map((importer) =>
      sample !== null && importer.id === 'OPEN_FOOD_FACTS' ? createOffImporter({ maxCompressedBytes: sample }) : importer,
    ),
  });
  // Ctrl+C: cancel the running import cleanly (status ERROR "Cancelled", rows stay) instead of leaving RUNNING behind.
  const stop = (): void => {
    out('\nStopping: finishing the current batch...');
    process.exitCode = 130;
    void module.stop(); // main() then ends normally; the timer is only a fallback if something hangs
    setTimeout(() => process.exit(130), 20_000).unref();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  try {
    switch (options.command) {
      case 'sync': {
        const targets = options.sources.length > 0 ? options.sources : [...FIRST_SYNC_ORDER];
        out(`Database: ${config.referenceDatabaseUrl.replace(/^file:/, '')}`);
        return (await runSync(module, prisma, data, targets, options.force)) ? 0 : 1;
      }
      case 'lookup': {
        if (options.rest.length === 0) throw new Error('Give at least one barcode');
        let found = 0;
        let valid = 0;
        for (const raw of options.rest) {
          const gtin = normalizeGtin(raw);
          if (gtin === null) {
            out(`${raw.padEnd(16)} INVALID (not a GTIN with a correct check digit)`);
            continue;
          }
          valid += 1;
          const hits = await module.lookupBarcode(gtin);
          if (hits.length > 0) found += 1;
          out(`${raw.padEnd(16)} ${hits.length === 0 ? 'not found' : `${hits.length} hit(s)`}`);
          for (const hit of hits) out(`    ${describeHit(hit)}`);
        }
        out(`\nHit rate: ${found} of ${valid} valid barcode(s) found (${options.rest.length - valid} invalid)`);
        return 0;
      }
      case 'search': {
        const hits = await module.searchByName(options.rest[0] ?? '', Number(options.rest[1] ?? '10'));
        for (const hit of hits) out(`${hit.gtin}  ${describeHit(hit)}`);
        if (hits.length === 0) out('no results');
        return 0;
      }
      case 'status': {
        for (const s of await module.sync.listSources()) {
          out(`${s.id.padEnd(18)} enabled=${s.enabled} status=${s.lastSyncStatus ?? 'never'} rows=${s.itemCount} last=${s.lastSyncAt ?? '-'}`);
        }
        await printTotals(data);
        return 0;
      }
    }
  } finally {
    await module.stop();
    await data.$disconnect();
    await prisma.$disconnect();
  }
}

// Exit by letting the event loop drain (`process.exitCode`), not `process.exit()`: on Windows an explicit exit
// while HTTP sockets are still closing can abort Node with a libuv assertion and a crash exit code.
main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
