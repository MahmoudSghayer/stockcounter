import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import { backupFileName, isBackupFileName } from '@stockcounter/shared';
import { databaseFileFromUrl } from '../../db/client.js';
import { listMigrationNames, runMigrateDeploy } from '../../db/migrate.js';

/**
 * File-level backup/restore primitives. They know nothing about Express, Prisma or the AppContext, so the
 * server (`service.ts`) and the command-line tools (`scripts/backup.ts`, `restore.ts`, `db-check.ts`) share them.
 *
 * Rules (SPEC section 16): a live SQLite file is NEVER copied with a plain file copy. Backups use SQLite's online
 * backup API through better-sqlite3 on a separate read-only connection, so they are consistent while users write.
 */

export const BACKUPS_SUBDIR = 'backups';

export function backupsDir(dataDir: string): string {
  return join(dataDir, BACKUPS_SUBDIR);
}

export function databaseFile(config: { databaseUrl: string }): string {
  return databaseFileFromUrl(config.databaseUrl);
}

export function databaseUrlOf(file: string): string {
  return `file:${file.split('\\').join('/')}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

/** Run a file operation again while Windows (antivirus, a closing connection) still holds the file. */
export async function retryFs<T>(
  operation: () => T,
  options: { attempts?: number; delayMs?: number; beforeRetry?: () => Promise<void> | void } = {},
): Promise<T> {
  const attempts = options.attempts ?? 40;
  const delayMs = options.delayMs ?? 100;
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      last = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !TRANSIENT_FS_CODES.has(code)) throw error;
      await sleep(delayMs);
      await options.beforeRetry?.();
    }
  }
  throw last;
}

// --- integrity ------------------------------------------------------------------------------------------------

export interface IntegrityResult {
  ok: boolean;
  /** `PRAGMA integrity_check` output (at most 20 lines) or the error text. */
  messages: string[];
}

/** `PRAGMA integrity_check` on a SQLite file, through a read-only connection (safe on the live database too). */
export function integrityCheckFile(file: string): IntegrityResult {
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const rows = db.pragma('integrity_check') as Array<Record<string, string>>;
    const messages = rows.map((row) => String(Object.values(row)[0] ?? '')).slice(0, 20);
    return { ok: messages.length === 1 && messages[0] === 'ok', messages };
  } catch (error) {
    return { ok: false, messages: [error instanceof Error ? error.message : String(error)] };
  } finally {
    db?.close();
  }
}

/** `PRAGMA foreign_key_check`: rows that point at a row that does not exist (at most 20 reported). */
export function foreignKeyViolations(file: string): string[] {
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const rows = db.pragma('foreign_key_check') as Array<{ table: string; rowid: number; parent: string }>;
    return rows.slice(0, 20).map((r) => `${r.table} row ${r.rowid} -> missing ${r.parent}`);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  } finally {
    db?.close();
  }
}

/**
 * Turn a copy into ONE self-contained file: rollback-journal mode, so opening it never creates -wal / -shm files
 * next to it (the live database is in WAL mode, and the online backup keeps that flag in the copy's header).
 * The server switches a restored file back to WAL when it connects.
 */
export function makeSelfContained(file: string): void {
  const db = new Database(file, { fileMustExist: true });
  try {
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
  for (const suffix of ['-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
}

// --- taking a backup ------------------------------------------------------------------------------------------

/**
 * Copy the database into `destFile` with SQLite's online backup API. The whole file goes in ONE step: if other
 * connections write between steps SQLite restarts the copy, so a busy database could otherwise never finish.
 */
export async function writeOnlineBackup(dbFile: string, destFile: string): Promise<void> {
  const source = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    await source.backup(destFile, { progress: () => 0x7fffffff });
  } finally {
    source.close();
  }
}

export interface BackupFileResult {
  file: string;
  path: string;
  sizeBytes: number;
  integrity: IntegrityResult;
}

/**
 * Take one backup into `dir` as `stock-YYYYMMDD-HHmmss.db`: written as `.partial`, integrity-checked, then renamed,
 * so a half-written file never looks like a backup. A damaged copy is still kept (flagged) so it can be inspected.
 */
export async function createBackupFile(options: { dbFile: string; dir: string; now: Date }): Promise<BackupFileResult> {
  mkdirSync(options.dir, { recursive: true });
  let attempt = 0;
  let file = backupFileName(options.now, attempt);
  while (existsSync(join(options.dir, file)) || existsSync(join(options.dir, `${file}.partial`))) {
    attempt += 1;
    file = backupFileName(options.now, attempt);
  }
  const finalPath = join(options.dir, file);
  const partialPath = `${finalPath}.partial`;
  try {
    await writeOnlineBackup(options.dbFile, partialPath);
    makeSelfContained(partialPath);
    const integrity = integrityCheckFile(partialPath);
    await retryFs(() => renameSync(partialPath, finalPath));
    return { file, path: finalPath, sizeBytes: statSync(finalPath).size, integrity };
  } catch (error) {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${partialPath}${suffix}`, { force: true });
    throw error;
  }
}

