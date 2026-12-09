import { REFERENCE_ATTRIBUTIONS } from '@stockcounter/shared';
import type { ReferenceHit } from '@stockcounter/shared';
import { isNetworkFailure, httpGet, readJsonLimited } from '../net/http.js';
import type { FetchLike } from '../net/http.js';
import { Breaker, SpacedLimiter, TtlCache } from '../net/limits.js';
import type { Clock } from '../net/limits.js';

/**
 * Live per-barcode lookup against the BarcodeOfIsrael community API (free, no key):
 *   GET https://barcodeofisrael.co.il/api/v1/barcode/{gtin}
 *   200 record | 400 invalid barcode | 404 unknown | 403 commercial-only record | 503 unavailable
 * Self-imposed limits: 1 request per second (callers that would have to wait longer than
 * `MAX_WAIT_MS` skip the live source), 5 s timeout, a short in-memory cache, and a 60 s pause after
 * a network failure or a 5xx so an offline laptop does not wait for a timeout on every scan.
 * The record has a name, brand and category only: no size and no price.
 */

export const BOI_API_BASE = 'https://barcodeofisrael.co.il/api/v1/barcode';
const TIMEOUT_MS = 5000;
const MIN_INTERVAL_MS = 1000;
const MAX_WAIT_MS = 3000;
const POSITIVE_TTL_MS = 60 * 60_000;
const NEGATIVE_TTL_MS = 10 * 60_000;
const COMMERCIAL_TTL_MS = 60 * 60_000;
const OUTAGE_COOL_DOWN_MS = 60_000;
const MAX_BODY_BYTES = 128 * 1024;

export interface BarcodeOfIsraelLive {
  /** `null` = not found, not allowed, offline or rate-limited: never throws. */
  lookup(gtin: string): Promise<ReferenceHit | null>;
  clearCache(): void;
}

export interface BarcodeOfIsraelLiveDeps {
  fetchImpl: FetchLike;
  clock: Clock;
  baseUrl?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** Map one API record to a hit. Only the documented fields are read; nothing else can leak through. */
export function mapBarcodeOfIsraelRecord(gtin: string, body: unknown): ReferenceHit | null {
  if (!isRecord(body)) return null;
  const name = text(body.name);
  if (name === undefined) return null;
  const hit: ReferenceHit = {
    gtin,
    source: 'BARCODE_OF_ISRAEL',
    name,
    attribution: REFERENCE_ATTRIBUTIONS.BARCODE_OF_ISRAEL,
    live: true,
  };
  const brand = text(body.brand);
  if (brand !== undefined) hit.brand = brand;
  return hit;
}

export function createBarcodeOfIsraelLive(deps: BarcodeOfIsraelLiveDeps): BarcodeOfIsraelLive {
  const { fetchImpl, clock } = deps;
  const baseUrl = deps.baseUrl ?? BOI_API_BASE;
  const limiter = new SpacedLimiter(MIN_INTERVAL_MS, clock);
  const breaker = new Breaker(OUTAGE_COOL_DOWN_MS, clock);
  const cache = new TtlCache<ReferenceHit | null>(500, clock);

  return {
    clearCache: () => cache.clear(),

    async lookup(gtin) {
      const cached = cache.get(gtin);
      if (cached !== undefined) return cached === null ? null : { ...cached };
      if (breaker.isOpen()) return null;
      if (!(await limiter.acquire(MAX_WAIT_MS))) return null;
      try {
        const response = await httpGet(fetchImpl, `${baseUrl}/${encodeURIComponent(gtin)}`, {
          timeoutMs: TIMEOUT_MS,
          headers: { Accept: 'application/json' },
        });
        const status = response.status;
        if (status === 200) {
          const hit = mapBarcodeOfIsraelRecord(gtin, await readJsonLimited(response, MAX_BODY_BYTES));
          cache.set(gtin, hit, clock.now() + (hit ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS));
          return hit;
        }
        await response.body?.cancel().catch(() => undefined);
        if (status === 404 || status === 400) {
          cache.set(gtin, null, clock.now() + NEGATIVE_TTL_MS);
          return null;
        }
        if (status === 403) {
          // Commercial-only record: this free client may not read it. Remember it so we do not ask again.
          cache.set(gtin, null, clock.now() + COMMERCIAL_TTL_MS);
          return null;
        }
        // 429, 503 and any other answer: the service is struggling, leave it alone for a while.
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
