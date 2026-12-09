import { REFERENCE_ATTRIBUTIONS } from '@stockcounter/shared';
import type { ReferenceHit } from '@stockcounter/shared';
import type { PrismaClient } from '../../../db/types.js';
import { isNetworkFailure, httpGet, readJsonLimited } from '../net/http.js';
import type { FetchLike } from '../net/http.js';
import { ISRAEL_TZ, nextLocalTime } from '../net/israel-time.js';
import { Breaker, TtlCache, WindowLimiter } from '../net/limits.js';
import type { Clock } from '../net/limits.js';
import { UsageCounter } from './usage-counter.js';

/**
 * WizStore (wizstore.co.il) LIVE price/name lookup. Rules from its API terms (checked 2026-12-07):
 *  - documented endpoint only: `GET /api/v1/products/{gtin}` with the personal key in `x-api-key`.
 *    Never `/p/` or `/search`, never an internal `/api/` path, never any scraping;
 *  - the key stays on the server (env or the settings secret) and is never logged, returned or put in a URL;
 *  - free Developer tier: 1,000 calls/day and 60/min: the app keeps its own daily budget (AppSetting
 *    `reference.wizstore.dailyBudget`, default 800) and a per-minute window below WizStore's limit;
 *  - responses may be cached for at most 24 h, or until the data refreshes (daily, around 14:00-14:45
 *    Israel time), whichever is earlier: the cache here is IN MEMORY ONLY, expires at the earlier of
 *    "24 h after the fetch" and "the next 15:00 Israel time", and is never written anywhere;
 *  - NOTHING from WizStore is ever stored in `BarcodeReference` or any other table. The only thing
 *    persisted is a usage COUNTER (`{ day, count }`) in AppSetting;
 *  - attribution "מקור: WizStore" with a link is shown with every hit (`REFERENCE_ATTRIBUTIONS.WIZSTORE`).
 */

export const WIZSTORE_API_BASE = 'https://wizstore.co.il/api/v1';
/** AppSetting row that holds the daily call counter. Not part of the frozen settings list on purpose. */
export const WIZSTORE_USAGE_KEY = 'reference.wizstore.usage';
const TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 512 * 1024;
const CACHE_MAX_MS = 24 * 3_600_000;
/** WizStore refreshes its data daily, finishing by about 14:45 Israel time. */
const REFRESH_HOUR = 15;
/** Below WizStore's own limit of 60 calls per minute. */
const PER_MINUTE = 50;
const OUTAGE_COOL_DOWN_MS = 60_000;
const AUTH_COOL_DOWN_MS = 10 * 60_000;

export interface WizstoreClient {
  /** `null` = no key, switched off, over budget, offline, unknown barcode: never throws. */
  lookup(gtin: string): Promise<ReferenceHit | null>;
  /** Calls made today (Israel time), for the admin page. */
  usedToday(): Promise<number>;
  clearCache(): void;
}

export interface WizstoreDeps {
  prisma: PrismaClient;
  fetchImpl: FetchLike;
  clock: Clock;
  /** The personal API key, or null when none is configured. Read on every call (the owner can change it). */
  getKey: () => Promise<string | null> | string | null;
  /** The owner's daily budget (0..1000). */
  getDailyBudget: () => Promise<number>;
  baseUrl?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function shekelsToAgorot(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1_000_000) return undefined;
  return Math.round(value * 100);
}

/**
 * Map the documented product payload (`{ as_of, data: { name, manufacturer, median_shelf, per_chain[] } }`)
 * to a hit. Only those fields are read. The price is the median shelf price (a HINT) and the chain is the
 * one with the lowest shelf price, like the price-file rows.
 */