export interface BackupFileInfo {
  file: string;
  path: string;
  sizeBytes: number;
  modifiedAt: Date;
}

/** The `stock-*.db` files in the backups folder, newest first. */
export function listBackupFiles(dir: string): BackupFileInfo[] {
  if (!existsSync(dir)) return [];
  const out: BackupFileInfo[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !isBackupFileName(entry.name)) continue;
    const path = join(dir, entry.name);
    const stat = statSync(path);
    out.push({ file: entry.name, path, sizeBytes: stat.size, modifiedAt: stat.mtime });
  }
  return out.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime() || b.file.localeCompare(a.file));
}

/** Remove `*.partial` leftovers older than an hour (a crash while a backup was being written). */
export function removeStalePartials(dir: string, now: Date): string[] {
  if (!existsSync(dir)) return [];
  const removed: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.partial')) continue;
    const path = join(dir, entry.name);
    if (now.getTime() - statSync(path).mtime.getTime() > 3_600_000) {
      rmSync(path, { force: true });
      removed.push(entry.name);
    }
  }
  return removed;
}

// --- looking inside a database file ---------------------------------------------------------------------------

const CORE_TABLES = ['User', 'CountSession', 'Product', 'ProductBarcode', 'AuditEvent', 'AppSetting'] as const;

export interface DatabaseInspection {
  integrity: IntegrityResult;
  /** The core StockCounter tables exist. */
  recognised: boolean;
  counts: { users: number; countSessions: number; products: number; auditEvents: number };
  newestAuditEventAt: string | null;
  /** Prisma migrations the file has applied; null when the file has no `_prisma_migrations` table (an unmanaged copy). */
  migrationsApplied: string[] | null;
}

const EMPTY_COUNTS = { users: 0, countSessions: 0, products: 0, auditEvents: 0 };

export function inspectDatabaseFile(file: string): DatabaseInspection {
  const integrity = integrityCheckFile(file);
  const empty: DatabaseInspection = {
    integrity,
    recognised: false,
    counts: { ...EMPTY_COUNTS },
    newestAuditEventAt: null,
    migrationsApplied: null,
  };
  if (!integrity.ok) return empty;
  let db: Database.Database | null = null;
  try {
    const opened = new Database(file, { readonly: true, fileMustExist: true });
    db = opened;
    const tables = new Set(
      (opened.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name),
    );
    const recognised = CORE_TABLES.every((t) => tables.has(t));
    if (!recognised) return { ...empty, recognised: false };
    const count = (table: string): number => (opened.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number }).c;
    const newest = opened.prepare('SELECT MAX("createdAt") AS m FROM "AuditEvent"').get() as { m: string | null };
    const migrationsApplied = tables.has('_prisma_migrations')
      ? (
          opened
            .prepare('SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL')
            .all() as Array<{ migration_name: string }>
        ).map((r) => r.migration_name)
      : null;
    return {
      integrity,
      recognised: true,
      counts: {
        users: count('User'),
        countSessions: count('CountSession'),
        products: count('Product'),
        auditEvents: count('AuditEvent'),
      },
      newestAuditEventAt: newest.m ? new Date(newest.m).toISOString() : null,
      migrationsApplied,
    };
  } catch (error) {
    return { ...empty, integrity: { ok: false, messages: [error instanceof Error ? error.message : String(error)] } };
  } finally {
    db?.close();
  }
}

