import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';
import {
  CATALOG_IMPORT_MAX_ROWS,
  normalizeGtin,
  parseIlsToAgorot,
  resolveCatalogColumns,
  unitLabelFromDigits,
} from '@stockcounter/shared';
import type {
  CatalogImportColumn,
  CatalogImportInvalidReason,
  CatalogImportResult,
  CatalogImportPreview,
  CatalogImportRowDto,
  ResolvedCatalogColumns,
} from '@stockcounter/shared';
import type { z } from 'zod';
import type { catalogImportCommitSchema } from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { withTransaction } from '../../db/transaction.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';
import { rawCellText, toRawCell } from '../excel/import-parse.js';
import { assertSafeXlsx } from '../excel/zip-guard.js';
import { bumpCatalogVersion } from './suggest.js';

/**
 * Supplier price lists into the catalog (admin only). Two steps, like the count import: PREVIEW (the file is read and every
 * row gets a status; nothing is written) and COMMIT (the chosen rows go into the catalog in batches). A list never
 * touches a count. The preview lives in the server's memory for an hour (nothing is written to disk).
 */

const PREVIEW_TTL_MS = 60 * 60 * 1000;
const MAX_PREVIEWS = 20;
const BATCH = 200;
/** How many leading rows are searched for the header row (a supplier puts a title above the table). */
const HEADER_SEARCH_ROWS = 10;

// --- reading the file -----------------------------------------------------------------------------------------------

interface Cell {
  text: string;
  /** The number a spreadsheet cell held (null for text and for CSV). */
  num: number | null;
}
const EMPTY_CELL: Cell = { text: '', num: null };

interface ParsedRow {
  rowNumber: number;
  barcode: Cell;
  name: Cell;
  unit: Cell;
  price: Cell;
}

function badFile(reason: string): never {
  throw Errors.badRequest('The file could not be read', { code: 'INVALID_FILE', reason });
}

function missingColumns(columns: ResolvedCatalogColumns): never {
  throw Errors.badRequest(`The file is missing required columns: ${columns.missing.join(', ')}`, {
    code: 'MISSING_COLUMNS',
    missing: columns.missing,
    found: Object.keys(columns.positions),
  });
}

/** The header row: the first one (of the first rows) that has both required columns, else the one with the most columns. */
function findHeader(rows: ReadonlyArray<readonly string[]>): { index: number; columns: ResolvedCatalogColumns } | null {
  let best: { index: number; columns: ResolvedCatalogColumns; recognised: number } | null = null;
  for (let index = 0; index < Math.min(rows.length, HEADER_SEARCH_ROWS); index += 1) {
    const columns = resolveCatalogColumns(rows[index] ?? []);
    const recognised = Object.keys(columns.positions).length;
    if (columns.missing.length === 0) return { index, columns };
    if (recognised >= 1 && (!best || recognised > best.recognised)) best = { index, columns, recognised };
  }
  return best;
}

function toParsedRows(grid: ReadonlyArray<readonly Cell[]>, header: { index: number; columns: ResolvedCatalogColumns }): ParsedRow[] {
  const at = (row: readonly Cell[], column: CatalogImportColumn): Cell => {
    const position = header.columns.positions[column];
    return position === undefined ? EMPTY_CELL : (row[position] ?? EMPTY_CELL);
  };
  const out: ParsedRow[] = [];
  for (let r = header.index + 1; r < grid.length; r += 1) {
    const row = grid[r] ?? [];
    const parsed: ParsedRow = { rowNumber: r + 1, barcode: at(row, 'barcode'), name: at(row, 'name'), unit: at(row, 'unit'), price: at(row, 'price') };
    if ([parsed.barcode, parsed.name, parsed.unit, parsed.price].every((cell) => cell.text === '')) continue;
    out.push(parsed);
    if (out.length > CATALOG_IMPORT_MAX_ROWS) {
      throw Errors.badRequest(`The file has more than ${CATALOG_IMPORT_MAX_ROWS} rows`, { code: 'TOO_MANY_ROWS', max: CATALOG_IMPORT_MAX_ROWS });
    }
  }
  return out;
}

/** UTF-8 (with or without a BOM); Excel's "CSV" for Hebrew is Windows-1255, which is tried when the bytes are not UTF-8. */
function decodeCsv(buffer: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(new RegExp(`^${String.fromCharCode(0xfeff)}`), '');
  } catch {
    try {
      return new TextDecoder('windows-1255').decode(buffer);
    } catch {
      return buffer.toString('latin1');
    }
  }
}

