import { STORED_REFERENCE_SOURCES } from '@stockcounter/shared';
import type { StoredReferenceSource } from '@stockcounter/shared';
import { toDbDateTime } from '../../db/time.js';
import { withTransaction } from '../../db/transaction.js';
import type { Db, PrismaClient } from '../../db/types.js';
import { buildFtsQuery, buildSearchText, normalizeTokens } from './text.js';

/**
 * Everything that touches the `BarcodeReference` table and its FTS5 indexes (MILLIONS of rows).
 *
 * Writes are BATCHED: one short transaction per chunk of rows (multi-row `INSERT ... ON CONFLICT DO UPDATE`),
 * so lookups slip in between and the app stays responsive during a big import.
 *
 * Two search indexes, kept in step by the triggers of migration 20261208120000_reference_scale:
 *  - "near": the team's own products, the price files, BarcodeOfIsrael and GS1. Small, searched with ranking.
 *  - "world": the `OPEN_*` catalogues. Huge, searched unranked with a bounded number of rows (ranking every match
 *    of a common word among millions is what makes a search slow), then ranked in memory by the caller.
 */

/** What an importer hands to the store: one row per (GTIN, source). */
export interface ReferenceRecord {
  /** Normalized GTIN (`normalizeGtin`). */
  gtin: string;
  nameHe?: string | null | undefined;
  nameEn?: string | null | undefined;
  brand?: string | null | undefined;
  manufacturer?: string | null | undefined;
  sizeText?: string | null | undefined;
  retailPriceAgorot?: number | null | undefined;
  chainName?: string | null | undefined;
  /** When the SOURCE says the record was last updated (omitted for the world catalogues). */
  sourceUpdatedAt?: Date | null | undefined;
}

/** A row as the lookups need it (no ids, no timestamps, no search text). */
export interface StoredRow {
  gtin: string;
  source: StoredReferenceSource;
  nameHe: string | null;
  nameEn: string | null;
  brand: string | null;
  manufacturer: string | null;
  sizeText: string | null;
  retailPriceAgorot: number | null;
  chainName: string | null;
}

const UPSERT_CHUNK = 250;
/** How many of one source's rows a single stale-delete transaction looks at. */
const STALE_WINDOW = 2000;

const NEAR_FTS = 'BarcodeReferenceFts';
const WORLD_FTS = 'BarcodeReferenceFtsWorld';

/** The huge world catalogues (matches the `GLOB 'OPEN_*'` of the triggers). */
export function isWorldSource(source: string): boolean {
  return source.startsWith('OPEN_');
}

