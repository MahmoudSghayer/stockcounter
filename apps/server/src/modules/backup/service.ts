import { existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { defaultSettings } from '@stockcounter/shared';
import type {
  BackupDto,
  BackupInspectDto,
  BackupKind,
  BackupListResponse,
  BackupStatusDto,
  CreateBackupResponse,
  RestorePhase,
  RestoreResultDto,
} from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { getSettings } from '../../db/app-settings.js';
import { withTransaction } from '../../db/transaction.js';
import type { Prisma } from '../../db/types.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';
import {
  backupsDir,
  compareMigrations,
  createBackupFile,
  databaseFile,
  inspectDatabaseFile,
  integrityCheckFile,
  listBackupFiles,
  migrateStagedCopy,
  removeDirIfExists,
  removeStalePartials,
  restoreProblem,
  sleep,
  stageRestoreFile,
  stagedFileOf,
  swapDatabaseFiles,
  undoSwapDatabaseFiles,
} from './files.js';
import type { BackupFileInfo } from './files.js';
import { forgetBackups, readManifest, rememberBackup } from './manifest.js';
import { selectBackupsToPrune } from './retention.js';

/** Per-AppContext runtime state of the backup module (no module-level singletons: tests build many contexts). */
interface BackupRuntime {
  /** Backups and restores run one at a time. */
  chain: Promise<unknown>;
  running: boolean;
  lastAttemptAt: Date | null;
  lastAttemptFailed: boolean;
  lastError: { at: Date; message: string } | null;
  integrity: { lastCheckAt: Date | null; ok: boolean | null; message: string | null; nextCheckAt: Date | null };
  restore: { phase: RestorePhase; startedAt: Date | null; error: string | null };
}

const runtimes = new WeakMap<AppContext, BackupRuntime>();

export function runtimeOf(ctx: AppContext): BackupRuntime {
  let runtime = runtimes.get(ctx);
  if (!runtime) {
    runtime = {
      chain: Promise.resolve(),
      running: false,
      lastAttemptAt: null,
      lastAttemptFailed: false,
      lastError: null,
      integrity: { lastCheckAt: null, ok: null, message: null, nextCheckAt: null },
      restore: { phase: 'idle', startedAt: null, error: null },
    };
    runtimes.set(ctx, runtime);
  }
  return runtime;
}

function exclusive<T>(runtime: BackupRuntime, task: () => Promise<T>): Promise<T> {
  const result = runtime.chain.then(() => task());
  runtime.chain = result.catch(() => undefined);
  return result;
}

type BackupRecordRow = Prisma.BackupRecordGetPayload<object>;

const ACTIVE_RESTORE_PHASES: readonly RestorePhase[] = ['preparing', 'backing-up', 'checking', 'swapping', 'verifying'];

export function isRestoreActive(ctx: AppContext): boolean {
  return ACTIVE_RESTORE_PHASES.includes(runtimeOf(ctx).restore.phase);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// --- taking backups -------------------------------------------------------------------------------------------

interface CreateBackupOptions {
  kind: BackupKind;
  actor?: Actor | undefined;
  note?: string | undefined;
}

interface CreatedBackup {
  file: string;
  sizeBytes: number;
  integrityOk: boolean;
  createdAt: Date;
}

/** One backup (file + BackupRecord + BACKUP_CREATE event when a user asked for it). The caller holds the lock. */
async function createBackupUnlocked(ctx: AppContext, options: CreateBackupOptions): Promise<CreatedBackup> {
  const runtime = runtimeOf(ctx);
  runtime.running = true;
  runtime.lastAttemptAt = ctx.now();
  try {
    const created = await createBackupFile({
      dbFile: databaseFile(ctx.config),
      dir: backupsDir(ctx.config.dataDir),
      now: ctx.now(),
    });
    const integrityOk = created.integrity.ok;
    const createdAt = ctx.now();
    await withTransaction(ctx.prisma, async (tx) => {
      await tx.backupRecord.create({
        data: {
          file: created.file,
          sizeBytes: created.sizeBytes,
          kind: options.kind,
          integrityOk,
          createdAt,
          createdById: options.actor?.userId ?? null,
          note: options.note ?? null,
        },
      });
      // A scheduled backup has no user: the audit trail records user actions (AuditEvent.userId is required),
      // so it is only in BackupRecord and the server log.
      if (options.actor) {
        await auditService.record(tx, {
          operationId: newOperationId(),
          actor: options.actor,
          action: 'BACKUP_CREATE',
          method: options.kind === 'MANUAL' ? 'MANUAL' : 'SYSTEM',
          newValue: { file: created.file, sizeBytes: created.sizeBytes, kind: options.kind, integrityOk },
          reason: options.note ?? null,
          meta: { integrityMessages: integrityOk ? undefined : created.integrity.messages },
        });
      }
    });
    rememberBackup(backupsDir(ctx.config.dataDir), created.file, {
      kind: options.kind,
      note: options.note ?? null,
      createdById: options.actor?.userId ?? null,
      integrityOk,
    });
    if (!integrityOk) {
      const message = `Backup ${created.file} FAILED the integrity check: ${created.integrity.messages.join('; ')}`;
      console.error(`[backup] ${message}`);
      runtime.lastError = { at: createdAt, message };
      runtime.lastAttemptFailed = true;
    } else {
      runtime.lastAttemptFailed = false;
      console.log(JSON.stringify({ event: 'backup_created', file: created.file, kind: options.kind, sizeBytes: created.sizeBytes }));
    }
    return { file: created.file, sizeBytes: created.sizeBytes, integrityOk, createdAt };
  } catch (error) {
    runtime.lastError = { at: ctx.now(), message: errorMessage(error) };
    runtime.lastAttemptFailed = true;
    console.error('[backup] failed', error);
    throw error;
  } finally {
    runtime.running = false;
  }
}

/** Take a backup now (manual, scheduled or before a restore), then apply the retention rule. */
export function createBackup(ctx: AppContext, options: CreateBackupOptions): Promise<CreateBackupResponse> {
  const runtime = runtimeOf(ctx);
  return exclusive(runtime, async () => {
    const created = await createBackupUnlocked(ctx, options);
    const pruned = await applyRetentionUnlocked(ctx);
    const list = await listBackups(ctx, { items: true });
    const backup = list.items.find((item) => item.file === created.file);
    if (!backup) throw Errors.internal('The backup file vanished right after it was written');
    return { backup, pruned };
  });
}

// --- retention ------------------------------------------------------------------------------------------------

async function applyRetentionUnlocked(ctx: AppContext): Promise<string[]> {
  const dir = backupsDir(ctx.config.dataDir);
  removeStalePartials(dir, ctx.now());
  const settings = await getSettings(ctx.prisma);
  const records = await ctx.prisma.backupRecord.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const doomed = selectBackupsToPrune(
    records.map((r) => ({ file: r.file, kind: r.kind, integrityOk: r.integrityOk, createdAt: r.createdAt })),
    {
      keepLast: settings['backup.keepLast'],
      keepDaily: settings['backup.keepDaily'],
      timeZone: settings['app.timezone'],
    },
  );
  const pruned: string[] = [];
  for (const file of doomed) {
    try {
      rmSync(join(dir, file), { force: true });
      pruned.push(file);
    } catch (error) {
      console.error(`[backup] could not delete ${file}`, error);
    }
  }
  if (pruned.length > 0) {
    await withTransaction(ctx.prisma, async (tx) => {
      await tx.backupRecord.deleteMany({ where: { file: { in: pruned } } });
    });
    forgetBackups(dir, pruned);
    console.log(JSON.stringify({ event: 'backup_pruned', files: pruned }));
  }
  return pruned;
}

export function applyRetention(ctx: AppContext): Promise<string[]> {
  return exclusive(runtimeOf(ctx), () => applyRetentionUnlocked(ctx));
}

// --- listing and status ---------------------------------------------------------------------------------------

function toDto(file: BackupFileInfo, record: BackupRecordRow | undefined, creator: string | null): BackupDto {
  return {
    file: file.file,
    sizeBytes: file.sizeBytes,
    kind: record ? (record.kind as BackupKind) : 'UNTRACKED',
    integrityOk: record ? record.integrityOk : null,
    createdAt: (record ? record.createdAt : file.modifiedAt).toISOString(),
    createdByName: creator,
    note: record?.note ?? null,
  };
}

/** Backups as they are on disk (the truth), enriched with their BackupRecord when there is one. */
export async function listBackups(ctx: AppContext, options: { items: boolean } = { items: true }): Promise<BackupListResponse> {
  const files = listBackupFiles(backupsDir(ctx.config.dataDir));
  let items: BackupDto[] = [];
  if (options.items) {
    const useDb = !isRestoreActive(ctx);
    const records = useDb ? await ctx.prisma.backupRecord.findMany() : [];
    const byFile = new Map(records.map((r) => [r.file, r]));
    const creatorIds = [...new Set(records.map((r) => r.createdById).filter((id): id is string => id !== null))];
    const users = useDb && creatorIds.length > 0 ? await ctx.prisma.user.findMany({ where: { id: { in: creatorIds } }, select: { id: true, displayName: true } }) : [];
    const names = new Map(users.map((u) => [u.id, u.displayName]));
    items = files
      .map((file) => {
        const record = byFile.get(file.file);
        return toDto(file, record, record?.createdById ? (names.get(record.createdById) ?? null) : null);
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.file.localeCompare(a.file));
  }
  return { items, status: await getStatus(ctx, files) };
}

const FAILED_BACKUP_RETRY_MS = 15 * 60_000;

/** Is an automatic backup due at `now`? (Also the rule behind `nextBackupAt`.) */
export function nextAutoBackupAt(args: {
  enabled: boolean;
  intervalHours: number;
  lastBackupAt: Date | null;
  lastAttemptAt: Date | null;
  lastAttemptFailed: boolean;
  now: Date;
}): Date | null {
  if (!args.enabled) return null;
  const interval = args.intervalHours * 3_600_000;
  // No backup yet: one is due right away (the scheduler waits ~30 s after the server starts before its first look).
  const base = args.lastBackupAt ? new Date(args.lastBackupAt.getTime() + interval) : args.now;
  if (args.lastAttemptFailed && args.lastAttemptAt) {
    const retry = new Date(args.lastAttemptAt.getTime() + Math.min(interval, FAILED_BACKUP_RETRY_MS));
    return retry > base ? retry : base;
  }
  return base;
}

export async function getStatus(ctx: AppContext, files?: BackupFileInfo[]): Promise<BackupStatusDto> {
  const runtime = runtimeOf(ctx);
  const dir = backupsDir(ctx.config.dataDir);
  const list = files ?? listBackupFiles(dir);
  const settings = isRestoreActive(ctx) ? defaultSettings() : await getSettings(ctx.prisma);
  const lastBackupAt = list[0]?.modifiedAt ?? null;
  const now = ctx.now();
  const dbFile = databaseFile(ctx.config);
  const nextBackup = nextAutoBackupAt({
    enabled: settings['backup.enabled'],
    intervalHours: settings['backup.intervalHours'],
    lastBackupAt,
    lastAttemptAt: runtime.lastAttemptAt,
    lastAttemptFailed: runtime.lastAttemptFailed,
    now,
  });
  return {
    enabled: settings['backup.enabled'],
    intervalHours: settings['backup.intervalHours'],
    keepLast: settings['backup.keepLast'],
    keepDaily: settings['backup.keepDaily'],
    lastBackupAt: lastBackupAt?.toISOString() ?? null,
    nextBackupAt: nextBackup?.toISOString() ?? null,
    running: runtime.running,
    lastError: runtime.lastError ? { at: runtime.lastError.at.toISOString(), message: runtime.lastError.message } : null,
    integrity: {
      lastCheckAt: runtime.integrity.lastCheckAt?.toISOString() ?? null,
      ok: runtime.integrity.ok,
      message: runtime.integrity.message,
      nextCheckAt: runtime.integrity.nextCheckAt?.toISOString() ?? null,
    },
    maintenance: ctx.state.maintenance,
    restore: {
      phase: runtime.restore.phase,
      startedAt: runtime.restore.startedAt?.toISOString() ?? null,
      error: runtime.restore.error,
    },
    backupsDir: dir,
    backupCount: list.length,
    totalSizeBytes: list.reduce((sum, f) => sum + f.sizeBytes, 0),
    databaseSizeBytes: existsSync(dbFile) ? statSync(dbFile).size : 0,
  };
}

// --- scheduler hooks ------------------------------------------------------------------------------------------

/** Take an automatic backup when one is due. Called by the scheduler every minute (and by tests with a fixed `now`). */
export async function runScheduledBackupIfDue(ctx: AppContext, now: Date = ctx.now()): Promise<'backup' | 'skipped'> {
  const runtime = runtimeOf(ctx);
  if (ctx.state.maintenance || runtime.running || isRestoreActive(ctx)) return 'skipped';
  const settings = await getSettings(ctx.prisma);
  const lastBackupAt = listBackupFiles(backupsDir(ctx.config.dataDir))[0]?.modifiedAt ?? null;
  const due = nextAutoBackupAt({
    enabled: settings['backup.enabled'],
    intervalHours: settings['backup.intervalHours'],
    lastBackupAt,
    lastAttemptAt: runtime.lastAttemptAt,
    lastAttemptFailed: runtime.lastAttemptFailed,
    now,
  });
  if (due === null || due.getTime() > now.getTime()) return 'skipped';
  await createBackup(ctx, { kind: 'AUTO', note: 'Scheduled backup' });
  return 'backup';
}

/** `PRAGMA integrity_check` on the LIVE database through a separate read-only connection. */
export function runLiveIntegrityCheck(ctx: AppContext, nextCheckInMs?: number): BackupStatusDto['integrity'] {
  const runtime = runtimeOf(ctx);
  const result = integrityCheckFile(databaseFile(ctx.config));
  const now = ctx.now();
  runtime.integrity = {
    lastCheckAt: now,
    ok: result.ok,
    message: result.ok ? null : result.messages.join('; '),
    nextCheckAt: nextCheckInMs === undefined ? runtime.integrity.nextCheckAt : new Date(now.getTime() + nextCheckInMs),
  };
  if (!result.ok) console.error(`[integrity] the live database FAILED its integrity check: ${result.messages.join('; ')}`);
  return {
    lastCheckAt: now.toISOString(),
    ok: result.ok,
    message: runtime.integrity.message,
    nextCheckAt: runtime.integrity.nextCheckAt?.toISOString() ?? null,
  };
}

// --- inspecting a backup --------------------------------------------------------------------------------------

export function inspectBackup(ctx: AppContext, file: string): BackupInspectDto {
  const path = join(backupsDir(ctx.config.dataDir), file);
  if (!existsSync(path)) throw Errors.notFound('Backup file');
  const inspection = inspectDatabaseFile(path);
  const migrations = compareMigrations(inspection.migrationsApplied);
  const problem = restoreProblem(inspection, migrations);
  return {
    file,
    sizeBytes: statSync(path).size,
    integrityOk: inspection.integrity.ok,
    integrityMessages: inspection.integrity.messages,
    recognised: inspection.recognised,
    counts: inspection.counts,
    newestAuditEventAt: inspection.newestAuditEventAt,
    migrations: { applied: migrations.applied, known: migrations.known, pending: migrations.pending, unknown: migrations.unknown },
    restorable: problem === null,
    problem,
  };
}

// --- restore --------------------------------------------------------------------------------------------------

function setPhase(ctx: AppContext, phase: RestorePhase, error: string | null = null): void {
  const runtime = runtimeOf(ctx);
  runtime.restore = { phase, startedAt: runtime.restore.startedAt, error };
}

/** Wait until every transaction that was open when maintenance mode started has finished (they queue on one connection). */
async function drainWrites(ctx: AppContext): Promise<void> {
  await withTransaction(ctx.prisma, async (tx) => {
    await tx.$queryRaw`SELECT 1`;
  });
  await sleep(150);
}

function timestampForFolder(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** After the swap: BackupRecord rows that the restored database does not know about are re-created from the files. */
export async function reconcileBackupRecordsFor(prisma: AppContext['prisma'], dir: string, preRestoreFile: string | null): Promise<void> {
  const files = listBackupFiles(dir);
  const present = new Set(files.map((f) => f.file));
  const manifest = readManifest(dir);
  await withTransaction(prisma, async (tx) => {
    const known = await tx.backupRecord.findMany({ select: { file: true } });
    const knownFiles = new Set(known.map((r) => r.file));
    const stale = known.filter((r) => !present.has(r.file)).map((r) => r.file);
    if (stale.length > 0) await tx.backupRecord.deleteMany({ where: { file: { in: stale } } });
    for (const file of files) {
      if (knownFiles.has(file.file)) continue;
      // The kind comes from the index next to the files (it survives the swap); unknown files are 'MANUAL': never pruned.
      const known = manifest[file.file];
      const isPre = file.file === preRestoreFile;
      await tx.backupRecord.create({
        data: {
          file: file.file,
          sizeBytes: file.sizeBytes,
          kind: isPre ? 'PRE_RESTORE' : (known?.kind ?? 'MANUAL'),
          integrityOk: isPre ? true : (known?.integrityOk ?? null),
          createdAt: file.modifiedAt,
          createdById: null,
          note: known?.note ?? (isPre ? 'Automatic backup before a restore' : 'Registered after a restore'),
        },
      });
    }
  });
}

function reconcileBackupRecords(ctx: AppContext, preRestoreFile: string | null): Promise<void> {
  return reconcileBackupRecordsFor(ctx.prisma, backupsDir(ctx.config.dataDir), preRestoreFile);
}

/**
 * Restore the database from a backup file while the server keeps running.
 *
 *  1. maintenance mode on (every API write answers 503; backup and auth routes stay open);
 *  2. the chosen file is inspected (integrity, StockCounter tables, migrations) before anything is touched;
 *  3. open transactions are drained, then an automatic PRE_RESTORE backup of the CURRENT database is taken;
 *  4. the file is copied next to the database and migrated there (the live database is still untouched);
 *  5. the Prisma connection is closed, the old files (db, -wal, -shm) are MOVED aside, the new file is renamed
 *     into place and the connection is reopened;
 *  6. the result is verified; any failure puts the old files back;
 *  7. a BACKUP_RESTORE event is written (into the RESTORED database), backup records are reconciled, sockets
 *     are dropped so every client refetches, and maintenance mode ends.
 */
export async function restoreBackup(ctx: AppContext, actor: Actor, file: string): Promise<RestoreResultDto> {
  const runtime = runtimeOf(ctx);
  if (isRestoreActive(ctx)) throw Errors.conflict('A restore is already running');
  const dir = backupsDir(ctx.config.dataDir);
  const sourcePath = join(dir, file);
  if (!existsSync(sourcePath)) throw Errors.notFound('Backup file');
  runtime.restore = { phase: 'preparing', startedAt: ctx.now(), error: null };

  return exclusive(runtime, async () => {
    const started = Date.now();
    const dbFile = databaseFile(ctx.config);
    const staged = stagedFileOf(dbFile);
    const asideDir = join(dir, `replaced-${timestampForFolder(ctx.now())}`);
    let disconnected = false;
    let swapped = false;
    let preRestoreFile: string | null = null;
    let preRestoreOk = false;
    const dropConnection = async (): Promise<void> => {
      await ctx.prisma.$disconnect();
    };
    ctx.state.maintenance = true;
    try {
      setPhase(ctx, 'checking');
      const inspection = inspectDatabaseFile(sourcePath);
      const comparison = compareMigrations(inspection.migrationsApplied);
      const problem = restoreProblem(inspection, comparison);
      if (problem) throw Errors.unprocessable(problem);

      await drainWrites(ctx);

      setPhase(ctx, 'backing-up');
      try {
        const pre = await createBackupUnlocked(ctx, {
          kind: 'PRE_RESTORE',
          actor,
          note: `Automatic backup before restoring ${file}`,
        });
        preRestoreFile = pre.file;
        preRestoreOk = pre.integrityOk;
      } catch (error) {
        // A damaged live database may not even be backed up: the restore is exactly what repairs it. The old
        // files are moved aside (not deleted) below, so nothing is lost.
        console.error('[restore] the pre-restore backup failed; the old database files will be kept aside', error);
      }

      setPhase(ctx, 'swapping');
      stageRestoreFile(sourcePath, staged);
      const migrationsApplied = migrateStagedCopy(staged);
      const stagedCheck = integrityCheckFile(staged);
      if (!stagedCheck.ok) throw Errors.unprocessable(`The restored copy failed the integrity check: ${stagedCheck.messages.join('; ')}`);

      await ctx.prisma.$disconnect();
      disconnected = true;
      await swapDatabaseFiles({ dbFile, stagedFile: staged, asideDir, beforeRetry: dropConnection });
      swapped = true;
      await ctx.prisma.$connect();
      disconnected = false;

      setPhase(ctx, 'verifying');
      const live = integrityCheckFile(dbFile);
      if (!live.ok) throw Errors.internal(`The restored database failed the integrity check: ${live.messages.join('; ')}`);
      await ctx.prisma.user.count();

      const afterwards = await finishRestore(ctx, actor, { file, preRestoreFile, migrationsApplied });
      if (preRestoreFile !== null && preRestoreOk) removeDirIfExists(asideDir);
      setPhase(ctx, 'done');
      console.log(JSON.stringify({ event: 'backup_restored', file, preRestoreFile, migrationsApplied }));
      return {
        restoredFile: file,
        preRestoreFile: preRestoreFile ?? '',
        migrationsApplied,
        durationMs: Date.now() - started,
        actorMissingInRestoredDb: afterwards.actorMissing,
        signInAgain: afterwards.signInAgain,
      };
    } catch (error) {
      setPhase(ctx, 'failed', errorMessage(error));
      console.error('[restore] failed', error);
      if (swapped) {
        try {
          await ctx.prisma.$disconnect();
          await undoSwapDatabaseFiles({ dbFile, asideDir, beforeRetry: dropConnection });
          console.error('[restore] rolled back: the previous database files are back in place');
        } catch (undoError) {
          console.error(`[restore] ROLLBACK FAILED. The previous database files are in ${asideDir}`, undoError);
        }
      }
      throw error;
    } finally {
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${staged}${suffix}`, { force: true });
      if (disconnected || swapped) {
        try {
          await ctx.prisma.$connect();
        } catch (connectError) {
          console.error('[restore] could not reopen the database connection', connectError);
        }
      }
      ctx.state.maintenance = false;
    }
  });
}

/** The bookkeeping after a successful swap, in the RESTORED database. Failures here are logged, never fatal. */
async function finishRestore(
  ctx: AppContext,
  actor: Actor,
  info: { file: string; preRestoreFile: string | null; migrationsApplied: string[] },
): Promise<{ actorMissing: boolean; signInAgain: boolean }> {
  let actorMissing = false;
  let signInAgain = false;
  try {
    await reconcileBackupRecords(ctx, info.preRestoreFile);
  } catch (error) {
    console.error('[restore] could not reconcile the backup records', error);
  }
  try {
    const session = await ctx.prisma.authSession.findUnique({ where: { id: actor.authSessionId } });
    signInAgain = !session || session.revokedAt !== null || session.expiresAt.getTime() <= ctx.now().getTime();
    await withTransaction(ctx.prisma, async (tx) => {
      const own = await tx.user.findUnique({ where: { id: actor.userId } });
      actorMissing = !own;
      const attributed = own ?? (await tx.user.findFirst({ where: { isActive: true, role: 'ADMIN' }, orderBy: { createdAt: 'asc' } }));
      if (!attributed) return; // an empty users table: there is nobody to attribute the event to
      await auditService.record(tx, {
        operationId: newOperationId(),
        actor: own
          ? actor
          : { userId: attributed.id, username: attributed.username, displayName: attributed.displayName },
        action: 'BACKUP_RESTORE',
        method: 'MANUAL',
        newValue: { restoredFile: info.file, preRestoreFile: info.preRestoreFile, migrationsApplied: info.migrationsApplied },
        meta: {
          requestedBy: { userId: actor.userId, username: actor.username, displayName: actor.displayName },
          actorMissingInRestoredDb: actorMissing,
        },
      });
    });
  } catch (error) {
    console.error('[restore] could not write the BACKUP_RESTORE event', error);
  }
  try {
    // Every socket reconnects and refetches; sessions that no longer exist in the restored data fail their check.
    const users = await ctx.prisma.user.findMany({ select: { id: true } });
    for (const user of users) ctx.realtime.disconnectUser(user.id);
  } catch (error) {
    console.error('[restore] could not drop the open sockets', error);
  }
  return { actorMissing, signInAgain };
}
