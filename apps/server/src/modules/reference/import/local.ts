import { barcodeVariants, normalizeGtin } from '@stockcounter/shared';
import type { Db, PrismaClient } from '../../../db/types.js';
import type { ReferenceRecord } from '../store.js';
import { deleteRecords, upsertRecords } from '../store.js';
import type { ImportContext, ImportResult, SourceImporter } from '../sync/types.js';

/**
 * LOCAL: what the team itself calls a barcode. Every product of every inventory session teaches one suggestion
 * (name and pack size, NEVER a price), so a barcode entered once is recognized in every later session, even
 * when no outside catalogue knows it. Learned right after a product is created or renamed, and rebuilt from the
 * products by a daily "sync" (Excel imports and copied sessions, and anything learning missed).
 * The newest product behind a barcode wins.
 *
 * The shop's CATALOG (the `CatalogItem` table of the app database) is mirrored here too: a catalog item with a GTIN becomes
 * the LOCAL row of that GTIN, WITH its unit of measure and consumer price, and it wins over what a product taught. The
 * catalog is the source of truth (and part of the backups); this table is only the copy lookups and name search read.
 */

const HEBREW_LETTER = /[א-ת]/u;
const PAGE = 1000;

interface TeamBarcode {
  barcode: string;
  unitsPerScan: number;
  product: { name: string; kind: string; packSize: number | null; updatedAt: Date };
}

const TEAM_SELECT = {
  id: true,
  barcode: true,
  unitsPerScan: true,
  product: { select: { name: true, kind: true, packSize: true, updatedAt: true } },
} as const;

/** A session in the trash teaches nothing: its names are hidden everywhere else too. */
const NOT_TRASHED = { countSession: { deletedAt: null } } as const;

interface CatalogRow {
  barcode: string;
  name: string;
  unitLabel: string | null;
  priceAgorot: number | null;
  updatedAt: Date;
}

const CATALOG_SELECT = { barcode: true, name: true, unitLabel: true, priceAgorot: true, updatedAt: true } as const;

/** The LOCAL row a catalog item becomes, or null (an internal `SC-` code or another non-GTIN code: nothing outside could ever ask for it). */
export function catalogRecord(row: CatalogRow): ReferenceRecord | null {
  const gtin = normalizeGtin(row.barcode);
  const name = row.name.replace(/\s+/g, ' ').trim();
  if (gtin === null || name === '') return null;
  return {
    gtin,
    ...(HEBREW_LETTER.test(name) ? { nameHe: name } : { nameEn: name }),
    ...(row.priceAgorot !== null ? { retailPriceAgorot: row.priceAgorot } : {}),
    ...(row.unitLabel !== null ? { unitLabel: row.unitLabel } : {}),
    sourceUpdatedAt: row.updatedAt,
  };
}

/** The suggestion one product barcode teaches, or null (not a GTIN, or no real name). */
export function teamRecord(row: TeamBarcode): ReferenceRecord | null {
  const gtin = normalizeGtin(row.barcode);
  const name = row.product.name.replace(/\s+/g, ' ').trim();
  if (gtin === null || name.length < 2 || /^[\d\s.-]+$/.test(name)) return null;
  const units = row.unitsPerScan > 1 ? row.unitsPerScan : row.product.kind === 'PACK' ? (row.product.packSize ?? 0) : 0;
  return {
    gtin,
    ...(HEBREW_LETTER.test(name) ? { nameHe: name } : { nameEn: name }),
    ...(units > 1 ? { sizeText: `×${units}` } : {}),
    sourceUpdatedAt: row.product.updatedAt,
  };
}

function keepNewest(into: Map<string, ReferenceRecord>, record: ReferenceRecord): void {
  const current = into.get(record.gtin);
  if (current === undefined || (record.sourceUpdatedAt?.getTime() ?? 0) >= (current.sourceUpdatedAt?.getTime() ?? 0)) {
    into.set(record.gtin, record);
  }
}

async function allTeamRecords(app: Db): Promise<Map<string, ReferenceRecord>> {
  const out = new Map<string, ReferenceRecord>();
  let cursor: string | undefined;
  for (;;) {
    const rows = await app.productBarcode.findMany({
      select: TEAM_SELECT,
      where: NOT_TRASHED,
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
    for (const row of rows) {
      const record = teamRecord(row);
      if (record !== null) keepNewest(out, record);
    }
    if (rows.length < PAGE) break;
    cursor = rows[rows.length - 1]!.id;
  }
  // The catalog wins over what products taught.
  let catalogCursor: string | undefined;
  for (;;) {
    const rows = await app.catalogItem.findMany({
      select: { id: true, ...CATALOG_SELECT },
      orderBy: { id: 'asc' },
      take: PAGE,
      ...(catalogCursor === undefined ? {} : { cursor: { id: catalogCursor }, skip: 1 }),
    });
    for (const row of rows) {
      const record = catalogRecord(row);
      if (record !== null) out.set(record.gtin, record);
    }
    if (rows.length < PAGE) return out;
    catalogCursor = rows[rows.length - 1]!.id;
  }
}

/**
 * Re-learn these barcodes from the products: upsert what the products say now, forget the ones no product has
 * anymore. `app` holds the products, `data` the reference tables.
 */
export async function learnBarcodes(app: Db, data: PrismaClient, barcodes: readonly string[], stamp: Date): Promise<void> {
  const gtins = new Set<string>();
  for (const barcode of barcodes) {
    const gtin = normalizeGtin(barcode);
    if (gtin !== null) gtins.add(gtin);
  }
  if (gtins.size === 0) return;
  const forms = [...gtins].flatMap((gtin) => barcodeVariants(gtin, normalizeGtin));
  const found = new Map<string, ReferenceRecord>();
  for (const row of await app.productBarcode.findMany({ select: TEAM_SELECT, where: { ...NOT_TRASHED, barcode: { in: forms } } })) {
    const record = teamRecord(row);
    if (record !== null && gtins.has(record.gtin)) keepNewest(found, record);
  }
  // The catalog's entry for a barcode wins over what the products taught, and it stays when the last product with it is gone.
  for (const row of await app.catalogItem.findMany({ select: CATALOG_SELECT, where: { barcode: { in: forms } } })) {
    const record = catalogRecord(row);
    if (record !== null && gtins.has(record.gtin)) found.set(record.gtin, record);
  }
  await upsertRecords(data, 'LOCAL', [...found.values()], stamp);
  await deleteRecords(data, 'LOCAL', [...gtins].filter((gtin) => !found.has(gtin)));
}

export function createLocalImporter(): SourceImporter {
  return {
    id: 'LOCAL',
    isConfigured: () => true,
    minIntervalHours: 24,
    async run(ctx: ImportContext): Promise<ImportResult> {
      ctx.progress({ phase: 'IMPORTING', message: 'products of all inventory sessions' });
      const records = [...(await allTeamRecords(ctx.appPrisma)).values()];
      const imported = await upsertRecords(ctx.prisma, 'LOCAL', records, ctx.stamp);
      ctx.progress({ processed: records.length, imported });
      return { meta: { barcodes: imported }, complete: true };
    },
  };
}
