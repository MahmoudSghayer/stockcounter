import { Readable, pipeline } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { constants as zlibConstants, createGunzip } from 'node:zlib';
import { normalizeGtin } from '@stockcounter/shared';
import type { StoredReferenceSource } from '@stockcounter/shared';
import { getSettings } from '../../../db/app-settings.js';
import { withRetry } from '../net/http.js';
import type { ReferenceRecord } from '../store.js';
import { upsertRecords } from '../store.js';
import type { ImportContext, ImportResult, SourceImporter } from '../sync/types.js';
import { ImportError } from '../sync/types.js';
import { iterateLineBuffers, openDownloadStream } from './download.js';
import { isLikelyProductGtin } from './price-files.js';
import { createRobotsGuard } from './robots.js';

/**
 * The Open*Facts catalogues (ODbL; attribution is shown in the app): food, general products (electronics,
 * household), beauty and pet food. The official daily exports are used in their smallest form, the CSV (food is
 * about 1.6 GB gzipped, the others a few tens of MB). Each is STREAMED: downloaded, gunzipped and read line by
 * line in memory; only barcode, name, brand and pack size are kept. The dump is never stored. The rows go to the
 * reference database in batches, giving the server a turn between batches. The JSONL export is supported too
 * (`format: 'jsonl'`). Open Food Facts can be limited to products sold in Israel (owner setting, default off).
 */

export type OpenFactsSource = Extract<StoredReferenceSource, 'OPEN_FOOD_FACTS' | 'OPEN_PRODUCTS_FACTS' | 'OPEN_BEAUTY_FACTS' | 'OPEN_PET_FOOD_FACTS'>;

const OPEN_FACTS: Record<OpenFactsSource, { label: string; site: string }> = {
  OPEN_FOOD_FACTS: { label: 'Open Food Facts', site: 'openfoodfacts' },
  OPEN_PRODUCTS_FACTS: { label: 'Open Products Facts', site: 'openproductsfacts' },
  OPEN_BEAUTY_FACTS: { label: 'Open Beauty Facts', site: 'openbeautyfacts' },
  OPEN_PET_FOOD_FACTS: { label: 'Open Pet Food Facts', site: 'openpetfoodfacts' },
};

export const openFactsCsvUrl = (source: OpenFactsSource): string =>
  `https://static.${OPEN_FACTS[source].site}.org/data/en.${OPEN_FACTS[source].site}.org.products.csv.gz`;

export const OFF_CSV_URL = openFactsCsvUrl('OPEN_FOOD_FACTS');
export const OFF_JSONL_URL = 'https://static.openfoodfacts.org/data/openfoodfacts-products.jsonl.gz';

