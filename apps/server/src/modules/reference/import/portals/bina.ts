import { DEFAULT_BRANCH_LIMIT, fetchPortalPage, parsePriceFileName, pickBranches } from './portal.js';
import type { BranchFile, PortalContext, PortalFileRef, PricePortal } from './portal.js';

/**
 * The "Bina Projects" portals (`https://<shop>.binaprojects.com`), used by many small and mid-size chains. Public,
 * no login, no robots.txt. The page's own data requests:
 *   GET /MainIO_Hok.aspx?wReshet=הכל&WFileType=4&WDate=&WStore=   → JSON [{ FileNm, Store: "970 <name>", DateFile }]
 *   GET /Download.aspx?FileNm=<name>                                → JSON [{ SPath: "https://.../Download/<name>" }]
 * (file type 4 = PriceFull; the list also holds earlier days).
 */

export interface BinaShop {
  id: string;
  subdomain: string;
  chainName: string;
}

/** Shops that published a PriceFull of the day when added (2026-12). */
export const BINA_SHOPS: readonly BinaShop[] = [
  { id: 'good-pharm', subdomain: 'goodpharm', chainName: 'גוד פארם' },
  { id: 'king-store', subdomain: 'kingstore', chainName: 'קינג סטור' },
  { id: 'maayan-2000', subdomain: 'maayan2000', chainName: 'מעיין 2000' },
  { id: 'super-sapir', subdomain: 'supersapir', chainName: 'סופר ספיר' },
  { id: 'super-bareket', subdomain: 'superbareket', chainName: 'סופר ברקת' },
  { id: 'shefa-birkat-hashem', subdomain: 'shefabirkathashem', chainName: 'שפע ברכת השם' },
  { id: 'shuk-hair', subdomain: 'shuk-hayir', chainName: 'שוק העיר' },
  { id: 'zol-vebegadol', subdomain: 'zolvebegadol', chainName: 'זול ובגדול' },
  { id: 'kt-shivuk', subdomain: 'ktshivuk', chainName: 'ק.ט. שיווק' },
  { id: 'city-market-kiryat-gat', subdomain: 'citymarketkiryatgat', chainName: 'סיטי מרקט' },
];

const LIST_QUERY = '/MainIO_Hok.aspx?wReshet=%D7%94%D7%9B%D7%9C&WFileType=4&WDate=&WStore=';

function records(json: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(json) as unknown;
  if (!Array.isArray(parsed)) throw new Error('Unexpected answer: the portal format changed');
  return parsed.filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null);
}

export function createBinaPortal(shop: BinaShop, options: { baseUrl?: string } = {}): PricePortal {
  const baseUrl = options.baseUrl ?? `https://${shop.subdomain}.binaprojects.com`;
  return {
    id: shop.id,
    chainName: shop.chainName,
    async listFiles(ctx: PortalContext, limit = DEFAULT_BRANCH_LIMIT): Promise<PortalFileRef[]> {
      const files: BranchFile[] = [];
      for (const entry of records(await fetchPortalPage(ctx, `${baseUrl}${LIST_QUERY}`))) {
        const name = typeof entry.FileNm === 'string' ? entry.FileNm.trim() : '';
        const parsed = parsePriceFileName(name);
        if (parsed === null || !parsed.full) continue;
        files.push({
          name,
          url: `${baseUrl}/Download/${encodeURIComponent(name)}`,
          label: typeof entry.Store === 'string' ? entry.Store.replace(/\s+/g, ' ').trim() : name,
          updatedAt: parsed.updatedAt,
          storeId: parsed.storeId,
          group: parsed.subChain,
          resolveUrl: async () => {
            const [link] = records(await fetchPortalPage(ctx, `${baseUrl}/Download.aspx?FileNm=${encodeURIComponent(name)}`));
            const target = new URL(typeof link?.SPath === 'string' ? link.SPath : '', baseUrl);
            // The portal chooses the address: accept only its own site.
            if (target.hostname.toLowerCase() !== new URL(baseUrl).hostname.toLowerCase()) {
              throw new Error('The portal returned a download link to another site');
            }
            return target.toString();
          },
        });
      }
      return pickBranches(files, limit);
    },
  };
}
