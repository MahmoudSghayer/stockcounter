import { HttpStatusError, httpGet, readTextLimited, withRetry } from '../../net/http.js';
import type { FetchLike } from '../../net/http.js';
import type { RobotsGuard } from '../robots.js';

/**
 * A chain's public price-transparency portal. Each adapter knows how to find the PriceFull files worth reading
 * (one per branch, branches of different formats first); the importer downloads and parses them, and stops adding
 * branches once they stop bringing new barcodes. Portals are small public sites: requests are rate-limited
 * (`pauseMs` between them), robots.txt is honoured, and no login, cookie or credential is ever used.
 */

export interface PortalFileRef {
  /** File name (`PriceFull7290027600007-002-413-20261207-034000.gz`). */
  name: string;
  /** Absolute download URL. */
  url: string;
  /** Human label for progress messages (store name / branch). */
  label: string;
  updatedAt?: Date | undefined;
  sizeBytes?: number | undefined;
  /** Some portals hand out the real link only on request: ask just before downloading (replaces `url`). */
  resolveUrl?: (() => Promise<string>) | undefined;
}

/** A candidate file of one branch, before choosing which branches to read. */
export interface BranchFile extends PortalFileRef {
  storeId: string;
  /** Shop format or sub-chain: branches of different groups are read first. */
  group?: string | undefined;
}

export interface PortalContext {
  fetchImpl: FetchLike;
  signal: AbortSignal;
  robots: RobotsGuard;
  /** Wait between two requests to the portal. */
  pause(): Promise<void>;
  /** Base wait before a failed page request is tried again (3 tries in all). Default 3000 ms; 0 in tests. */
  retryDelayMs?: number;
  /** The current time (portals that list one day at a time). */
  now?: () => Date;
}

export interface PricePortal {
  /** Stable id (`shufersal`). */
  readonly id: string;
  /** Chain name shown as the price hint's chain (Hebrew). */
  readonly chainName: string;
  /** At most `limit` PriceFull files, one per branch, most useful first. May throw: the importer isolates it. */
  listFiles(ctx: PortalContext, limit?: number): Promise<PortalFileRef[]>;
}

export const DEFAULT_BRANCH_LIMIT = 6;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

/** GET a portal page as text: robots.txt check, a pause, a timeout and a size cap. */
export async function fetchPortalPage(ctx: PortalContext, url: string): Promise<string> {
  await ctx.robots.assertAllowed(url);
  return withRetry(
    async () => {
      await ctx.pause();
      const response = await httpGet(ctx.fetchImpl, url, { timeoutMs: 45_000, signal: ctx.signal, headers: { Accept: 'text/html,*/*' } });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new HttpStatusError(response.status, url);
      }
      return readTextLimited(response, MAX_PAGE_BYTES);
    },
    { attempts: 3, delayMs: ctx.retryDelayMs ?? 3000, signal: ctx.signal },
  );
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', quot: '"', lt: '<', gt: '>', apos: "'", nbsp: ' ' };

export function decodeHtmlAttribute(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity[0] !== '#') return NAMED_ENTITIES[entity.toLowerCase()] ?? whole;
    const code = entity[1] === 'x' || entity[1] === 'X' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

/** The cells of each table row, tags removed, with the row's first link. */
export function parseTableRows(html: string): Array<{ cells: string[]; href: string | undefined }> {
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((row) => {
    const body = row[1] ?? '';
    const href = /<a\s[^>]*href="([^"]+)"/i.exec(body)?.[1];
    return {
      cells: [...body.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
        decodeHtmlAttribute((m[1] ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(),
      ),
      href: href === undefined ? undefined : decodeHtmlAttribute(href),
    };
  });
}

export function parseSizeText(text: string): number | undefined {
  const match = /^([\d.,]+)\s*(B|KB|MB|GB)$/i.exec(text.trim());
  if (match === null) return undefined;
  const value = Number((match[1] ?? '').replace(/,/g, ''));
  const factor = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[(match[2] ?? 'B').toUpperCase() as 'B' | 'KB' | 'MB' | 'GB'];
  return Number.isFinite(value) ? Math.round(value * factor) : undefined;
}

export interface PriceFileName {
  /** A PriceFull (the whole shelf), not a Price (the day's changes). */
  full: boolean;
  subChain: string | undefined;
  storeId: string;
  /** From the name, read as UTC: only used to compare two files of the same portal. */
  updatedAt: Date | undefined;
}

/** `PriceFull<chain>-<subchain>-<branch>-<yyyymmdd>-<hhmmss>.gz` (the sub-chain and the dashes vary). */
export function parsePriceFileName(name: string): PriceFileName | null {
  const m = /^(PriceFull|Price)\d{13}-(?:(\d{1,3})-)?(\d{1,4})-(20\d{6})-?(\d{4,6})?/i.exec(name);
  if (m === null) return null;
  const date = m[4] ?? '';
  const time = (m[5] ?? '').padEnd(6, '0');
  const updatedAt = new Date(
    `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}Z`,
  );
  return {
    full: (m[1] ?? '').toLowerCase() === 'pricefull',
    subChain: m[2],
    storeId: m[3] ?? '',
    updatedAt: Number.isNaN(updatedAt.getTime()) ? undefined : updatedAt,
  };
}

/** Evenly spread order (middle, quarters, ...): neighbouring branch numbers tend to be the same kind of shop. */
export function spreadOrder<T>(items: readonly T[]): T[] {
  const out: T[] = [];
  const taken = new Set<number>();
  const take = (index: number): void => {
    if (taken.has(index)) return;
    taken.add(index);
    out.push(items[index] as T);
  };
  for (let step = items.length; step > 1; step = Math.floor(step / 2)) {
    for (let i = Math.floor(step / 2); i < items.length; i += step) take(i);
  }
  items.forEach((_item, index) => take(index));
  return out;
}

/**
 * Which branches to read: the newest file of each branch, then the shop formats in turn; inside a format the
 * largest files first when the portal says sizes (more products), else spread over the branch numbers.
 */
export function pickBranches(files: readonly BranchFile[], limit: number): PortalFileRef[] {
  const newest = new Map<string, BranchFile>();
  for (const file of files) {
    const current = newest.get(file.storeId);
    if (current === undefined || (file.updatedAt?.getTime() ?? 0) > (current.updatedAt?.getTime() ?? 0)) newest.set(file.storeId, file);
  }
  const groups = new Map<string, BranchFile[]>();
  for (const file of newest.values()) {
    const key = file.group ?? '';
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [file]);
    else list.push(file);
  }
  const queues = [...groups.values()].map((list) =>
    list.every((file) => file.sizeBytes !== undefined)
      ? [...list].sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
      : spreadOrder([...list].sort((a, b) => Number(a.storeId) - Number(b.storeId))),
  );
  const out: PortalFileRef[] = [];
  for (let round = 0; out.length < limit && queues.some((queue) => round < queue.length); round += 1) {
    for (const queue of queues) {
      const file = queue[round];
      if (file !== undefined && out.length < limit) {
        const ref: PortalFileRef & Partial<BranchFile> = { ...file };
        delete ref.storeId;
        delete ref.group;
        out.push(ref);
      }
    }
  }
  return out;
}