const BATCH_SIZE = 1000;
const HEBREW_LETTER = /[א-ת]/u;
const NOT_A_NAME = /^[\d\s.,*x#-]*$/i;
const ISRAEL_TAG = 'en:israel';
const MAX_NAME = 200;
const MAX_DETAIL = 80;
const TAB = 0x09;

export interface OffImporterOptions {
  url?: string;
  format?: 'csv' | 'jsonl';
  /**
   * Sample mode: stop after this many compressed bytes. The run is then marked partial, so rows
   * from earlier syncs are kept. For verification runs; normal syncs read the whole dump.
   */
  maxCompressedBytes?: number;
}

const WANTED_COLUMNS = ['code', 'product_name', 'abbreviated_product_name', 'generic_name', 'quantity', 'brands', 'countries_tags'] as const;
type Column = (typeof WANTED_COLUMNS)[number];
export type OffColumns = Partial<Record<Column, number>>;

export function parseOffCsvHeader(headerLine: string): OffColumns {
  const names = (headerLine.charCodeAt(0) === 0xfeff ? headerLine.slice(1) : headerLine).split('\t');
  const columns: OffColumns = {};
  for (const wanted of WANTED_COLUMNS) {
    const index = names.indexOf(wanted);
    if (index >= 0) columns[wanted] = index;
  }
  return columns;
}

/** Cheap pre-filter on the raw bytes of a line, before any decoding: Israel tag or a 729 barcode. */
export function looksIsraeli(line: Buffer): boolean {
  if (line[0] === 0x37 && line[1] === 0x32 && line[2] === 0x39) return true; // "729"
  return line.includes(ISRAEL_TAG);
}

const orderCache = new WeakMap<OffColumns, Array<[Column, number]>>();

/**
 * The wanted cells of a CSV line. The export has about 200 columns and millions of lines, so the line is walked
 * only as far as the last wanted column and only those cells are decoded.
 */
function readCells(line: Buffer, columns: OffColumns): Partial<Record<Column, string>> {
  let order = orderCache.get(columns);
  if (order === undefined) {
    order = (Object.entries(columns) as Array<[Column, number]>).sort((a, b) => a[1] - b[1]);
    orderCache.set(columns, order);
  }
  const cells: Partial<Record<Column, string>> = {};
  let start = 0;
  let index = 0;
  for (const [column, at] of order) {
    while (index < at) {
      const tab = line.indexOf(TAB, start);
      if (tab < 0) return cells;
      start = tab + 1;
      index += 1;
    }
    const end = line.indexOf(TAB, start);
    cells[column] = line.toString('utf8', start, end < 0 ? line.length : end);
  }
  return cells;
}

function cleanText(value: string | undefined, max = MAX_NAME): string | undefined {
  const text = (value ?? '').replace(/\s+/g, ' ').trim().slice(0, max).trim();
  return text === '' ? undefined : text;
}

function cleanName(value: string | undefined): string | undefined {
  const name = cleanText(value);
  return name === undefined || name.length < 2 || NOT_A_NAME.test(name) ? undefined : name;
}

function toRecord(fields: {
  code: string | undefined;
  names: Array<string | undefined>;
  nameHe?: string | undefined;
  nameEn?: string | undefined;
  brands: string | undefined;
  quantity: string | undefined;
  countryTags: () => string[];
  israelOnly: boolean;
}): ReferenceRecord | null {
  const code = (fields.code ?? '').trim();
  const gtin = normalizeGtin(code);
  if (gtin === null || !isLikelyProductGtin(gtin)) return null;
  if (fields.israelOnly && !code.startsWith('729') && !fields.countryTags().includes(ISRAEL_TAG)) return null;
  let nameHe = cleanName(fields.nameHe);
  let nameEn = cleanName(fields.nameEn);
  // The first usable plain name, in whatever language it is; its script says which slot it fills.
  const plain = fields.names.map(cleanName).find((name) => name !== undefined);
  if (plain !== undefined) {
    if (HEBREW_LETTER.test(plain)) nameHe ??= plain;
    else nameEn ??= plain;
  }
  if (nameHe === undefined && nameEn === undefined) return null;
  return {
    gtin,
    nameHe: nameHe ?? null,
    nameEn: nameEn ?? null,
    brand: cleanText(fields.brands?.split(',')[0], MAX_DETAIL) ?? null,
    sizeText: cleanText(fields.quantity, MAX_DETAIL) ?? null,
  };
}

/** One data row of the CSV export, or null (invalid barcode, no name, or filtered out by `israelOnly`). */
export function offCsvRowToRecord(columns: OffColumns, line: string | Buffer, israelOnly = false): ReferenceRecord | null {
  const cells = readCells(typeof line === 'string' ? Buffer.from(line, 'utf8') : line, columns);
  return toRecord({
    code: cells.code,
    names: [cells.product_name, cells.generic_name, cells.abbreviated_product_name],
    brands: cells.brands,
    quantity: cells.quantity,
    countryTags: () => (cells.countries_tags ?? '').split(',').map((tag) => tag.trim()),
    israelOnly,
  });
}

/** One line of the JSONL export. */
export function offJsonLineToRecord(line: string, israelOnly = false): ReferenceRecord | null {
  let doc: unknown;
  try {
    doc = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof doc !== 'object' || doc === null) return null;
  const o = doc as Record<string, unknown>;
  const str = (key: string): string | undefined => {
    const value = o[key];
    return typeof value === 'string' ? value : undefined;
  };
  return toRecord({
    code: str('code'),
    names: [str('product_name'), str('generic_name'), str('abbreviated_product_name')],
    nameHe: str('product_name_he'),
    nameEn: str('product_name_en'),
    brands: str('brands'),
    quantity: str('quantity'),
    countryTags: () => (Array.isArray(o.countries_tags) ? o.countries_tags.filter((t): t is string => typeof t === 'string') : []),
    israelOnly,
  });
}

export function createOpenFactsImporter(source: OpenFactsSource, options: OffImporterOptions = {}): SourceImporter {
  const { label } = OPEN_FACTS[source];
  const format = options.format ?? 'csv';
  const url = options.url ?? (format === 'csv' ? openFactsCsvUrl(source) : OFF_JSONL_URL);

  /** One streaming pass over the dump (download, gunzip, filter, batched upserts). */
  async function stream(ctx: ImportContext, israelOnly: boolean, started: number): Promise<ImportResult> {
    ctx.progress({ phase: 'DOWNLOADING', message: `${label} export (streamed, not stored)`, processed: 0, imported: 0 });
    const opened = await openDownloadStream(ctx.fetchImpl, url, {
      signal: ctx.signal,
      headerTimeoutMs: 60_000,
      idleTimeoutMs: 90_000,
    });
    const cap = options.maxCompressedBytes;
    let sampleStopped = false;

    async function* limited(): AsyncGenerator<Uint8Array> {
      for await (const chunk of opened.chunks) {
        yield chunk;
        if (cap !== undefined && opened.bytesRead() >= cap) {
          sampleStopped = true;
          return;
        }
      }
    }

    // A deliberately truncated sample must end cleanly. A real run keeps the strict end check: a cut-off download
    // must fail, not count as the whole catalogue (the rows it lacks would be removed as stale).
    const gunzip = createGunzip(cap === undefined ? {} : { finishFlush: zlibConstants.Z_SYNC_FLUSH });
    const text = pipeline(Readable.from(limited()), gunzip, () => undefined);

    let scanned = 0;
    let matched = 0;
    let written = 0;
    let skipped = 0;
    let columns: OffColumns | null = null;
    let batch: ReferenceRecord[] = [];
    const total = opened.contentLength ?? cap ?? null;

    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      written += await upsertRecords(ctx.prisma, source, batch, ctx.stamp);
      batch = [];
      await nextTurn(); // SQLite writes are synchronous: let waiting requests in between two batches
    };
    const report = (): void =>
      ctx.progress({ phase: 'IMPORTING', processed: opened.bytesRead(), imported: written, total, message: `${scanned} lines scanned` });

    try {
      for await (const line of iterateLineBuffers(text)) {
        if (ctx.signal.aborted) throw new Error('Sync cancelled');
        scanned += 1;
        if (scanned % 20_000 === 0) report(); // before any filter, so progress moves even when nothing matches
        if (format === 'csv' && columns === null) {
          columns = parseOffCsvHeader(line.toString('utf8'));
          if (columns.code === undefined || columns.product_name === undefined || (israelOnly && columns.countries_tags === undefined)) {
            throw new ImportError(`The ${label} CSV has no code/product_name columns: the export format changed`);
          }
          continue;
        }
        if (israelOnly && !looksIsraeli(line)) continue;
        const record =
          columns === null ? offJsonLineToRecord(line.toString('utf8'), israelOnly) : offCsvRowToRecord(columns, line, israelOnly);
        if (record === null) {
          skipped += 1;
          continue;
        }
        matched += 1;
        batch.push(record);
        if (batch.length >= BATCH_SIZE) await flush();
      }
      await flush();
      report();
    } finally {
      opened.close();
    }

    if (matched === 0 && !sampleStopped) {
      throw new ImportError(`No usable products found in the ${label} export: refusing to replace the table with nothing`);
    }
    return {
      complete: !sampleStopped,
      meta: {
        url,
        format,
        israelOnly,
        compressedBytes: opened.bytesRead(),
        linesScanned: scanned,
        matched,
        written,
        skippedInvalid: skipped,
        partialSample: sampleStopped,
        seconds: Math.round((Date.now() - started) / 1000),
        license: 'ODbL',
      },
    };
  }

  return {
    id: source,
    // The dumps are regenerated daily but products change slowly: refresh weekly, not nightly.
    minIntervalHours: 24 * 7,
    // Food is a 1.5 GB download; the other three catalogues are a few MB each.
    ...(source === 'OPEN_FOOD_FACTS' ? { bulk: true } : {}),
    isConfigured: () => true,

    /**
     * Idempotent: rows are upserted by (barcode, source) in committed batches, so a run that dies half way
     * leaves valid rows behind (and nothing is removed), and running again rewrites them harmlessly. A gzip
     * stream cannot be resumed in the middle, so after a dropped connection the pass starts over (up to 3 tries).
     */
    async run(ctx: ImportContext): Promise<ImportResult> {
      const started = Date.now();
      const israelOnly = source === 'OPEN_FOOD_FACTS' && (await getSettings(ctx.appPrisma))['reference.openFoodFacts.israelOnly'];
      ctx.progress({ phase: 'LISTING', message: 'robots.txt' });
      await createRobotsGuard(ctx.fetchImpl, ctx.signal).assertAllowed(url);
      return withRetry((attempt) => stream(ctx, israelOnly, started).then((result) => ({ ...result, meta: { ...result.meta, attempts: attempt } })), {
        attempts: 3,
        delayMs: ctx.pauseMs * 3,
        signal: ctx.signal,
        onRetry: (error, attempt) =>
          ctx.log(`${label}: the download broke (${error instanceof Error ? error.message : String(error)}); starting over, try ${attempt + 1} of 3`),
      });
    },
  };
}

export function createOffImporter(options: OffImporterOptions = {}): SourceImporter {
  return createOpenFactsImporter('OPEN_FOOD_FACTS', options);
}
