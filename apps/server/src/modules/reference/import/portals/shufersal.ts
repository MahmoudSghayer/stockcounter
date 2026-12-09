import { DEFAULT_BRANCH_LIMIT, decodeHtmlAttribute, fetchPortalPage, parseSizeText, spreadOrder } from './portal.js';
import type { PortalContext, PortalFileRef, PricePortal } from './portal.js';

/**
 * Shufersal (prices.shufersal.co.il): a public listing, no login. The page
 *   /FileObject/UpdateCategory?catID=2&storeId=<id>&sort=Time&order=desc&page=1
 * (catID 2 = PriceFull) is an HTML table: download link (a short-lived signed blob URL), date
 * (`12/7/2026 3:00:00 AM`, month first), size, format, category, store (`413 - שופרסל ONLINE`), file name.
 * The front page lists the stores (`<select id="ddlStore">`), whose names start with the format.
 * The portal has no robots.txt. Store 413 ("שופרסל ONLINE") carries the whole online catalogue and is read first,
 * then one branch of each format in turn. The "BE" pharmacies are a chain of their own (`createBePortal`).
 */

export const SHUFERSAL_BASE = 'https://prices.shufersal.co.il';
export const SHUFERSAL_ONLINE_STORE = '413';

/** Shop formats in the order their branches are taken: the widest ranges first. */
const FORMATS = ['דיל', 'יוניברס', 'שלי', 'יש', 'אקספרס'];

export interface ShufersalStore {
  id: string;
  name: string;
}

export function parseShufersalStores(html: string): ShufersalStore[] {
  const select = /<select[^>]*id="ddlStore"[^>]*>([\s\S]*?)<\/select>/i.exec(html)?.[1] ?? '';
  return [...select.matchAll(/<option[^>]*value="(\d+)"[^>]*>([^<]*)<\/option>/gi)]
    .map((m) => ({ id: m[1] ?? '', name: decodeHtmlAttribute(m[2] ?? '').replace(/^\s*\d+\s*-\s*/, '').trim() }))
    .filter((store) => store.id !== '0' && store.name !== '');
}

const isBe = (store: ShufersalStore): boolean => /^be\b/i.test(store.name);

/** The online store, then one branch of every format in turn (spread over each format's branches). */
export function chooseShufersalStores(stores: readonly ShufersalStore[], limit: number): string[] {
  const byFormat = new Map<string, ShufersalStore[]>(FORMATS.map((format) => [format, []]));
  const others: ShufersalStore[] = [];
  for (const store of stores) {
    if (isBe(store) || store.id === SHUFERSAL_ONLINE_STORE) continue;
    const format = FORMATS.find((f) => store.name.startsWith(f));
    if (format === undefined) others.push(store);
    else byFormat.get(format)?.push(store);
  }
  const queues = [...byFormat.values(), others].map((list) => spreadOrder(list));
  const chosen = [SHUFERSAL_ONLINE_STORE];
  for (let round = 0; chosen.length < limit && queues.some((queue) => round < queue.length); round += 1) {
    for (const queue of queues) {
      const store = queue[round];
      if (store !== undefined && chosen.length < limit) chosen.push(store.id);
    }
  }
  return chosen.slice(0, limit);
}

function parseUsDateTime(text: string): Date | undefined {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s*(AM|PM)$/i.exec(text.trim());
  if (m === null) return undefined;
  let hour = Number(m[4]) % 12;
  if ((m[7] ?? '').toUpperCase() === 'PM') hour += 12;
  const date = new Date(Date.UTC(Number(m[3]), Number(m[1]) - 1, Number(m[2]), hour, Number(m[5]), Number(m[6])));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** The files in one listing page, in page order. Rows without a download link are ignored. */
export function parseShufersalListing(html: string): PortalFileRef[] {
  const files: PortalFileRef[] = [];
  for (const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const body = row[1] ?? '';
    const href = /href="(https:\/\/[^"]+\.gz[^"]*)"/i.exec(body)?.[1];
    if (href === undefined) continue;
    const url = decodeHtmlAttribute(href);
    const cells = [...body.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
      decodeHtmlAttribute((m[1] ?? '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim(),
    );
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    if (!/^PriceFull/i.test(name)) continue;
    files.push({
      name,
      url,
      label: cells[5] ?? name,
      updatedAt: parseUsDateTime(cells[1] ?? ''),
      sizeBytes: parseSizeText(cells[2] ?? ''),
    });
  }
  return files;
}

async function newestOfStores(ctx: PortalContext, baseUrl: string, storeIds: readonly string[]): Promise<PortalFileRef[]> {
  const chosen: PortalFileRef[] = [];
  for (const storeId of storeIds) {
    const page = await fetchPortalPage(
      ctx,
      `${baseUrl}/FileObject/UpdateCategory?catID=2&storeId=${encodeURIComponent(storeId)}&sort=Time&order=desc&page=1`,
    );
    const newest = parseShufersalListing(page).reduce<PortalFileRef | null>(
      (best, file) => (best === null || (file.updatedAt?.getTime() ?? 0) > (best.updatedAt?.getTime() ?? 0) ? file : best),
      null,
    );
    if (newest !== null) chosen.push(newest);
  }
  return chosen;
}

export function createShufersalPortal(options: { baseUrl?: string; storeIds?: readonly string[] } = {}): PricePortal {
  const baseUrl = options.baseUrl ?? SHUFERSAL_BASE;
  return {
    id: 'shufersal',
    chainName: 'שופרסל',
    async listFiles(ctx: PortalContext, limit = DEFAULT_BRANCH_LIMIT): Promise<PortalFileRef[]> {
      const storeIds =
        options.storeIds ?? chooseShufersalStores(parseShufersalStores(await fetchPortalPage(ctx, `${baseUrl}/`)), limit);
      return newestOfStores(ctx, baseUrl, storeIds);
    },
  };
}

/** The "BE" pharmacy chain: the same portal, its own branches (cosmetics, health, baby, electronics accessories). */
export function createBePortal(options: { baseUrl?: string } = {}): PricePortal {
  const baseUrl = options.baseUrl ?? SHUFERSAL_BASE;
  return {
    id: 'be',
    chainName: 'Be',
    async listFiles(ctx: PortalContext, limit = DEFAULT_BRANCH_LIMIT): Promise<PortalFileRef[]> {
      const stores = parseShufersalStores(await fetchPortalPage(ctx, `${baseUrl}/`)).filter(isBe);
      return newestOfStores(ctx, baseUrl, spreadOrder(stores).slice(0, limit).map((store) => store.id));
    },
  };
}