export function mapWizstoreProduct(gtin: string, body: unknown): ReferenceHit | null {
  if (!isRecord(body) || !isRecord(body.data)) return null;
  const data = body.data;
  const name = text(data.name);
  if (name === undefined) return null;
  const hit: ReferenceHit = {
    gtin,
    source: 'WIZSTORE',
    name,
    attribution: REFERENCE_ATTRIBUTIONS.WIZSTORE,
    live: true,
  };
  const manufacturer = text(data.manufacturer);
  if (manufacturer !== undefined) hit.brand = manufacturer;
  const price = shekelsToAgorot(data.median_shelf) ?? shekelsToAgorot(data.min_shelf);
  if (price !== undefined) hit.retailPriceAgorot = price;
  if (Array.isArray(data.per_chain)) {
    let best: { chain: string; price: number } | null = null;
    for (const entry of data.per_chain as unknown[]) {
      if (!isRecord(entry)) continue;
      const chain = text(entry.chain_name);
      const entryPrice = typeof entry.min_shelf === 'number' && Number.isFinite(entry.min_shelf) ? entry.min_shelf : null;
      if (chain === undefined || entryPrice === null) continue;
      if (best === null || entryPrice < best.price) best = { chain, price: entryPrice };
    }
    if (best !== null) hit.chainName = best.chain;
  }
  return hit;
}

export interface WizstoreClientInternal extends WizstoreClient {
  flush(): Promise<void>;
}

export function createWizstoreClient(deps: WizstoreDeps): WizstoreClientInternal {
  const { prisma, fetchImpl, clock } = deps;
  const baseUrl = deps.baseUrl ?? WIZSTORE_API_BASE;
  const usage = new UsageCounter(prisma, clock, WIZSTORE_USAGE_KEY);
  const perMinute = new WindowLimiter(PER_MINUTE, 60_000, clock);
  const breaker = new Breaker(OUTAGE_COOL_DOWN_MS, clock);
  const cache = new TtlCache<ReferenceHit | null>(500, clock);

  return {
    clearCache: () => cache.clear(),
    flush: () => usage.flush(),

    async usedToday() {
      await usage.ensureLoaded();
      return usage.used();
    },

    async lookup(gtin) {
      const key = await deps.getKey();
      if (key === null || key === '') return null;
      const cached = cache.get(gtin);
      if (cached !== undefined) return cached === null ? null : { ...cached };
      if (breaker.isOpen()) return null;
      await usage.ensureLoaded();
      const budget = await deps.getDailyBudget();
      if (usage.used() >= budget) return null; // the daily budget is enforced BEFORE any call
      if (!perMinute.tryAcquire()) return null;
      if (!usage.tryReserve(budget)) return null;

      const fetchedAt = clock.now();
      const expiresAt = Math.min(
        fetchedAt + CACHE_MAX_MS,
        nextLocalTime(new Date(fetchedAt), REFRESH_HOUR, 0, ISRAEL_TZ).getTime(),
      );
      try {
        const response = await httpGet(fetchImpl, `${baseUrl}/products/${encodeURIComponent(gtin)}`, {
          timeoutMs: TIMEOUT_MS,
          headers: { Accept: 'application/json', 'x-api-key': key },
        });
        const status = response.status;
        if (status === 200) {
          const hit = mapWizstoreProduct(gtin, await readJsonLimited(response, MAX_BODY_BYTES));
          cache.set(gtin, hit, expiresAt);
          return hit === null ? null : { ...hit };
        }
        await response.body?.cancel().catch(() => undefined);
        if (status === 404 || status === 400) {
          cache.set(gtin, null, expiresAt);
          return null;
        }
        if (status === 401 || status === 403) {
          breaker.trip(`HTTP ${status}`, AUTH_COOL_DOWN_MS); // a wrong or revoked key: stop asking for a while
          return null;
        }
        if (status === 429) {
          const retryAfter = Number(response.headers.get('retry-after') ?? '60');
          breaker.trip('HTTP 429', Math.min(Math.max(Number.isFinite(retryAfter) ? retryAfter : 60, 30), 3600) * 1000);
          return null;
        }
        breaker.trip(`HTTP ${status}`);
        return null;
      } catch (error) {
        if (isNetworkFailure(error)) breaker.trip('network');
        else breaker.trip('unexpected response', 30_000);
        return null;
      }
    },
  };
}
