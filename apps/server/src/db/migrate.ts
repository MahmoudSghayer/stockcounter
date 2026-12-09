import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { databaseFileFromUrl } from './client.js';

/** apps/server (works from both src/db and dist/db). */
export const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MIGRATIONS_DIR = join(SERVER_DIR, 'prisma', 'migrations');

/** Migration folder names in apply order (timestamp prefix sorts lexically). */
export function listMigrationNames(dir: string = MIGRATIONS_DIR): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, 'migration.sql')))
    .map((d) => d.name)
    .sort();
}

/**
 * Apply every migration.sql to an open better-sqlite3 database with `exec` (~30 ms).
 * FOR THROWAWAY DATABASES (tests): it does not create Prisma's `_prisma_migrations`
 * table. Real databases use `ensureDatabaseMigrated` / `prisma migrate deploy`.
 */
export function applyMigrationFiles(db: Database.Database, dir: string = MIGRATIONS_DIR): string[] {
  const names = listMigrationNames(dir);
  for (const name of names) db.exec(readFileSync(join(dir, name, 'migration.sql'), 'utf8'));
  return names;
}

/** Migrations on disk that the database file has not applied yet (all of them if the file is missing). */
export function pendingMigrations(databaseUrl: string): string[] {
  const all = listMigrationNames();
  const file = databaseFileFromUrl(databaseUrl);
  if (!existsSync(file)) return all;
  const db = new Database(file, { readonly: true });
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_prisma_migrations'")
      .get();
    if (!hasTable) return all;
    const applied = new Set(
      (
        db
          .prepare('SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL')
          .all() as { migration_name: string }[]
      ).map((r) => r.migration_name),
    );
    return all.filter((n) => !applied.has(n));
  } finally {
    db.close();
  }
}

/** Run `prisma migrate deploy` against `databaseUrl` using the repo's pinned Prisma CLI. */
export function runMigrateDeploy(databaseUrl: string): void {
  const require = createRequire(import.meta.url);
  const prismaCli = require.resolve('prisma/build/index.js');
  const result = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(`prisma migrate deploy failed (exit code ${result.status ?? 'unknown'})`);
  }
}

/** Create the data directory if needed and apply pending migrations. Used at server start and by `npm run db:migrate`. */
export function ensureDatabaseMigrated(databaseUrl: string): { applied: string[] } {
  mkdirSync(dirname(databaseFileFromUrl(databaseUrl)), { recursive: true });
  const pending = pendingMigrations(databaseUrl);
  if (pending.length > 0) {
    console.log(`[db] applying ${pending.length} migration(s): ${pending.join(', ')}`);
    runMigrateDeploy(databaseUrl);
  }
  return { applied: pending };
}
