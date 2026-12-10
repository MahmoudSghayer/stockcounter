import type { AppConfig } from '../../config/env.js';
import type { AppContext } from '../../context.js';
import type { PrismaClient } from '../../db/types.js';
import { createGs1Importer } from './import/gs1.js';
import { createBoiExportImporter } from './import/boi-export.js';
import { createLocalImporter, learnBarcodes } from './import/local.js';
import { createOffImporter, createOpenFactsImporter } from './import/off.js';
import { createPriceFilesImporter } from './import/price-files-source.js';
import { createReferenceLookup, SYSTEM_CLOCK } from './lookup-service.js';
import type { ReferenceLookupDeps, ReferenceLookupService } from './lookup-service.js';
import type { ReferenceLookup } from './lookup.js';
import { defaultFetch } from './net/http.js';
import type { FetchLike } from './net/http.js';
import type { Clock } from './net/limits.js';
import { backfillPhonetic, rebuildSearchIndex, searchIndexInSync } from './store.js';
import { SyncManager } from './sync/manager.js';
import { createNightlyScheduler } from './sync/scheduler.js';
import type { NightlyScheduler } from './sync/scheduler.js';
import type { SourceImporter } from './sync/types.js';

/**
 * The reference-data module as the server builds it: the real `ReferenceLookup` (what `ctx.reference` is)
 * plus the sync manager and the nightly job behind the admin page. It stays a `ReferenceLookup`, so the
 * scanner (A) and the inventory UI (B) call the frozen interface and never see the rest.
 */
export interface ReferenceModule extends ReferenceLookupService {
  readonly kind: 'reference-module';
  readonly sync: SyncManager;
  readonly scheduler: NightlyScheduler;
  /** The team named these barcodes: remember it (source LOCAL). Runs in the background and never throws. */
  learn(barcodes: readonly string[]): void;
  /** Resolves when everything passed to `learn` has been written. */
  learningIdle(): Promise<void>;
  /**
   * Give the rows written before the name-suggestion migration their cross-script "sounds like" tokens. `start()` runs it in the
   * background; this runs it now and resolves when the backlog is empty (tests, a manual catch-up). Safe to call twice.
   */
  indexPhonetics(options?: { batch?: number; pauseMs?: number }): Promise<number>;
  /** Server start: recover interrupted syncs, check the search index, start the scheduled job. */
  start(): Promise<void>;
  /** Server stop: cancel a running sync, stop the timer, flush the live sources' usage counters. */
  stop(): Promise<void>;
}

export interface ReferenceModuleDeps extends Omit<ReferenceLookupDeps, 'fetchImpl' | 'clock'> {
  prisma: PrismaClient;
  config: Pick<AppConfig, 'wizstoreApiKey' | 'dataDir'>;
  now?: () => Date;
  fetchImpl?: FetchLike;
  clock?: Clock;
  /** Replace the importers (tests). Default: `defaultImporters()`. */
  importers?: SourceImporter[];
  /** Pause between requests to the same site during a sync (default 1500 ms; tests pass 0). */
  pauseMs?: number;
  isOnline?: () => Promise<boolean>;
  /** false = no nightly timer (tests, one-off scripts). */
  nightly?: boolean;
  /** Delay before the run that catches up on missed syncs after start (default 3 minutes; 0 = none). */
  catchUpAfterMs?: number;
  log?: (message: string) => void;
}

/** In `STORED_REFERENCE_SOURCES` order: the huge world food dump runs last, so it never delays the others. */
export function defaultImporters(): SourceImporter[] {
  return [
    createLocalImporter(),
    createPriceFilesImporter(),
    createBoiExportImporter(),
    createOpenFactsImporter('OPEN_PRODUCTS_FACTS'),
    createOpenFactsImporter('OPEN_BEAUTY_FACTS'),
    createOpenFactsImporter('OPEN_PET_FOOD_FACTS'),
    createOffImporter(),
    createGs1Importer(),
  ];
}