/** Let other requests (and the event loop) in between batches. */
function breathe(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Insert or update rows for one source. `stamp` is the sync run's start time: it is written to
 * `importedAt` of every row the run touched, so rows with another stamp are stale (`deleteStaleRows`).
 * Returns the number of records written.
 */
export async function upsertRecords(
  prisma: PrismaClient,
  source: StoredReferenceSource,
  records: readonly ReferenceRecord[],
  stamp: Date,
): Promise<number> {
  if (records.length === 0) return 0;
  const importedAt = toDbDateTime(stamp);
  for (let start = 0; start < records.length; start += UPSERT_CHUNK) {
    const chunk = records.slice(start, start + UPSERT_CHUNK);
    await withTransaction(
      prisma,
      async (tx) => {
        const params: Array<string | number | null> = [];
        const tuples = chunk.map((r) => {
          params.push(
            r.gtin,
            source,
            r.nameHe ?? null,
            r.nameEn ?? null,
            r.brand ?? null,
            r.manufacturer ?? null,
            r.sizeText ?? null,
            r.retailPriceAgorot ?? null,
            r.chainName ?? null,
            r.sourceUpdatedAt ? toDbDateTime(r.sourceUpdatedAt) : null,
            importedAt,
            buildSearchText(r),
          );
          return '(?,?,?,?,?,?,?,?,?,?,?,?)';
        });
        await tx.$executeRawUnsafe(
          `INSERT INTO "BarcodeReference" ("gtin","source","nameHe","nameEn","brand","manufacturer","sizeText","retailPriceAgorot","chainName","sourceUpdatedAt","importedAt","searchText") VALUES ${tuples.join(',')} ` +
            `ON CONFLICT("gtin","source") DO UPDATE SET "nameHe"=excluded."nameHe","nameEn"=excluded."nameEn","brand"=excluded."brand","manufacturer"=excluded."manufacturer","sizeText"=excluded."sizeText","retailPriceAgorot"=excluded."retailPriceAgorot","chainName"=excluded."chainName","sourceUpdatedAt"=excluded."sourceUpdatedAt","importedAt"=excluded."importedAt","searchText"=excluded."searchText"`,
          ...params,
        );
      },
      { timeout: 60_000 },
    );
    await breathe();
  }
  return records.length;
}

/** Remove specific GTINs of one source. */
export async function deleteRecords(prisma: PrismaClient, source: StoredReferenceSource, gtins: readonly string[]): Promise<number> {
  let total = 0;
  for (let start = 0; start < gtins.length; start += UPSERT_CHUNK) {
    const chunk = gtins.slice(start, start + UPSERT_CHUNK);
    total += await withTransaction(prisma, (tx) =>
      tx.$executeRawUnsafe(
        `DELETE FROM "BarcodeReference" WHERE "source" = ? AND "gtin" IN (${chunk.map(() => '?').join(',')})`,
        source,
        ...chunk,
      ),
    );
  }
  return total;
}

/**
 * Remove the rows of `source` last written before `before` (products no longer in the files). Pass the run's stamp to
 * remove everything it did not touch. Rows written after it (a barcode learned while the run was working) stay.
 */
export async function deleteStaleRows(prisma: PrismaClient, source: StoredReferenceSource, before: Date): Promise<number> {
  const cutoff = toDbDateTime(before);
  let after = 0;
  let total = 0;
  // Walk the source's rows once, window by window (the source index is ordered by rowid). A single
  // "delete all stale rows" statement would hold the database for minutes on a catalogue of millions.
  for (;;) {
    const [end] = await prisma.$queryRawUnsafe<Array<{ seq: number | bigint }>>(
      `SELECT "seq" FROM "BarcodeReference" WHERE "source" = ? AND "seq" > ? ORDER BY "seq" LIMIT 1 OFFSET ${STALE_WINDOW - 1}`,
      source,
      after,
    );
    const upTo = end === undefined ? Number.MAX_SAFE_INTEGER : Number(end.seq);
    total += await withTransaction(prisma, (tx) =>
      tx.$executeRawUnsafe(
        `DELETE FROM "BarcodeReference" WHERE "source" = ? AND "seq" > ? AND "seq" <= ? AND "importedAt" < ?`,
        source,
        after,
        upTo,
        cutoff,
      ),
    );
    if (end === undefined) return total;
    after = upTo;
    await breathe();
  }
}

export function countRows(db: Db, source: StoredReferenceSource): Promise<number> {
  return db.barcodeReference.count({ where: { source } });
}

export async function countAllRows(db: Db): Promise<Record<StoredReferenceSource, number>> {
  const groups = await db.barcodeReference.groupBy({ by: ['source'], _count: { _all: true } });
  const out = Object.fromEntries(STORED_REFERENCE_SOURCES.map((source) => [source, 0])) as Record<StoredReferenceSource, number>;
  for (const group of groups) {
    if (isStoredSource(group.source)) out[group.source] = group._count._all;
  }
  return out;
}

function isStoredSource(value: string): value is StoredReferenceSource {
  return (STORED_REFERENCE_SOURCES as readonly string[]).includes(value);
}

interface RawRow {
  gtin: string;
  source: string;
  nameHe: string | null;
  nameEn: string | null;
  brand: string | null;
  manufacturer: string | null;
  sizeText: string | null;
  retailPriceAgorot: number | bigint | null;
  chainName: string | null;
}

const SELECT_COLUMNS =
  'r."gtin", r."source", r."nameHe", r."nameEn", r."brand", r."manufacturer", r."sizeText", r."retailPriceAgorot", r."chainName"';

function toStoredRows(rows: RawRow[]): StoredRow[] {
  const out: StoredRow[] = [];
  for (const row of rows) {
    if (!isStoredSource(row.source)) continue;
    out.push({
      gtin: row.gtin,
      source: row.source,
      nameHe: row.nameHe,
      nameEn: row.nameEn,
      brand: row.brand,
      manufacturer: row.manufacturer,
      sizeText: row.sizeText,
      retailPriceAgorot: row.retailPriceAgorot === null ? null : Number(row.retailPriceAgorot),
      chainName: row.chainName,
    });
  }
  return out;
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => '?').join(',');
}

/** All stored rows for one GTIN, restricted to the enabled sources. */
export async function findRowsByGtin(
  db: Db,
  gtin: string,
  sources: readonly StoredReferenceSource[],
): Promise<StoredRow[]> {
  if (sources.length === 0) return [];
  const rows = await db.$queryRawUnsafe<RawRow[]>(
    `SELECT ${SELECT_COLUMNS} FROM "BarcodeReference" r WHERE r."gtin" = ? AND r."source" IN (${placeholders(sources)})`,
    gtin,
    ...sources,
  );
  return toStoredRows(rows);
}

