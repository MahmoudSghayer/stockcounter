import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * Prisma's SQLite adapter opens ONE better-sqlite3 connection per client and does not
 * expose a hook for pragmas, so we run them every time the connection is (re)opened.
 * - WAL: readers (backups, exports) never block the writer.
 * - busy_timeout 5000: wait for another process's write lock instead of failing.
 * - foreign_keys ON: required for the RESTRICT relations (also better-sqlite3's default).
 * - synchronous NORMAL: durable enough with WAL, much faster than FULL.
 */
class StockCounterSqliteAdapter extends PrismaBetterSqlite3 {
  override async connect(): ReturnType<PrismaBetterSqlite3['connect']> {
    const connection = await super.connect();
    await connection.executeScript(
      'PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL;',
    );
    return connection;
  }
}

/**
 * Create the app's single PrismaClient for a database file.
 * `databaseUrl` must be an ABSOLUTE `file:` URL (relative paths resolve against the
 * process cwd here but against the config directory for the Prisma CLI).
 *
 * RULES for all server code (see docs/WAVE1-HANDOFF.md):
 * - One client per database file. The adapter serializes transactions on one connection.
 * - A query issued OUTSIDE `$transaction` while a transaction is open runs INSIDE it
 *   (same connection): it can see uncommitted rows and be rolled back with it. So every
 *   WRITE goes through `withTransaction` (db/transaction.ts), never straight on the client.
 */
export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({ adapter: new StockCounterSqliteAdapter({ url: databaseUrl }) });
}

/** `file:C:/data/x.db` → `C:/data/x.db` */
export function databaseFileFromUrl(databaseUrl: string): string {
  return databaseUrl.replace(/^file:/, '');
}
