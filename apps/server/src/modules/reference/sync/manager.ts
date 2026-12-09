import { join } from 'node:path';
import {
  REFERENCE_ATTRIBUTIONS,
  REFERENCE_SOURCE_ENABLED_KEYS,
  STORED_REFERENCE_SOURCES,
} from '@stockcounter/shared';
import type {
  ReferenceSourceDto,
  ReferenceSyncProgress,
  ReferenceSyncResponse,
  ReferenceSyncSkipReason,
  StoredReferenceSource,
} from '@stockcounter/shared';
import type { AppConfig } from '../../../config/env.js';
import { getSettings } from '../../../db/app-settings.js';
import { withTransaction } from '../../../db/transaction.js';
import type { PrismaClient } from '../../../db/types.js';
import { Errors } from '../../../errors.js';
import { pruneDownloads } from '../import/download-cache.js';
import { isNetworkFailure } from '../net/http.js';
import type { FetchLike } from '../net/http.js';
import { countRows, deleteStaleRows } from '../store.js';
import { ImportError } from './types.js';
import type { ImportContext, ProgressUpdate, SourceImporter, SyncSlot } from './types.js';

/**
 * Runs the importers: one at a time (they share one SQLite connection and one network), in a queue.
 *
 * Status per source lives in `ReferenceSource`: RUNNING while it works, then OK (with the item count, the
 * finish time and the importer's metadata) or ERROR (with a readable message); a source that has never run
 * has no row yet. Live progress (queued / phase / counts) is in memory only. A source that is already
 * queued or running cannot be started again. Rows a COMPLETE run did not touch are deleted afterwards (stale,
 * after the importer's grace period); a partial run (one chain failed, a sample) keeps them.
 */

export interface SyncManagerDeps {
  /** The app database: settings. */
  prisma: PrismaClient;
  /** The database holding the reference tables (rows and per-source status). Default: `prisma`. */
  data?: PrismaClient;
  config: Pick<AppConfig, 'dataDir'>;
  importers: readonly SourceImporter[];
  fetchImpl: FetchLike;
  now: () => Date;
  /** Pause between two requests to the same site. Default 1500 ms (polite). */
  pauseMs?: number;
  tmpDir?: string;
  log?: (message: string) => void;
}

const ERROR_TEXT_MAX = 500;

export function describeSyncError(error: unknown): string {
  if (error instanceof ImportError) return error.message.slice(0, ERROR_TEXT_MAX);
  if (error instanceof Error && /cancel/i.test(error.message)) return 'Cancelled';
  if (isNetworkFailure(error)) return 'No connection to the source (offline or unreachable). It will be tried again later.';
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, ERROR_TEXT_MAX);
}

export class SyncManager {
  private readonly byId: Map<StoredReferenceSource, SourceImporter>;
  private readonly queue: StoredReferenceSource[] = [];
  private readonly progress = new Map<StoredReferenceSource, ReferenceSyncProgress>();
  private running: StoredReferenceSource | null = null;
  private loop: Promise<void> | null = null;
  private abort = new AbortController();
  private readonly tmpDir: string;
  private readonly data: PrismaClient;

  constructor(private readonly deps: SyncManagerDeps) {
    this.byId = new Map(deps.importers.map((importer) => [importer.id, importer]));
    this.tmpDir = deps.tmpDir ?? join(deps.config.dataDir, 'tmp', 'reference');
    this.data = deps.data ?? deps.prisma;
  }

  get busy(): boolean {
    return this.running !== null || this.queue.length > 0;
  }

  isConfigured(source: StoredReferenceSource): boolean {
    return this.byId.get(source)?.isConfigured() ?? false;
  }

  /** Resolves when the queue is empty and nothing is running. */
  async idle(): Promise<void> {
    while (this.loop !== null) await this.loop;
  }

