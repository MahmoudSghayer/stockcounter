import type { ReferenceSyncProgress, StoredReferenceSource } from '@stockcounter/shared';
import type { PrismaClient } from '../../../db/types.js';
import type { FetchLike } from '../net/http.js';

/** What an importer may report while it runs (the manager adds the source and the start time). */
export type ProgressUpdate = Partial<Pick<ReferenceSyncProgress, 'phase' | 'processed' | 'imported' | 'total' | 'message'>>;

export interface ImportContext {
  /** The database holding the reference tables: where rows are written. */
  prisma: PrismaClient;
  /** The app database (settings, products). The same client as `prisma` unless the reference data has its own file. */
  appPrisma: PrismaClient;
  fetchImpl: FetchLike;
  /** Aborted when the server shuts down. */
  signal: AbortSignal;
  /** The run's start time: written to `importedAt` of every row this run touches (stale rows have another stamp). */
  stamp: Date;
  now: () => Date;
  /** A folder for temporary downloads. Everything put there must be deleted by the importer. */
  tmpDir: string;
  /** Pause between two requests to the same site, in milliseconds (0 in tests). */
  pauseMs: number;
  progress(update: ProgressUpdate): void;
  log(message: string): void;
}

export interface ImportResult {
  /** Stored in `ReferenceSource.metaJson` (file names, dump date, counts, ...). No secrets. */
  meta: Record<string, unknown>;
  /**
   * true = the run saw every record it was meant to see, so rows it did not touch are stale and are removed.
   * false = a partial run (a chain failed, a sample was requested): old rows are kept.
   */
  complete: boolean;
  /** After a complete run, keep rows it did not touch for this many days (default 0: remove them now). */
  keepUnseenDays?: number;
}

export type SyncSlot = 'night' | 'morning';

export interface SourceImporter {
  readonly id: StoredReferenceSource;
  /** false = an adapter slot that cannot run (GS1 Israel until the owner has access). */
  isConfigured(): boolean;
  /** Minimum hours between two AUTOMATIC (nightly) runs; manual runs ignore it. */
  readonly minIntervalHours: number;
  /**
   * When the automatic job runs it: `night` (03:30, the default) or `morning` (08:30), for sources whose files of
   * the day are only published in the morning.
   */
  readonly slot?: SyncSlot;
  /**
   * A download of hundreds of megabytes (the world food dump): the automatic job runs it only in its own slot, never
   * from the catch-up after a start, so a restart on a phone hotspot or a slow line cannot begin it.
   */
  readonly bulk?: boolean;
  run(ctx: ImportContext): Promise<ImportResult>;
}

/** Thrown by an importer for a failure the owner can read as is (shown in the admin page). */
export class ImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportError';
  }
}

/** Thrown by a source that has no credentials / access yet. */
export class NotConfiguredError extends ImportError {
  constructor(message = 'This source is not configured') {
    super(message);
    this.name = 'NotConfiguredError';
  }
}
