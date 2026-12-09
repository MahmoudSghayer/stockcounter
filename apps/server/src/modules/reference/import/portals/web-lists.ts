import { DEFAULT_BRANCH_LIMIT, fetchPortalPage, parsePriceFileName, parseTableRows, pickBranches } from './portal.js';
import type { BranchFile, PortalContext, PortalFileRef, PricePortal } from './portal.js';

/**
 * Chains with a plain public web page of their price files (no login): Super-Pharm, Hazi Hinam, Netiv HaHesed,
 * City Market (shops) and Wolt Market. Each is a table or a list of links; one adapter reads them all, told how
 * to find the pages and which rows are full price files.
 */

interface WebList {
  id: string;
  chainName: string;
  baseUrl: string;
  /** The pages to read, in order. `fetchPage` is for adapters that must read an index first. */
  pages(ctx: PortalContext, baseUrl: string): Promise<string[]> | string[];
  /** The file's name when the row/link is a PriceFull, else null. Default: a cell or link naming a `PriceFull...` file. */
  fileName?(cells: string[], href: string): string | null;
}

const FULL_FILE = /PriceFull\d{13}[\d-]+(?:\.gz)?/i;

function defaultFileName(cells: string[], href: string): string | null {
  return FULL_FILE.exec(cells.join(' '))?.[0] ?? FULL_FILE.exec(decodeURIComponent(href))?.[0] ?? null;
}

/** Table rows, or (for a page that is just a list) every link. */
function rowsOf(html: string): Array<{ cells: string[]; href: string | undefined }> {
  const rows = parseTableRows(html);
  if (rows.some((row) => row.href !== undefined)) return rows;
  return [...html.matchAll(/<a\s[^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/gi)].map((m) => ({ cells: [m[2] ?? ''], href: m[1] }));
}

function createWebListPortal(list: WebList): PricePortal {
  return {
    id: list.id,
    chainName: list.chainName,
    async listFiles(ctx: PortalContext, limit = DEFAULT_BRANCH_LIMIT): Promise<PortalFileRef[]> {
      const files: BranchFile[] = [];
      const stores = new Set<string>();
      for (const pageUrl of await list.pages(ctx, list.baseUrl)) {
        for (const { cells, href } of rowsOf(await fetchPortalPage(ctx, pageUrl))) {
          if (href === undefined) continue;
          const name = (list.fileName ?? defaultFileName)(cells, href);
          const parsed = name === null ? null : parsePriceFileName(name);
          if (name === null || parsed === null) continue;
          stores.add(parsed.storeId);
          files.push({
            name,
            url: new URL(href, pageUrl).toString(),
            label: `${list.chainName} סניף ${parsed.storeId}`,
            updatedAt: parsed.updatedAt,
            storeId: parsed.storeId,
            group: parsed.subChain,
          });
        }
        // Enough different branches to choose from: do not read more pages than needed.
        if (stores.size >= limit * 3) break;
      }
      return pickBranches(files, limit);
    },
  };
}

const numbered = (count: number, url: (page: number) => string): string[] => Array.from({ length: count }, (_, i) => url(i + 1));

export function createSuperPharmPortal(options: { baseUrl?: string } = {}): PricePortal {
  return createWebListPortal({
    id: 'super-pharm',
    chainName: 'סופר-פארם',
    baseUrl: options.baseUrl ?? 'https://prices.super-pharm.co.il',
    pages: (_ctx, base) => numbered(2, (page) => `${base}/?Category-equals=PriceFull&page=${page}`),
  });
}

export function createHaziHinamPortal(options: { baseUrl?: string } = {}): PricePortal {
  return createWebListPortal({
    id: 'hazi-hinam',
    chainName: 'חצי חינם',
    baseUrl: options.baseUrl ?? 'https://shop.hazi-hinam.co.il',
    pages: (_ctx, base) => numbered(4, (page) => `${base}/Prices?t=1&f=null&p=${page}`),
  });
}

export function createNetivHaHesedPortal(options: { baseUrl?: string } = {}): PricePortal {
  return createWebListPortal({
    id: 'netiv-hahesed',
    chainName: 'נתיב החסד',
    baseUrl: options.baseUrl ?? 'https://app.netiv-hesed.com',
    pages: (_ctx, base) => [`${base}/`],
  });
}

/**
 * City Market (shops): `?t=1&f=1` asks for full price files. Older branches name them `Price<chain>-<branch>-<time>`,
 * so the "full / partial" column (מלא) decides, not the name.
 */
export function createCityMarketShopsPortal(options: { baseUrl?: string } = {}): PricePortal {
  return createWebListPortal({
    id: 'city-market-shops',
    chainName: 'סיטי מרקט שופס',
    baseUrl: options.baseUrl ?? 'https://www.citymarket-shops.co.il',
    pages: (_ctx, base) => numbered(3, (page) => `${base}/?p=${page}&s=&f=1&t=1&d=`),
    fileName: (cells) => (cells[4] === 'מלא' ? (/Price(?:Full)?\d{13}[\d-]+(?:\.gz)?/i.exec(cells[2] ?? '')?.[0] ?? null) : null),
  });
}

/** Wolt Market: an index of days, then one page of links per day. */
export function createWoltPortal(options: { baseUrl?: string } = {}): PricePortal {
  return createWebListPortal({
    id: 'wolt',
    chainName: 'וולט מרקט',
    baseUrl: options.baseUrl ?? 'https://wm-gateway.wolt.com/isr-prices/public/v1',
    async pages(ctx, base) {
      const index = await fetchPortalPage(ctx, `${base}/index.html`);
      const days = [...index.matchAll(/href="(?:\.\/)?(20\d\d-\d\d-\d\d)\.html"/g)].map((m) => m[1] ?? '').sort().reverse();
      // The newest day may be only half uploaded: the day before is the fallback.
      return days.slice(0, 2).map((day) => `${base}/${day}.html`);
    },
  });
}