  /**
   * Server start: a sync that was RUNNING when the process died is marked ERROR. Half-written downloads are removed;
   * complete recent ones stay, so the next run does not fetch them again.
   */
  async recoverInterrupted(): Promise<void> {
    await withTransaction(this.data, (tx) =>
      tx.referenceSource.updateMany({
        where: { lastSyncStatus: 'RUNNING' },
        data: { lastSyncStatus: 'ERROR', lastError: 'Interrupted: the server stopped during the sync' },
      }),
    );
    await pruneDownloads(this.tmpDir).catch(() => undefined);
  }

  /** Cancel what is running, drop the queue and wait for the loop to finish. */
  async stop(): Promise<void> {
    this.queue.length = 0;
    this.abort.abort(new Error('Sync cancelled: the server is shutting down'));
    await this.idle();
    this.abort = new AbortController();
  }

  /** The per-source view for the admin page: stored status + switches + live progress. */
  async listSources(): Promise<ReferenceSourceDto[]> {
    const [rows, settings] = await Promise.all([this.data.referenceSource.findMany(), getSettings(this.deps.prisma)]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return STORED_REFERENCE_SOURCES.map((id) => {
      const row = byId.get(id);
      let meta: unknown = null;
      if (row?.metaJson) {
        try {
          meta = JSON.parse(row.metaJson) as unknown;
        } catch {
          meta = null;
        }
      }
      const progress = this.progress.get(id);
      return {
        id,
        enabled: settings[REFERENCE_SOURCE_ENABLED_KEYS[id]],
        configured: this.isConfigured(id),
        lastSyncAt: row?.lastSyncAt?.toISOString() ?? null,
        lastSyncStatus: row?.lastSyncStatus ?? null,
        lastError: row?.lastError ?? null,
        itemCount: row?.itemCount ?? 0,
        meta,
        progress: progress ?? null,
        attribution: REFERENCE_ATTRIBUTIONS[id],
      };
    });
  }

  /**
   * Queue syncs. With `source`: that one (an error when it is disabled, not configured or already syncing).
   * Without: every enabled, configured source that is not already queued or running.
   */
  async request(source?: StoredReferenceSource): Promise<ReferenceSyncResponse> {
    const settings = await getSettings(this.deps.prisma);
    const started: StoredReferenceSource[] = [];
    const skipped: ReferenceSyncResponse['skipped'] = [];

    const skip = (id: StoredReferenceSource, reason: ReferenceSyncSkipReason): void => {
      if (source !== undefined) {
        const message = {
          DISABLED: 'This source is switched off: enable it first',
          NOT_CONFIGURED: 'This source is not configured',
          ALREADY_RUNNING: 'This source is already syncing',
        }[reason];
        throw reason === 'ALREADY_RUNNING'
          ? Errors.conflict(message, { reason })
          : Errors.unprocessable(message, { reason });
      }
      skipped.push({ source: id, reason });
    };

    const targets = source !== undefined ? [source] : [...STORED_REFERENCE_SOURCES];
    for (const id of targets) {
      if (!settings[REFERENCE_SOURCE_ENABLED_KEYS[id]]) {
        skip(id, 'DISABLED');
        continue;
      }
      if (!this.isConfigured(id)) {
        skip(id, 'NOT_CONFIGURED');
        continue;
      }
      if (this.running === id || this.queue.includes(id)) {
        skip(id, 'ALREADY_RUNNING');
        continue;
      }
      this.enqueue(id);
      started.push(id);
    }
    this.kick();
    return { started, skipped };
  }

  /**
   * The scheduled job: queue every enabled, configured source whose last good sync is older than its interval.
   * With `slot`, only the sources of that time of day. With `catchUp` (the run after a server start), a source whose
   * last run failed and the `bulk` downloads are left for their next scheduled slot.
   */
  async requestDue(slot?: SyncSlot, catchUp = false): Promise<StoredReferenceSource[]> {
    const [rows, settings] = await Promise.all([this.data.referenceSource.findMany(), getSettings(this.deps.prisma)]);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const nowMs = this.deps.now().getTime();
    const started: StoredReferenceSource[] = [];
    for (const importer of this.deps.importers) {
      const id = importer.id;
      if (slot !== undefined && (importer.slot ?? 'night') !== slot) continue;
      if (!settings[REFERENCE_SOURCE_ENABLED_KEYS[id]] || !importer.isConfigured()) continue;
      if (this.running === id || this.queue.includes(id)) continue;
      const row = byId.get(id);
      if (catchUp && (row?.lastSyncStatus === 'ERROR' || importer.bulk === true)) continue;
      const last = row?.lastSyncStatus === 'OK' ? row.lastSyncAt?.getTime() : undefined;
      const dueAt = last === undefined ? 0 : last + importer.minIntervalHours * 3_600_000 - 30 * 60_000; // 30 min of slack
      if (nowMs < dueAt) continue;
      this.enqueue(id);
      started.push(id);
    }
    this.kick();
    return started;
  }

  private enqueue(id: StoredReferenceSource): void {
    this.queue.push(id);
    this.progress.set(id, {
      phase: 'QUEUED',
      processed: 0,
      imported: 0,
      total: null,
      message: null,
      startedAt: this.deps.now().toISOString(),
    });
  }

  private kick(): void {
    if (this.loop !== null || this.queue.length === 0) return;
    this.loop = this.drain().finally(() => {
      this.loop = null;
      this.kick(); // something may have been queued while the last run was finishing
    });
  }

  private async drain(): Promise<void> {
    for (;;) {
      const id = this.queue.shift();
      if (id === undefined) return;
      this.running = id;
      try {
        await this.runOne(id);
      } catch (error) {
        // runOne records its own failures; this is only a bug guard so the queue keeps moving
        this.deps.log?.(`reference sync loop error: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.running = null;
        this.progress.delete(id);
      }
    }
  }

  private async persistStatus(id: StoredReferenceSource, data: Record<string, unknown>): Promise<void> {
    const settings = await getSettings(this.deps.prisma);
    const enabled = settings[REFERENCE_SOURCE_ENABLED_KEYS[id]];
    await withTransaction(this.data, (tx) =>
      tx.referenceSource.upsert({
        where: { id },
        create: { id, enabled, ...data },
        update: { enabled, ...data },
      }),
    );
  }

  private async runOne(id: StoredReferenceSource): Promise<void> {
    const importer = this.byId.get(id);
    if (importer === undefined) return;
    const { data } = this;
    const stamp = this.deps.now();
    const startedAt = stamp.toISOString();
    const state: ReferenceSyncProgress = {
      phase: 'LISTING',
      processed: 0,
      imported: 0,
      total: null,
      message: null,
      startedAt,
    };
    this.progress.set(id, state);
    await this.persistStatus(id, { lastSyncStatus: 'RUNNING', lastError: null });

    const ctx: ImportContext = {
      prisma: data,
      appPrisma: this.deps.prisma,
      fetchImpl: this.deps.fetchImpl,
      signal: this.abort.signal,
      stamp,
      now: this.deps.now,
      tmpDir: this.tmpDir,
      pauseMs: this.deps.pauseMs ?? 1500,
      progress: (update: ProgressUpdate) => {
        Object.assign(state, update);
      },
      log: (message) => this.deps.log?.(message),
    };

    try {
      const result = await importer.run(ctx);
      state.phase = 'FINALIZING';
      let deleted = 0;
      if (result.complete) {
        const cutoff = new Date(stamp.getTime() - (result.keepUnseenDays ?? 0) * 86_400_000);
        deleted = await deleteStaleRows(data, id, cutoff);
      }
      const itemCount = await countRows(data, id);
      await this.persistStatus(id, {
        lastSyncStatus: 'OK',
        lastSyncAt: this.deps.now(),
        lastError: null,
        itemCount,
        metaJson: JSON.stringify({ ...result.meta, complete: result.complete, removedStale: deleted, startedAt }),
      });
    } catch (error) {
      const message = describeSyncError(error);
      this.deps.log?.(`reference sync ${id} failed: ${message}`);
      let itemCount = 0;
      try {
        itemCount = await countRows(data, id);
      } catch {
        // keep 0: the status write below is what matters
      }
      await this.persistStatus(id, { lastSyncStatus: 'ERROR', lastError: message, itemCount }).catch(() => undefined);
    }
  }
}
