import Database from 'better-sqlite3';
import type { AppConfig } from '../../config/env.js';
import { createPrismaClient, databaseFileFromUrl } from '../../db/client.js';
import { ensureDatabaseMigrated } from '../../db/migrate.js';
import type { PrismaClient } from '../../db/types.js';

/**
 * The reference data lives in a database file of its own, next to the app database: millions of catalogue rows
 * that can be downloaded again must not swell every backup of the real inventory, and a long import must not hold
 * the app database's write lock. Both files get the same migrations; this one only uses the reference tables.
 * It is not part of the backups: if it is lost, "Update all" on the Reference data page rebuilds it.
 */

const ROW_COLUMNS = [
  'gtin',
  'source',
  'nameHe',
  'nameEn',
  'brand',
  'manufacturer',
  'sizeText',
  'retailPriceAgorot',
  'chainName',
  'sourceUpdatedAt',
  'importedAt',
  'searchText',
]
  .map((column) => `"${column}"`)
  .join(',');

/**
 * First start with a separate file: bring over the rows the app database already holds, so lookups keep working
 * before the next sync. The sources' last-sync times are NOT copied: what they cover has grown, so every source is
 * due again at the next scheduled time. Does nothing once the reference database has content. Returns the rows
 * copied.
 */
export function seedReferenceDatabase(appDatabaseUrl: string, referenceDatabaseUrl: string): number {
  if (appDatabaseUrl === referenceDatabaseUrl) return 0;
  const db = new Database(databaseFileFromUrl(referenceDatabaseUrl));
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('journal_mode = WAL');
    const { filled } = db
      .prepare('SELECT EXISTS (SELECT 1 FROM "BarcodeReference") OR EXISTS (SELECT 1 FROM "ReferenceSource") AS filled')
      .get() as { filled: number };
    if (filled === 1) return 0;
    db.prepare('ATTACH DATABASE ? AS app').run(databaseFileFromUrl(appDatabaseUrl));
    const copy = db.transaction((): number => {
      const rows = db
        .prepare(`INSERT INTO main."BarcodeReference" (${ROW_COLUMNS}) SELECT ${ROW_COLUMNS} FROM app."BarcodeReference"`)
        .run().changes;
      db.prepare(
        'INSERT INTO main."ReferenceSource" ("id","enabled","itemCount") SELECT "id","enabled","itemCount" FROM app."ReferenceSource"',
      ).run();
      return rows;
    });
    return copy();
  } finally {
    db.close();
  }
}

function catalogueRows(db: Database.Database): number {
  return (db.prepare('SELECT count(*) AS n FROM "BarcodeReference"').get() as { n: number }).n;
}

/**
 * After the move, the app database's own copy of the catalogue is dead weight that every backup would carry. Once the
 * reference file holds at least as many rows, empty it (the triggers keep its search indexes in step) and give the
 * space back, so backups of the real data stay small. Never removes the only copy: with fewer rows in the reference
 * file it does nothing. Returns the rows removed.
 */
export function retireLegacyReferenceRows(appDatabaseUrl: string, referenceDatabaseUrl: string): number {
  if (appDatabaseUrl === referenceDatabaseUrl) return 0;
  const app = new Database(databaseFileFromUrl(appDatabaseUrl));
  try {
    app.pragma('busy_timeout = 5000');
    const legacy = catalogueRows(app);
    if (legacy === 0) return 0;
    const reference = new Database(databaseFileFromUrl(referenceDatabaseUrl), { readonly: true, fileMustExist: true });
    try {
      if (catalogueRows(reference) < legacy) return 0;
    } finally {
      reference.close();
    }
    app.prepare('DELETE FROM "BarcodeReference"').run();
    try {
      app.exec('VACUUM');
      app.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Busy right now: the rows are gone and the file shrinks the next time something compacts it.
    }
    return legacy;
  } finally {
    app.close();
  }
}

/** Migrate (and on first use fill) the reference database and open its client. */
export function openReferenceDatabase(config: Pick<AppConfig, 'databaseUrl' | 'referenceDatabaseUrl'>): PrismaClient {
  ensureDatabaseMigrated(config.referenceDatabaseUrl);
  const copied = seedReferenceDatabase(config.databaseUrl, config.referenceDatabaseUrl);
  if (copied > 0) console.log(`[reference] moved ${copied} reference rows into their own database file`);
  try {
    const retired = retireLegacyReferenceRows(config.databaseUrl, config.referenceDatabaseUrl);
    if (retired > 0) console.log(`[reference] removed the old copy of ${retired} reference rows from the app database and compacted it`);
  } catch (error) {
    console.warn('[reference] could not remove the old copy from the app database (harmless):', error instanceof Error ? error.message : error);
  }
  return createPrismaClient(config.referenceDatabaseUrl);
}
