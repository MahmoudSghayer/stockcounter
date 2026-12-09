// `npm run restore -- <backup file> [--yes] [--force]`
//
// Replace the live database with a backup file. THE SERVER MUST BE STOPPED (the web page "Settings → Backups → Restore"
// does the same thing while the server runs, with maintenance mode; this command is for when it is not running,
// for example on a new machine or after the app refused to start).
//
//   <backup file>  a file name from <DATA_DIR>/backups (stock-20261207-120000.db) or any path to a .db backup
//   --yes          do not ask for the typed confirmation (scripts)
//   --force        skip the "is the server still running?" check
//
// Steps: check the file (integrity, it is a StockCounter database, not written by a NEWER app) → back up the
// CURRENT database (PRE_RESTORE) → copy the file next to the database and apply pending migrations to the COPY →
// move the old db / -wal / -shm files aside and rename the copy into place → verify.
import { existsSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { isBackupFileName } from '@stockcounter/shared';
import { loadConfig, loadDotEnv } from '../src/config/env.js';
import type { AppConfig } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/client.js';
import {
  backupsDir,
  compareMigrations,
  createBackupFile,
  databaseFile,
  inspectDatabaseFile,
  integrityCheckFile,
  migrateStagedCopy,
  removeDirIfExists,
  restoreProblem,
  stageRestoreFile,
  stagedFileOf,
  swapDatabaseFiles,
} from '../src/modules/backup/files.js';
import { reconcileBackupRecordsFor } from '../src/modules/backup/service.js';

function probe(url: string): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const client = url.startsWith('https') ? https : http;
    const request = client.get(url, { timeout: 1500, rejectUnauthorized: false }, (response) => {
      response.resume();
      resolveProbe(response.statusCode === 200);
    });
    request.on('error', () => resolveProbe(false));
    request.on('timeout', () => {
      request.destroy();
      resolveProbe(false);
    });
  });
}

async function serverIsRunning(config: AppConfig): Promise<boolean> {
  return (await probe(`http://127.0.0.1:${config.port}/api/health`)) || (await probe(`https://127.0.0.1:${config.httpsPort}/api/health`));
}

function ask(question: string): Promise<string> {
  return new Promise((resolveAnswer) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolveAnswer(answer.trim());
    });
  });
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    options: { yes: { type: 'boolean' }, force: { type: 'boolean' } },
    allowPositionals: true,
  });
  const chosen = positionals[0];
  if (!chosen) {
    console.error('Usage: npm run restore -- <backup file> [--yes] [--force]\nExample: npm run restore -- stock-20261207-120000.db');
    return 2;
  }
  loadDotEnv();
  const config = loadConfig();
  const dir = backupsDir(config.dataDir);
  const dbFile = databaseFile(config);
  const asGiven = isAbsolute(chosen) ? chosen : resolve(process.cwd(), chosen);
  const source = existsSync(asGiven) ? asGiven : isBackupFileName(chosen) ? join(dir, chosen) : asGiven;
  if (!existsSync(source) || !statSync(source).isFile()) {
    console.error(`Backup file not found: ${source}`);
    return 2;
  }

  if (!values.force && (await serverIsRunning(config))) {
    console.error(
      'The StockCounter server is running. Stop it first (close its window, or stop the scheduled task), then run this again.\n' +
        'To restore while it runs, use the Settings page of the app (it switches the app to maintenance mode safely).',
    );
    return 2;
  }

  const inspection = inspectDatabaseFile(source);
  const migrations = compareMigrations(inspection.migrationsApplied);
  const problem = restoreProblem(inspection, migrations);
  if (problem) {
    console.error(`This file cannot be restored: ${problem}`);
    return 1;
  }
  console.log(`Backup file:   ${source}`);
  console.log(`It contains:   ${inspection.counts.users} users, ${inspection.counts.countSessions} inventory sessions, ${inspection.counts.products} products, ${inspection.counts.auditEvents} audit events`);
  console.log(`Newest event:  ${inspection.newestAuditEventAt ?? '(none)'}`);
  console.log(`Migrations:    ${migrations.pending.length > 0 ? `${migrations.pending.length} will be applied` : 'up to date'}`);
  console.log(`Database:      ${dbFile}${existsSync(dbFile) ? ' (will be replaced; a backup of it is taken first)' : ' (does not exist yet)'}`);

  if (!values.yes) {
    const answer = await ask('\nType RESTORE to replace the current database with this backup: ');
    if (answer !== 'RESTORE') {
      console.log('Cancelled. Nothing was changed.');
      return 1;
    }
  }

  const staged = stagedFileOf(dbFile);
  let preRestoreFile: string | null = null;
  let preRestoreOk = false;
  if (existsSync(dbFile)) {
    try {
      const pre = await createBackupFile({ dbFile, dir, now: new Date() });
      preRestoreFile = pre.file;
      preRestoreOk = pre.integrity.ok;
      console.log(`Backup of the current database: ${pre.path}${pre.integrity.ok ? '' : ' (it FAILED its integrity check)'}`);
    } catch (error) {
      console.warn('Could not back up the current database (is it damaged?). Its files will be kept aside instead.', error instanceof Error ? error.message : error);
    }
  }

  stageRestoreFile(source, staged);
  const applied = migrateStagedCopy(staged);
  const stagedCheck = integrityCheckFile(staged);
  if (!stagedCheck.ok) {
    console.error(`The copy failed the integrity check after the migrations: ${stagedCheck.messages.join('; ')}. Nothing was changed.`);
    return 1;
  }
  const asideDir = join(dir, `replaced-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  await swapDatabaseFiles({ dbFile, stagedFile: staged, asideDir });
  const live = integrityCheckFile(dbFile);
  if (!live.ok) {
    console.error(`The restored database FAILED its integrity check: ${live.messages.join('; ')}. The previous files are in ${asideDir}`);
    return 1;
  }

  const prisma = createPrismaClient(config.databaseUrl);
  try {
    await reconcileBackupRecordsFor(prisma, dir, preRestoreFile);
  } catch (error) {
    console.warn('The restore worked, but the backup list could not be updated:', error instanceof Error ? error.message : error);
  } finally {
    await prisma.$disconnect();
  }
  if (preRestoreFile !== null && preRestoreOk) removeDirIfExists(asideDir);

  console.log(`\nRestored. ${applied.length > 0 ? `Applied ${applied.length} migration(s). ` : ''}Integrity check: ok.`);
  if (preRestoreFile === null || !preRestoreOk) console.log(`The previous database files were kept in: ${asideDir}`);
  console.log('Start the server again. (A command-line restore is not written to the audit log: there is no signed-in user.)');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error('Restore failed:', error);
    process.exit(1);
  });
