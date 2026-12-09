import { REFERENCE_ATTRIBUTIONS, UPCITEMDB_MAX_DAILY_BUDGET } from '@stockcounter/shared';
import type { ReferenceHit } from '@stockcounter/shared';
import type { PrismaClient } from '../../../db/types.js';
import { httpGet, isNetworkFailure, readJsonLimited } from '../net/http.js';
import type { FetchLike } from '../net/http.js';
import { Breaker, TtlCache, WindowLimiter } from '../net/limits.js';
import type { Clock } from '../net/limits.js';
import { UsageCounter } from './usage-counter.js';

/**
 * UPCitemdb (upcitemdb.com) LIVE lookup: electronics, accessories and general imported goods that the food
 * catalogues do not know. The FREE TRIAL endpoint only (no key, no account, no payment), terms read 2026-12-07:
 *  - 100 requests a day and 6 a minute per IP: the app keeps its own daily budget (AppSetting
 *    `reference.upcitemdb.dailyBudget`, default 90) and a 5-a-minute window, and backs off on 429;
 *  - the licence is for the user's own operations: a name suggestion on one's own count is that. Nothing is
 *    redistributed, and no offer, price or sales data is read: only the title and the brand;
 *  - results are NEVER stored: an in-memory cache only (a day for a hit, an hour for a miss).
 * `docs/HANDOFF-DATA.md` records the decision; the owner can switch it off on the Reference data page.
 */

export const UPCITEMDB_TRIAL_URL = 'https://api.upcitemdb.com/prod/trial/lookup';
export const UPCITEMDB_USAGE_KEY = 'reference.upcitemdb.usage';
const TIMEOUT_MS = 3000;
const MAX_BODY_BYTES = 512 * 1024;
const PER_MINUTE = 5;
const HIT_TTL_MS = 24 * 3_600_000;
const MISS_TTL_MS = 3_600_000;
const OUTAGE_COOL_DOWN_MS = 60_000;
const NAME_MAX = 200;

export interface UpcItemDbClient {
  /** `null` = over budget, rate-limited, offline, unknown barcode: never throws. */
  lookup(gtin: string): Promise<ReferenceHit | null>;
  /** Calls made today (Israel time), for the admin page. */
  usedToday(): Promise<number>;
  clearCache(): void;
  flush(): Promise<void>;
}

export interface UpcItemDbDeps {
  prisma: PrismaClient;
  fetchImpl: FetchLike;
  clock: Clock;
  getDailyBudget: () => Promise<number>;
  baseUrl?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean === '' ? undefined : clean.slice(0, NAME_MAX);
}

/** The barcode in the length it is printed with: EAN-8 and UPC-A are not zero-padded for this API. */
export function toPrintedBarcode(gtin: string): string {
  if (gtin.length !== 13) return gtin;
  if (gtin.startsWith('00000')) return gtin.slice(5);
  return gtin.startsWith('0') ? gtin.slice(1) : gtin;
}

/** `{ code: "OK", items: [{ title, brand, ... }] }` → a hit with the title and the brand, nothing else. */
export function mapUpcItemDbResponse(gtin: string, body: unknown): ReferenceHit | null {
  if (!isRecord(body) || !Array.isArray(body.items)) return null;
  const item = (body.items as unknown[]).find(isRecord);
  const name = text(item?.title);
  if (item === undefined || name === undefined) return null;
  const hit: ReferenceHit = {
    gtin,
    source: 'UPCITEMDB',
    name,
    attribution: REFERENCE_ATTRIBUTIONS.UPCITEMDB,
    live: true,
  };
  const brand = text(item.brand);
  if (brand !== undefined) hit.brand = brand;
  return hit;
}

export function createUpcItemDbClient(deps: UpcItemDbDeps): UpcItemDbClient {
  const { fetchImpl, clock } = deps;
  const baseUrl = deps.baseUrl ?? UPCITEMDB_TRIAL_URL;
  const usage = new UsageCounter(deps.prisma, clock, UPCITEMDB_USAGE_KEY);
  const perMinute = new WindowLimiter(PER_MINUTE, 60_000, clock);
  const breaker = new Breaker(OUTAGE_COOL_DOWN_MS, clock);
  const cache = new TtlCache<ReferenceHit | null>(500, clock);

  /** After a 429: wait until the time the service names (`X-RateLimit-Reset`, epoch seconds), within 1 min..6 h. */
  function coolDownFrom(response: Response): number {
    const reset = Number(response.headers.get('x-ratelimit-reset'));
    const wait = Number.isFinite(reset) && reset > 0 ? reset * 1000 - clock.now() : OUTAGE_COOL_DOWN_MS;
    return Math.min(Math.max(wait, OUTAGE_COOL_DOWN_MS), 6 * 3_600_000);
  }

  return {
    clearCache: () => cache.clear(),
    flush: () => usage.flush(),

    async usedToday() {
      await usage.ensureLoaded();
      return usage.used();
    },

    async lookup(gtin) {
      const cached = cache.get(gtin);
      if (cached !== undefined) return cached === null ? null : { ...cached };
      if (breaker.isOpen()) return null;
      await usage.ensureLoaded();
      const budget = Math.min(await deps.getDailyBudget(), UPCITEMDB_MAX_DAILY_BUDGET);
      if (usage.used() >= budget) return null; // the daily budget is enforced BEFORE any call
      if (!perMinute.tryAcquire()) return null;
      if (!usage.tryReserve(budget)) return null;

      try {
        const response = await httpGet(fetchImpl, `${baseUrl}?upc=${encodeURIComponent(toPrintedBarcode(gtin))}`, {
          timeoutMs: TIMEOUT_MS,
          headers: { Accept: 'application/json' },
        });
        const status = response.status;
        if (status === 200) {
          const hit = mapUpcItemDbResponse(gtin, await readJsonLimited(response, MAX_BODY_BYTES));
          cache.set(gtin, hit, clock.now() + (hit === null ? MISS_TTL_MS : HIT_TTL_MS));
          return hit === null ? null : { ...hit };
        }
        await response.body?.cancel().catch(() => undefined);
        if (status === 404 || status === 400) {
          cache.set(gtin, null, clock.now() + MISS_TTL_MS);
          return null;
        }
        breaker.trip(`HTTP ${status}`, status === 429 ? coolDownFrom(response) : OUTAGE_COOL_DOWN_MS);
        return null;
      } catch (error) {
        if (isNetworkFailure(error)) breaker.trip('network');
        else breaker.trip('unexpected response', 30_000);
        return null;
      }
    },
  };
}