/** Ranked FTS5 search of the "near" sources, best match first. `mode: 'any'` is the looser second pass. */
export async function searchRows(
  db: Db,
  text: string,
  sources: readonly StoredReferenceSource[],
  limit: number,
  mode: 'all' | 'any' = 'all',
): Promise<StoredRow[]> {
  const near = sources.filter((source) => !isWorldSource(source));
  const match = buildFtsQuery(text, mode);
  if (match === null || near.length === 0) return [];
  const rows = await db.$queryRawUnsafe<RawRow[]>(
    `SELECT ${SELECT_COLUMNS} FROM "${NEAR_FTS}" ` +
      `JOIN "BarcodeReference" r ON r."seq" = "${NEAR_FTS}".rowid ` +
      `WHERE "${NEAR_FTS}" MATCH ? AND r."source" IN (${placeholders(near)}) ` +
      `ORDER BY "${NEAR_FTS}".rank LIMIT ?`,
    match,
    ...near,
    limit,
  );
  return toStoredRows(rows);
}

/** The world catalogues: rows containing every token, in no particular order, at most `limit` of them. */
export async function searchWorldRows(
  db: Db,
  text: string,
  sources: readonly StoredReferenceSource[],
  limit: number,
): Promise<StoredRow[]> {
  const world = sources.filter(isWorldSource);
  const match = buildFtsQuery(text, 'all');
  if (match === null || world.length === 0) return [];
  const rows = await db.$queryRawUnsafe<RawRow[]>(
    `SELECT ${SELECT_COLUMNS} FROM "${WORLD_FTS}" ` +
      `JOIN "BarcodeReference" r ON r."seq" = "${WORLD_FTS}".rowid ` +
      `WHERE "${WORLD_FTS}" MATCH ? AND r."source" IN (${placeholders(world)}) LIMIT ?`,
    match,
    ...world,
    limit,
  );
  return toStoredRows(rows);
}

/**
 * Last resort when the indexes find nothing (a token from the middle of a word): every token must appear somewhere in
 * the normalized text. A scan, so it only runs on an empty result and only over the "near" sources.
 */
export async function searchRowsSubstring(
  db: Db,
  text: string,
  sources: readonly StoredReferenceSource[],
  limit: number,
): Promise<StoredRow[]> {
  const near = sources.filter((source) => !isWorldSource(source));
  const tokens = normalizeTokens(text).filter((token) => token.length >= 2);
  if (tokens.length === 0 || near.length === 0) return [];
  const likes = tokens.map(() => `r."searchText" LIKE ? ESCAPE '\\'`).join(' AND ');
  const escaped = tokens.map((token) => `%${token.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  const rows = await db.$queryRawUnsafe<RawRow[]>(
    `SELECT ${SELECT_COLUMNS} FROM "BarcodeReference" r WHERE r."source" IN (${placeholders(near)}) AND ${likes} LIMIT ?`,
    ...near,
    ...escaped,
    limit,
  );
  return toStoredRows(rows);
}

/** Rebuild both FTS5 indexes from the table (after an import that bypassed the triggers, or a damaged index). */
export async function rebuildSearchIndex(prisma: PrismaClient): Promise<void> {
  await withTransaction(
    prisma,
    async (tx) => {
      // Not FTS5's own 'rebuild' command: that would put EVERY row of the table into both indexes.
      for (const [fts, condition] of [
        [NEAR_FTS, `"source" NOT GLOB 'OPEN_*'`],
        [WORLD_FTS, `"source" GLOB 'OPEN_*'`],
      ] as const) {
        await tx.$executeRawUnsafe(`INSERT INTO "${fts}"("${fts}") VALUES ('delete-all')`);
        await tx.$executeRawUnsafe(
          `INSERT INTO "${fts}"(rowid, "searchText") SELECT "seq", "searchText" FROM "BarcodeReference" WHERE ${condition}`,
        );
      }
    },
    { timeout: 900_000 },
  );
}

/** Cheap consistency check: the two indexes together hold one document per table row. */
export async function searchIndexInSync(db: Db): Promise<boolean> {
  const [row] = await db.$queryRawUnsafe<Array<{ rows: number | bigint; docs: number | bigint }>>(
    `SELECT (SELECT count(*) FROM "BarcodeReference") AS rows, ` +
      `(SELECT count(*) FROM "${NEAR_FTS}_docsize") + (SELECT count(*) FROM "${WORLD_FTS}_docsize") AS docs`,
  );
  return row !== undefined && Number(row.rows) === Number(row.docs);
}
