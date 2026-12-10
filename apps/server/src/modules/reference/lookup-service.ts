import { REFERENCE_SOURCE_ENABLED_KEYS, STORED_REFERENCE_SOURCES } from '@stockcounter/shared';
import type { ReferenceHit, SettingsMap, StoredReferenceSource } from '@stockcounter/shared';
import type { AppConfig } from '../../config/env.js';
import { getSettings } from '../../db/app-settings.js';
import type { PrismaClient } from '../../db/types.js';
import { dedupeByGtin, dedupeLookupHits, rankByWords, rankHits, rowToHit } from './hits.js';
import { createBarcodeOfIsraelLive } from './live/barcode-of-israel.js';
import type { BarcodeOfIsraelLive } from './live/barcode-of-israel.js';
import { createUpcItemDbClient } from './live/upcitemdb.js';
import type { UpcItemDbClient } from './live/upcitemdb.js';
import { createWizstoreClient } from './live/wizstore.js';
import type { WizstoreClientInternal } from './live/wizstore.js';
import type { ReferenceLookup } from './lookup.js';
import { defaultFetch, sleep } from './net/http.js';
import type { FetchLike } from './net/http.js';
import type { Clock } from './net/limits.js';
import { findRowsByGtin, searchPhoneticRows, searchRows, searchRowsSubstring, searchWorldRows } from './store.js';
import { normalizeTokens } from './text.js';

/**
 * The real `ReferenceLookup`:
 *  - `lookupBarcode(gtin)`: the local tables first (rows of the ENABLED sources, merged and deduplicated,
 *    best first, `live: false`); only when they have nothing for that GTIN and the network answers:
 *    BarcodeOfIsrael's live API, then WizStore's (only with a key), then UPCitemdb's free trial (electronics and
 *    general imports). The first live hit wins: it spares the daily budgets. "Not found", offline,
 *    rate-limited or switched off all give `[]`.
 *  - `searchByName(text, limit)`: FTS5 over the normalized Hebrew/English names. Every word in the everyday
 *    sources (ranked), then every word in the world catalogues, then any word, then a substring scan as a last
 *    resort; one hit per GTIN. No live calls.
 * Hits are suggestions; a retail price is a hint and is never an inventory price.
 */

export interface ReferenceLookupDeps {
  /** The app database: the owner's settings and the live sources' usage counters. */
  prisma: PrismaClient;
  /** The database holding the reference tables. Default: the app database itself (tests, small installs). */
  data?: PrismaClient;
  config: Pick<AppConfig, 'wizstoreApiKey'>;
  fetchImpl?: FetchLike;
  clock?: Clock;
  /**
   * Where the WizStore key comes from. Default: `WIZSTORE_API_KEY` (config). Session D's settings
   * secret can be plugged in here at integration time (return it, else fall back to the env value).
   */
  getWizstoreKey?: () => Promise<string | null> | string | null;
  /** Tests inject fakes; production builds the real clients. */
  boiLive?: BarcodeOfIsraelLive;
  wizstore?: WizstoreClientInternal;
  upcitemdb?: UpcItemDbClient;
}

export interface ReferenceLookupService extends ReferenceLookup {
  readonly wizstore: WizstoreClientInternal;
  readonly boiLive: BarcodeOfIsraelLive;
  readonly upcitemdb: UpcItemDbClient;
  /** Whether a WizStore key is available right now (the key itself never leaves this object). */
  wizstoreKeyConfigured(): Promise<boolean>;
}

export const SYSTEM_CLOCK: Clock = { now: () => Date.now(), sleep: (ms) => sleep(ms) };

/** How many unranked world-catalogue matches are read before ranking them in memory. */
const WORLD_CANDIDATES = 200;

export function enabledStoredSources(settings: SettingsMap): StoredReferenceSource[] {
  return STORED_REFERENCE_SOURCES.filter((source) => settings[REFERENCE_SOURCE_ENABLED_KEYS[source]]);
}

function toHits(rows: Parameters<typeof rowToHit>[0][]): ReferenceHit[] {
  return rows.map(rowToHit).filter((hit): hit is ReferenceHit => hit !== null);
}

export function createReferenceLookup(deps: ReferenceLookupDeps): ReferenceLookupService {
  const { prisma } = deps;
  const data = deps.data ?? deps.prisma;
  const fetchImpl = deps.fetchImpl ?? defaultFetch;
  const clock = deps.clock ?? SYSTEM_CLOCK;
  const getKey = deps.getWizstoreKey ?? (() => deps.config.wizstoreApiKey);
  const boiLive = deps.boiLive ?? createBarcodeOfIsraelLive({ fetchImpl, clock });
  const wizstore =
    deps.wizstore ??
    createWizstoreClient({
      prisma,
      fetchImpl,
      clock,
      getKey,
      getDailyBudget: async () => (await getSettings(prisma))['reference.wizstore.dailyBudget'],
    });
  const upcitemdb =
    deps.upcitemdb ??
    createUpcItemDbClient({
      prisma,
      fetchImpl,
      clock,
      getDailyBudget: async () => (await getSettings(prisma))['reference.upcitemdb.dailyBudget'],
    });

  return {
    wizstore,
    boiLive,
    upcitemdb,

    async wizstoreKeyConfigured() {
      const key = await getKey();
      return key !== null && key !== '';
    },

    async lookupBarcode(gtin) {
      const settings = await getSettings(prisma);
      const local = dedupeLookupHits(toHits(await findRowsByGtin(data, gtin, enabledStoredSources(settings))));
      if (local.length > 0) return local;

      // The local tables have nothing: ask the live sources, in order, until one knows the barcode.
      if (settings['reference.barcodeOfIsraelLive.enabled']) {
        const hit = await boiLive.lookup(gtin);
        if (hit !== null) return [hit];
      }
      if (settings['reference.wizstore.enabled']) {
        const hit = await wizstore.lookup(gtin);
        if (hit !== null) return [hit];
      }
      if (settings['reference.upcitemdb.enabled']) {
        const hit = await upcitemdb.lookup(gtin);
        if (hit !== null) return [hit];
      }
      return [];
    },

    async searchByName(text, limit) {
      const want = Math.max(1, Math.min(Math.floor(limit), 50));
      const tokens = normalizeTokens(text);
      if (tokens.length === 0) return [];
      const sources = enabledStoredSources(await getSettings(prisma));
      if (sources.length === 0) return [];
      const fetchLimit = want * 5;

      let hits = dedupeByGtin(toHits(await searchRows(data, text, sources, fetchLimit, 'all')));
      if (hits.length < want) {
        const world = rankByWords(toHits(await searchWorldRows(data, text, sources, WORLD_CANDIDATES)), tokens);
        hits = dedupeByGtin([...hits, ...world]);
      }
      if (hits.length < want && tokens.length > 1) {
        const loose = toHits(await searchRows(data, text, sources, fetchLimit, 'any'));
        hits = dedupeByGtin([...hits, ...loose]);
      }
      if (hits.length === 0) {
        hits = dedupeByGtin(toHits(await searchRowsSubstring(data, text, sources, fetchLimit)));
      }
      return hits.slice(0, want);
    },

    async searchByPhonetic(text, limit) {
      const want = Math.max(1, Math.min(Math.floor(limit), 50));
      const sources = enabledStoredSources(await getSettings(prisma));
      if (sources.length === 0) return [];
      const rows = await searchPhoneticRows(data, text, sources, want * 4);
      return dedupeByGtin(rankHits(toHits(rows))).slice(0, want);
    },
  };
}
