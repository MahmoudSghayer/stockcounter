import { DEFAULT_BRANCH_LIMIT, fetchPortalPage, parsePriceFileName, parseSizeText, pickBranches } from './portal.js';
import type { BranchFile, PortalContext, PortalFileRef, PricePortal } from './portal.js';

/**
 * laibcatalog.co.il (Victory, Mahsanei HaShuk, H. Cohen): public, no login. The page's own request
 *   GET /webapi/api/getfiles?edi=<chain id>
 *   → [{ branchNumber, fileName, fileType: "pricefull", fileDate: "2026-12-07 05:18:48", fileSize: "526.34 KB" }]
 * and a file is served from `/webapi/<chain id>/<file name>`. The list holds the current day only, so it is empty
 * between midnight and the morning's upload: price files therefore sync in the morning.
 */

export const LAIB_BASE = 'https://laibcatalog.co.il';

export interface LaibChain {
  id: string;
  chainId: string;
  chainName: string;
}

export const LAIB_CHAINS: readonly LaibChain[] = [
  { id: 'victory', chainId: '7290696200003', chainName: 'ויקטורי' },
  { id: 'mahsanei-hashuk', chainId: '7290661400001', chainName: 'מחסני השוק' },
  { id: 'h-cohen', chainId: '7290455000004', chainName: 'ח. כהן' },
];

export function createLaibPortal(chain: LaibChain, options: { baseUrl?: string } = {}): PricePortal {
  const baseUrl = options.baseUrl ?? LAIB_BASE;
  return {
    id: chain.id,
    chainName: chain.chainName,
    async listFiles(ctx: PortalContext, limit = DEFAULT_BRANCH_LIMIT): Promise<PortalFileRef[]> {
      const parsedJson = JSON.parse(await fetchPortalPage(ctx, `${baseUrl}/webapi/api/getfiles?edi=${chain.chainId}`)) as unknown;
      if (!Array.isArray(parsedJson)) throw new Error('Unexpected answer: the portal format changed');
      const files: BranchFile[] = [];
      for (const entry of parsedJson as Array<{ fileName?: unknown; fileSize?: unknown }>) {
        const name = typeof entry?.fileName === 'string' ? entry.fileName.trim() : '';
        const parsed = parsePriceFileName(name);
        if (parsed === null || !parsed.full) continue;
        files.push({
          name,
          url: `${baseUrl}/webapi/${chain.chainId}/${encodeURIComponent(name)}`,
          label: `${chain.chainName} סניף ${parsed.storeId}`,
          updatedAt: parsed.updatedAt,
          sizeBytes: typeof entry.fileSize === 'string' ? parseSizeText(entry.fileSize) : undefined,
          storeId: parsed.storeId,
          group: parsed.subChain,
        });
      }
      return pickBranches(files, limit);
    },
  };
}