export function createReferenceModule(deps: ReferenceModuleDeps): ReferenceModule {
  const fetchImpl = deps.fetchImpl ?? defaultFetch;
  const clock = deps.clock ?? SYSTEM_CLOCK;
  const now = deps.now ?? ((): Date => new Date());
  const lookup = createReferenceLookup({ ...deps, fetchImpl, clock });
  const data = deps.data ?? deps.prisma;
  let learning: Promise<void> = Promise.resolve();
  let stopping = false;
  let phonetics: Promise<number> = Promise.resolve(0);
  // one job at a time: a second call waits for the running one, then finds nothing left to do
  const indexPhonetics = (options: { batch?: number; pauseMs?: number } = {}): Promise<number> => {
    phonetics = phonetics.catch(() => 0).then(() => backfillPhonetic(data, { ...options, shouldStop: () => stopping }));
    return phonetics;
  };
  const sync = new SyncManager({
    prisma: deps.prisma,
    data,
    config: deps.config,
    importers: deps.importers ?? defaultImporters(),
    fetchImpl,
    now,
    ...(deps.pauseMs === undefined ? {} : { pauseMs: deps.pauseMs }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  });
  const scheduler = createNightlyScheduler({
    prisma: deps.prisma,
    manager: sync,
    clock,
    ...(deps.isOnline === undefined ? {} : { isOnline: deps.isOnline }),
    ...(deps.catchUpAfterMs === undefined ? {} : { catchUpAfterMs: deps.catchUpAfterMs }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  });

  return {
    ...lookup,
    kind: 'reference-module',
    sync,
    scheduler,

    learn(barcodes) {
      if (barcodes.length === 0) return;
      const named = [...barcodes];
      learning = learning
        .then(() => learnBarcodes(deps.prisma, data, named, now()))
        .catch((error: unknown) => deps.log?.(`reference learning failed: ${error instanceof Error ? error.message : String(error)}`));
    },

    learningIdle: () => learning,

    indexPhonetics,

    async start() {
      await sync.recoverInterrupted();
      if (!(await searchIndexInSync(data))) {
        deps.log?.('reference search index is out of step with the table: rebuilding it');
        await rebuildSearchIndex(data);
      }
      if (deps.nightly !== false) {
        // Name suggestions across scripts: index the older rows in the background. Never blocks the start.
        void indexPhonetics().then(
          (done) => (done > 0 ? deps.log?.(`reference search: ${done} names indexed for "sounds like" search`) : undefined),
          (error: unknown) => deps.log?.(`reference phonetic indexing failed: ${error instanceof Error ? error.message : String(error)}`),
        );
        scheduler.start();
        // The team's own products need no network and little time: bring them in now (switched off = skipped).
        await sync.request('LOCAL').catch(() => undefined);
      }
    },

    async stop() {
      stopping = true;
      scheduler.stop();
      await sync.stop();
      await learning;
      await phonetics.catch(() => 0);
      await lookup.wizstore.flush();
      await lookup.upcitemdb.flush();
    },
  };
}

export function isReferenceModule(lookup: ReferenceLookup): lookup is ReferenceModule {
  return (lookup as Partial<ReferenceModule>).kind === 'reference-module';
}

const fallbackModules = new WeakMap<AppContext, ReferenceModule>();

/**
 * The module behind `ctx.reference`. In production it IS `ctx.reference`. When something else was plugged
 * in (a test double), the admin endpoints use a module of their own for this context, built lazily.
 */
export function getReferenceModule(ctx: AppContext): ReferenceModule {
  if (isReferenceModule(ctx.reference)) return ctx.reference;
  let module = fallbackModules.get(ctx);
  if (module === undefined) {
    module = createReferenceModule({ prisma: ctx.prisma, config: ctx.config, now: ctx.now, nightly: false });
    fallbackModules.set(ctx, module);
  }
  return module;
}