export interface MigrationComparison {
  applied: number;
  known: number;
  /** Known to this app, missing in the file: applied during the restore. */
  pending: string[];
  /** In the file, unknown to this app: the file was written by a NEWER app. */
  unknown: string[];
}

export function compareMigrations(applied: string[] | null, known: string[] = listMigrationNames()): MigrationComparison {
  // A file without `_prisma_migrations` is an unmanaged copy (e.g. a test database): assume it is current.
  if (applied === null) return { applied: known.length, known: known.length, pending: [], unknown: [] };
  const appliedSet = new Set(applied);
  const knownSet = new Set(known);
  return {
    applied: applied.length,
    known: known.length,
    pending: known.filter((name) => !appliedSet.has(name)),
    unknown: applied.filter((name) => !knownSet.has(name)),
  };
}

/** Why a file cannot be restored, or null when it can. */
export function restoreProblem(inspection: DatabaseInspection, migrations: MigrationComparison): string | null {
  if (!inspection.integrity.ok) return `The file failed the integrity check: ${inspection.integrity.messages.join('; ')}`;
  if (!inspection.recognised) return 'The file is not a StockCounter database';
  if (migrations.unknown.length > 0) {
    return `The file was written by a newer version of the app (unknown migrations: ${migrations.unknown.join(', ')})`;
  }
  return null;
}

/** Apply the app's pending migrations to a COPY that is about to become the live database. Returns their names. */
export function migrateStagedCopy(stagedFile: string): string[] {
  const inspection = inspectDatabaseFile(stagedFile);
  const comparison = compareMigrations(inspection.migrationsApplied);
  if (comparison.pending.length === 0) return [];
  runMigrateDeploy(databaseUrlOf(stagedFile));
  return comparison.pending;
}

// --- swapping the live files ----------------------------------------------------------------------------------

const SIDECARS = ['', '-wal', '-shm'] as const;

export function stagedFileOf(dbFile: string): string {
  return `${dbFile}.restoring`;
}

/** Copy the chosen backup next to the live database, ready to be renamed into place. */
export function stageRestoreFile(source: string, stagedFile: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${stagedFile}${suffix}`, { force: true });
  copyFileSync(source, stagedFile);
  makeSelfContained(stagedFile); // a backup from before this fix, or one copied by hand, may still carry the WAL flag
}

/**
 * Replace the database files. The current `db`, `db-wal` and `db-shm` are MOVED into `asideDir` (never deleted:
 * leftover WAL pages of the old database must not be applied to the new file, and the old files are the way back),
 * then the staged copy is renamed into place. The caller must have closed every connection first;
 * `beforeRetry` lets it close one that sneaked back in while Windows still held a file.
 */
export async function swapDatabaseFiles(options: {
  dbFile: string;
  stagedFile: string;
  asideDir: string;
  beforeRetry?: () => Promise<void> | void;
}): Promise<void> {
  mkdirSync(options.asideDir, { recursive: true });
  const retryOptions = options.beforeRetry ? { beforeRetry: options.beforeRetry } : {};
  for (const suffix of SIDECARS) {
    const from = `${options.dbFile}${suffix}`;
    if (!existsSync(from)) continue;
    const to = join(options.asideDir, `${basename(options.dbFile)}${suffix}`);
    await retryFs(() => renameSync(from, to), retryOptions);
  }
  await retryFs(() => renameSync(options.stagedFile, options.dbFile), retryOptions);
}

/** Undo `swapDatabaseFiles`: put the files in `asideDir` back and drop whatever is at the live path now. */
export async function undoSwapDatabaseFiles(options: {
  dbFile: string;
  asideDir: string;
  beforeRetry?: () => Promise<void> | void;
}): Promise<void> {
  const retryOptions = options.beforeRetry ? { beforeRetry: options.beforeRetry } : {};
  for (const suffix of SIDECARS) {
    await retryFs(() => rmSync(`${options.dbFile}${suffix}`, { force: true }), retryOptions);
  }
  for (const suffix of SIDECARS) {
    const from = join(options.asideDir, `${basename(options.dbFile)}${suffix}`);
    if (!existsSync(from)) continue;
    await retryFs(() => renameSync(from, `${options.dbFile}${suffix}`), retryOptions);
  }
}

export function removeDirIfExists(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
