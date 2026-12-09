// `npm run backup [-- --note "text"]`: take a consistent backup of the live database NOW.
// Uses SQLite's online backup API, so it is safe while the server is running and people are counting.
// The copy goes to <DATA_DIR>/backups/stock-YYYYMMDD-HHmmss.db and is integrity-checked.
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadConfig, loadDotEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/client.js';
import { backupsDir, createBackupFile, databaseFile } from '../src/modules/backup/files.js';
import { rememberBackup } from '../src/modules/backup/manifest.js';

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { note: { type: 'string' } } });
  loadDotEnv();
  const config = loadConfig();
  const dbFile = databaseFile(config);
  if (!existsSync(dbFile)) {
    console.error(`There is no database at ${dbFile}. Nothing to back up.`);
    return 1;
  }

  const created = await createBackupFile({ dbFile, dir: backupsDir(config.dataDir), now: new Date() });
  const megabytes = (created.sizeBytes / (1024 * 1024)).toFixed(2);
  console.log(`Backup written: ${created.path} (${megabytes} MB)`);
  console.log(created.integrity.ok ? 'Integrity check of the copy: ok' : `Integrity check of the copy FAILED: ${created.integrity.messages.join('; ')}`);

  rememberBackup(backupsDir(config.dataDir), created.file, {
    kind: 'MANUAL',
    note: values.note ?? 'Taken with `npm run backup`',
    createdById: null,
    integrityOk: created.integrity.ok,
  });

  // Register it in the BackupRecord table so the Settings page lists it with its kind. Best effort.
  const prisma = createPrismaClient(config.databaseUrl);
  try {
    await prisma.backupRecord.create({
      data: {
        file: created.file,
        sizeBytes: created.sizeBytes,
        kind: 'MANUAL',
        integrityOk: created.integrity.ok,
        note: values.note ?? 'Taken with `npm run backup`',
      },
    });
  } catch (error) {
    console.warn('The backup file is fine, but it could not be registered in the database:', error instanceof Error ? error.message : error);
  } finally {
    await prisma.$disconnect();
  }
  return created.integrity.ok ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error('Backup failed:', error);
    process.exit(1);
  });
