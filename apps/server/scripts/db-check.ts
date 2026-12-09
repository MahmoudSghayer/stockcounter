// `npm run db:check [-- --json]`: look at the live database without changing it (safe while the server runs).
// Integrity check, foreign keys, migrations, counts, file sizes and the age of the newest backup.
// Exit code 0 = healthy, 1 = a problem was found.
import { existsSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig, loadDotEnv } from '../src/config/env.js';
import {
  backupsDir,
  compareMigrations,
  databaseFile,
  foreignKeyViolations,
  inspectDatabaseFile,
  listBackupFiles,
  restoreProblem,
} from '../src/modules/backup/files.js';

function size(file: string): number {
  return existsSync(file) ? statSync(file).size : 0;
}

function main(): number {
  const { values } = parseArgs({ options: { json: { type: 'boolean' } } });
  loadDotEnv();
  const config = loadConfig();
  const dbFile = databaseFile(config);
  if (!existsSync(dbFile)) {
    console.error(`There is no database at ${dbFile}`);
    return 1;
  }
  const inspection = inspectDatabaseFile(dbFile);
  const migrations = compareMigrations(inspection.migrationsApplied);
  const foreignKeys = inspection.integrity.ok ? foreignKeyViolations(dbFile) : [];
  const problem = restoreProblem(inspection, migrations);
  const newestBackup = listBackupFiles(backupsDir(config.dataDir))[0] ?? null;
  const healthy = problem === null && foreignKeys.length === 0 && migrations.pending.length === 0;

  const report = {
    database: dbFile,
    sizeBytes: size(dbFile),
    walBytes: size(`${dbFile}-wal`),
    integrity: inspection.integrity,
    foreignKeyViolations: foreignKeys,
    recognised: inspection.recognised,
    counts: inspection.counts,
    newestAuditEventAt: inspection.newestAuditEventAt,
    migrations,
    newestBackup: newestBackup ? { file: newestBackup.file, at: newestBackup.modifiedAt.toISOString(), sizeBytes: newestBackup.sizeBytes } : null,
    healthy,
  };
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
    return healthy ? 0 : 1;
  }

  const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  console.log(`Database:        ${dbFile} (${mb(report.sizeBytes)}, write-ahead log ${mb(report.walBytes)})`);
  console.log(`Integrity check: ${inspection.integrity.ok ? 'ok' : `FAILED - ${inspection.integrity.messages.join('; ')}`}`);
  console.log(`Foreign keys:    ${foreignKeys.length === 0 ? 'ok' : `${foreignKeys.length} problem(s): ${foreignKeys.join('; ')}`}`);
  console.log(`StockCounter DB: ${inspection.recognised ? 'yes' : 'NO (core tables are missing)'}`);
  console.log(`Data:            ${inspection.counts.users} users, ${inspection.counts.countSessions} inventory sessions, ${inspection.counts.products} products, ${inspection.counts.auditEvents} audit events`);
  console.log(`Newest event:    ${inspection.newestAuditEventAt ?? '(none)'}`);
  console.log(
    `Migrations:      ${migrations.applied} applied of ${migrations.known} known` +
      (migrations.pending.length > 0 ? ` - PENDING: ${migrations.pending.join(', ')} (they are applied when the server starts)` : '') +
      (migrations.unknown.length > 0 ? ` - UNKNOWN to this app: ${migrations.unknown.join(', ')}` : ''),
  );
  console.log(
    `Newest backup:   ${newestBackup ? `${newestBackup.file} (${newestBackup.modifiedAt.toLocaleString()})` : 'NONE - run `npm run backup`'}`,
  );
  console.log(healthy ? '\nAll good.' : '\nA problem was found (see above).');
  return healthy ? 0 : 1;
}

process.exit(main());