/** RFC 4180 with the delimiter (comma, semicolon or tab) taken from the first line. Rows keep their physical position. */
export function parseCsv(text: string): string[][] {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  const delimiter = [',', ';', '\t']
    .map((d) => ({ d, n: firstLine.split(d).length - 1 }))
    .sort((a, b) => b.n - a.n)[0]!.d;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function parseXlsx(buffer: Buffer): Promise<ParsedRow[]> {
  assertSafeXlsx(buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch (error) {
    badFile(error instanceof Error ? error.message : 'unreadable');
  }
  let fallback: { columns: ResolvedCatalogColumns } | null = null;
  for (const sheet of workbook.worksheets) {
    if (sheet.state !== 'visible') continue;
    const grid: Cell[][] = [];
    for (let r = 1; r <= sheet.rowCount; r += 1) {
      const row = sheet.getRow(r);
      const cells: Cell[] = [];
      for (let c = 1; c <= row.cellCount; c += 1) {
        const raw = toRawCell(row.getCell(c).value);
        cells.push({ text: rawCellText(raw), num: raw.kind === 'number' ? raw.value : null });
      }
      grid.push(cells);
    }
    const header = findHeader(grid.slice(0, HEADER_SEARCH_ROWS).map((cells) => cells.map((cell) => cell.text)));
    if (header && header.columns.missing.length === 0) return toParsedRows(grid, header);
    if (header && !fallback) fallback = { columns: header.columns };
  }
  if (fallback) missingColumns(fallback.columns);
  throw Errors.badRequest('No header row with the barcode and name columns was found', { code: 'NO_HEADER', required: ['barcode', 'name'] });
}

function parseCsvFile(buffer: Buffer): ParsedRow[] {
  const grid = parseCsv(decodeCsv(buffer)).map((row) => row.map((text): Cell => ({ text: text.trim(), num: null })));
  const header = findHeader(grid.slice(0, HEADER_SEARCH_ROWS).map((cells) => cells.map((cell) => cell.text)));
  if (!header) throw Errors.badRequest('No header row with the barcode and name columns was found', { code: 'NO_HEADER', required: ['barcode', 'name'] });
  if (header.columns.missing.length > 0) missingColumns(header.columns);
  return toParsedRows(grid, header);
}

/** .xlsx (a zip: starts with "PK") or .csv. The old binary .xls is refused with a clear message. */
export async function parseCatalogFile(buffer: Buffer, fileName: string): Promise<ParsedRow[]> {
  if (buffer.length === 0) badFile('empty');
  if (buffer[0] === 0x50 && buffer[1] === 0x4b) return parseXlsx(buffer);
  if (buffer[0] === 0xd0 && buffer[1] === 0xcf) badFile('old .xls format: save it as .xlsx or .csv');
  if (/\.xlsx?$/i.test(fileName)) badFile('not a valid .xlsx file');
  return parseCsvFile(buffer);
}

// --- checking the rows ------------------------------------------------------------------------------------------------

/** A barcode cell to the catalog key (normalized GTIN), or why it is not one. Excel drops leading zeros of numbers: 7 and 11 digits get one back. */
export function parseBarcodeCell(cell: Cell): { key: string } | { reason: CatalogImportInvalidReason } {
  const text = cell.text.replace(/[\s-]/g, '');
  if (text === '') return { reason: 'MISSING_BARCODE' };
  if (!/^\d+$/.test(text)) return { reason: 'BAD_BARCODE' };
  const candidates = text.length === 7 || text.length === 11 ? [text, `0${text}`] : [text];
  for (const candidate of candidates) {
    const gtin = normalizeGtin(candidate);
    if (gtin !== null) return { key: gtin };
  }
  return { reason: [7, 8, 11, 12, 13, 14].includes(text.length) ? 'BAD_CHECK_DIGIT' : 'BAD_BARCODE' };
}

/** "1/6" (also "1 / 6" and "1\6") gives "1/6"; anything else, including a date Excel made of it, gives null. */
export function parseUnitCell(cell: Cell): string | null {
  const match = /^1\s*[/\\]\s*(\d{1,3})$/.exec(cell.text.trim());
  return match ? unitLabelFromDigits(match[1]!) : null;
}

/** A price cell: empty = none, a number or ₪ text = agorot, anything else (or negative) = invalid. */
export function parsePriceCell(cell: Cell): { agorot: number | null } | { invalid: true } {
  if (cell.text === '') return { agorot: null };
  if (cell.num !== null) {
    const agorot = Math.round(cell.num * 100);
    return cell.num >= 0 && Number.isSafeInteger(agorot) && agorot <= 100_000_000 ? { agorot } : { invalid: true };
  }
  const agorot = parseIlsToAgorot(cell.text);
  return agorot === null ? { invalid: true } : { agorot };
}

interface CheckedRow extends CatalogImportRowDto {
  /** The catalog key (only for rows with a valid barcode). */
  key: string | null;
}

/** Give every row its status. `existingByKey` is what the catalog holds for the keys in the file. */
export function checkRows(
  rows: readonly ParsedRow[],
  existingByKey: ReadonlyMap<string, { name: string; unitLabel: string | null; priceAgorot: number | null }>,
): CheckedRow[] {
  const firstRowOfKey = new Map<string, number>();
  return rows.map((row): CheckedRow => {
    const name = row.name.text.replace(/\s+/g, ' ').trim();
    const unitLabel = parseUnitCell(row.unit);
    const price = parsePriceCell(row.price);
    const base = { rowNumber: row.rowNumber, barcode: row.barcode.text.trim(), name, unitLabel, priceAgorot: 'agorot' in price ? price.agorot : null, key: null };
    const invalid = (reason: CatalogImportInvalidReason): CheckedRow => ({ ...base, status: 'INVALID', reason });

    const barcode = parseBarcodeCell(row.barcode);
    if ('reason' in barcode && barcode.reason === 'MISSING_BARCODE') return invalid('MISSING_BARCODE');
    if (name === '' || name.length > 200) return invalid('MISSING_NAME');
    if ('reason' in barcode) return invalid(barcode.reason);
    if ('invalid' in price) return invalid('BAD_PRICE');

    const key = barcode.key;
    const first = firstRowOfKey.get(key);
    if (first !== undefined) return { ...base, key, barcode: key, status: 'DUPLICATE_IN_FILE', duplicateOf: first };
    firstRowOfKey.set(key, row.rowNumber);
    const existing = existingByKey.get(key);
    return existing
      ? { ...base, key, barcode: key, status: 'EXISTS', existing: { name: existing.name, unitLabel: existing.unitLabel, priceAgorot: existing.priceAgorot } }
      : { ...base, key, barcode: key, status: 'NEW' };
  });
}

// --- previews in memory -------------------------------------------------------------------------------------------------

interface StoredPreview {
  id: string;
  userId: string;
  fileName: string;
  expiresAt: number;
  rows: CheckedRow[];
  committing: boolean;
  result: CatalogImportResult | null;
}

const stores = new WeakMap<AppContext, Map<string, StoredPreview>>();

function storeOf(ctx: AppContext): Map<string, StoredPreview> {
  let store = stores.get(ctx);
  if (!store) {
    store = new Map();
    stores.set(ctx, store);
  }
  const now = ctx.now().getTime();
  for (const [id, preview] of store) if (preview.expiresAt <= now) store.delete(id);
  return store;
}

function loadPreview(ctx: AppContext, actor: Actor, id: string): StoredPreview {
  const preview = storeOf(ctx).get(id);
  if (!preview || preview.userId !== actor.userId) throw Errors.notFound('Import preview (it may have expired: upload the file again)');
  return preview;
}

async function existingFor(ctx: AppContext, keys: readonly string[]) {
  const found = new Map<string, { name: string; unitLabel: string | null; priceAgorot: number | null }>();
  for (let start = 0; start < keys.length; start += 500) {
    const rows = await ctx.prisma.catalogItem.findMany({ where: { barcode: { in: keys.slice(start, start + 500) } }, select: { barcode: true, name: true, unitLabel: true, priceAgorot: true } });
    for (const row of rows) found.set(row.barcode, row);
  }
  return found;
}

function countsOf(rows: readonly CheckedRow[]): CatalogImportPreview['counts'] {
  return {
    new: rows.filter((r) => r.status === 'NEW').length,
    exists: rows.filter((r) => r.status === 'EXISTS').length,
    invalid: rows.filter((r) => r.status === 'INVALID').length,
    duplicate: rows.filter((r) => r.status === 'DUPLICATE_IN_FILE').length,
  };
}

function toPreviewDto(preview: StoredPreview): CatalogImportPreview {
  return {
    id: preview.id,
    fileName: preview.fileName,
    expiresAt: new Date(preview.expiresAt).toISOString(),
    total: preview.rows.length,
    counts: countsOf(preview.rows),
    rows: preview.rows.map(({ key: _key, ...row }) => row),
  };
}

/** Read the file and check every row. Writes NOTHING. */
export async function createPreview(ctx: AppContext, actor: Actor, file: { buffer: Buffer; originalName: string }): Promise<CatalogImportPreview> {
  const parsed = await parseCatalogFile(file.buffer, file.originalName);
  if (parsed.length === 0) throw Errors.badRequest('The file has no rows under the header', { code: 'NO_ROWS' });
  const keys = new Set<string>();
  for (const row of parsed) {
    const barcode = parseBarcodeCell(row.barcode);
    if ('key' in barcode) keys.add(barcode.key);
  }
  const rows = checkRows(parsed, await existingFor(ctx, [...keys]));
  const store = storeOf(ctx);
  while (store.size >= MAX_PREVIEWS) store.delete(store.keys().next().value as string);
  const preview: StoredPreview = {
    id: randomUUID(),
    userId: actor.userId,
    fileName: file.originalName.slice(0, 200),
    expiresAt: ctx.now().getTime() + PREVIEW_TTL_MS,
    rows,
    committing: false,
    result: null,
  };
  store.set(preview.id, preview);
  return toPreviewDto(preview);
}

export function cancelPreview(ctx: AppContext, actor: Actor, id: string): void {
  loadPreview(ctx, actor, id);
  storeOf(ctx).delete(id);
}

/**
 * Put the chosen rows into the catalog, 200 at a time (a short transaction each), then write ONE CATALOG_IMPORT audit event
 * with the totals. NEW rows are added; EXISTS rows are updated or skipped (the request's default, or the row's own choice).
 * An update changes the name and only the unit / price the file actually had. Committing twice returns the first result.
 */
export async function commitImport(ctx: AppContext, actor: Actor, id: string, input: z.output<typeof catalogImportCommitSchema>): Promise<CatalogImportResult> {
  const preview = loadPreview(ctx, actor, id);
  if (preview.result) return { ...preview.result, replayed: true };
  if (preview.committing) throw Errors.conflict('This import is already running');
  preview.committing = true;
  try {
    let added = 0;
    let updated = 0;
    let skipped = 0;
    const work = preview.rows.filter((row) => row.status === 'NEW' || row.status === 'EXISTS');
    skipped += preview.rows.filter((row) => row.status === 'DUPLICATE_IN_FILE').length;
    for (let start = 0; start < work.length; start += BATCH) {
      const batch = work.slice(start, start + BATCH);
      const touched: string[] = [];
      const counts = await withTransaction(ctx.prisma, async (tx) => {
        const now = ctx.now();
        const tally = { added: 0, updated: 0, skipped: 0 };
        for (const row of batch) {
          const key = row.key as string;
          const current = await tx.catalogItem.findUnique({ where: { barcode: key } });
          const choice = row.status === 'EXISTS' ? (input.overrides[String(row.rowNumber)] ?? input.defaultExisting) : current ? 'SKIP' : 'ADD';
          if (!current && choice === 'ADD') {
            await tx.catalogItem.create({
              data: {
                barcode: key,
                name: row.name,
                unitLabel: row.unitLabel,
                priceAgorot: row.priceAgorot,
                internal: false,
                source: 'IMPORT',
                createdAt: now,
                createdById: actor.userId,
                createdByName: actor.displayName,
                updatedAt: now,
                updatedByName: actor.displayName,
              },
            });
            tally.added += 1;
            touched.push(key);
          } else if (current && choice === 'UPDATE') {
            const unitLabel = row.unitLabel ?? current.unitLabel;
            const priceAgorot = row.priceAgorot ?? current.priceAgorot;
            if (current.name === row.name && current.unitLabel === unitLabel && current.priceAgorot === priceAgorot) {
              tally.skipped += 1;
            } else {
              await tx.catalogItem.update({ where: { id: current.id }, data: { name: row.name, unitLabel, priceAgorot, updatedAt: now, updatedByName: actor.displayName } });
              tally.updated += 1;
              touched.push(key);
            }
          } else {
            tally.skipped += 1;
          }
        }
        return tally;
      });
      added += counts.added;
      updated += counts.updated;
      skipped += counts.skipped;
      // The reference copy (LOCAL rows) follows each batch; it runs in the background and never throws.
      bumpCatalogVersion(ctx);
      ctx.reference.learn?.(touched);
    }
    const invalid = preview.rows.filter((row) => row.status === 'INVALID').length;
    const event = await withTransaction(ctx.prisma, (tx) =>
      auditService.record(tx, {
        operationId: newOperationId(),
        actor,
        action: 'CATALOG_IMPORT',
        method: 'IMPORT',
        meta: { fileName: preview.fileName, rows: preview.rows.length, added, updated, skipped, invalid, defaultExisting: input.defaultExisting, overrides: Object.keys(input.overrides).length },
      }),
    );
    preview.result = { added, updated, skipped, invalid, eventId: event.id };
    return preview.result;
  } finally {
    preview.committing = false;
  }
}
