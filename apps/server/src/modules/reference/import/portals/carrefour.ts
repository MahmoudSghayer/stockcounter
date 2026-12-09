import { DEFAULT_BRANCH_LIMIT, fetchPortalPage, parsePriceFileName, pickBranches } from './portal.js';
import type { BranchFile, PortalContext, PortalFileRef, PricePortal } from './portal.js';

/**
 * Carrefour Israel (prices.carrefour.co.il): a public page of the day's files, no login. The page embeds
 *   const path = '20261207';   const files = [{ "name": "PriceFull7290055700007-001-009-20261207-051008.gz",
 *                                               "size": 973084, "modified": "05:10 07-12-2026" }, ...];
 * and a file is served from `<base>/<path>/<name>`. robots.txt allows everything. Files of the same branch
 * repeat through the day; the newest of each branch is used, the sub-chains (formats) in turn and the largest
 * branches first because they carry the widest range. (The former Mega chain publishes here too.)
 */

export const CARREFOUR_BASE = 'https://prices.carrefour.co.il';

interface CarrefourEntry {
  name: string;
  size: number;
  modified?: string;
}

export function parseCarrefourIndex(html: string): { path: string; files: CarrefourEntry[] } | null {
  const path = /const\s+path\s*=\s*'(\d{8})'/.exec(html)?.[1];
  const raw = /const\s+files\s*=\s*(\[[\s\S]*?\]);/.exec(html)?.[1];
  if (path === undefined || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const files = parsed.filter(
      (e): e is CarrefourEntry => typeof e === 'object' && e !== null && typeof (e as CarrefourEntry).name === 'string',
    );
    return { path, files: files.map((e) => ({ name: e.name, size: Number(e.size) || 0, ...(e.modified ? { modified: e.modified } : {}) })) };
  } catch {
    return null;
  }
}

export function createCarrefourPortal(options: { baseUrl?: string; branches?: number } = {}): PricePortal {
  const baseUrl = options.baseUrl ?? CARREFOUR_BASE;
  return {
    id: 'carrefour',
    chainName: 'קרפור',
    async listFiles(ctx: PortalContext, limit = DEFAULT_BRANCH_LIMIT): Promise<PortalFileRef[]> {
      const index = parseCarrefourIndex(await fetchPortalPage(ctx, `${baseUrl}/`));
      if (index === null) throw new Error('The Carrefour price page has no file list: the page format changed');
      const files: BranchFile[] = [];
      for (const entry of index.files) {
        const parsed = parsePriceFileName(entry.name);
        if (parsed === null || !parsed.full) continue;
        files.push({
          name: entry.name,
          url: `${baseUrl}/${index.path}/${encodeURIComponent(entry.name)}`,
          label: `קרפור סניף ${parsed.storeId}`,
          sizeBytes: entry.size,
          updatedAt: parsed.updatedAt,
          storeId: parsed.storeId,
          group: parsed.subChain,
        });
      }
      return pickBranches(files, options.branches ?? limit);
    },
  };
}
