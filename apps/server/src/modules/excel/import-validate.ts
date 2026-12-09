import { MAX_QUANTITY, MAX_UNITS_PER_SCAN, normalizeGtin, parseIlsToAgorot } from '@stockcounter/shared';
import type {
  ImportCounts,
  ImportExistingProduct,
  ImportReason,
  ImportReasonCode,
  ImportRowDto,
  ImportRowStatus,
} from '@stockcounter/shared';
import { rawCellText } from './import-parse.js';
import type { RawCell, RawImportRow } from './import-parse.js';

/**
 * Row validation of an Excel import. Pure functions (no database): the service hands in an index of the barcodes
 * that already exist in the ACTIVE session, and gets one `ImportRowDto` per spreadsheet row back.
 */

const PRODUCT_NAME_MAX = 200;

/** How existing barcodes are compared with the file's: by canonical GTIN when it is one, else exactly. */
export function barcodeKey(barcode: string): string {
  return normalizeGtin(barcode) ?? barcode;
}

export interface ExistingBarcodeEntry {
  /** 1 = the product's own barcode, N>1 = a linked pack. */
  unitsPerScan: number;
  product: ImportExistingProduct;
}
export type ExistingIndex = ReadonlyMap<string, ExistingBarcodeEntry>;

export function buildExistingIndex(
  links: ReadonlyArray<{
    barcode: string;
    unitsPerScan: number;
    product: { id: string; primaryBarcode: string; name: string; unitPriceAgorot: number; quantity: number; version: number };
  }>,
): Map<string, ExistingBarcodeEntry> {
  const index = new Map<string, ExistingBarcodeEntry>();
  for (const link of links) {
    const key = barcodeKey(link.barcode);
    const entry: ExistingBarcodeEntry = {
      unitsPerScan: link.unitsPerScan,
      product: {
        productId: link.product.id,
        primaryBarcode: link.product.primaryBarcode,
        name: link.product.name,
        unitPriceAgorot: link.product.unitPriceAgorot,
        quantity: link.product.quantity,
        version: link.product.version,
      },
    };
    const known = index.get(key);
    // The product's own barcode wins over a pack link when two spellings of one GTIN collide.
    if (!known || (known.unitsPerScan > 1 && link.unitsPerScan === 1)) index.set(key, entry);
  }
  return index;
}

function reason(code: ImportReasonCode, message: string, params?: Record<string, string | number>): ImportReason {
  return params ? { code, message, params } : { code, message };
}

// --- cells ----------------------------------------------------------------------------------------------------

interface BarcodeResult {
  raw: string;
  gtin: string | null;
  problem: ImportReason | null;
  warning: ImportReason | null;
}

/**
 * Excel drops leading zeros of a barcode typed as a NUMBER (a 12-digit UPC-A that starts with 0 becomes 11 digits,
 * an EAN-8 that starts with 0 becomes 7). When the digits are invalid as typed but become a valid GTIN after
 * ONE leading zero, the zero is restored and the row carries a warning, so the user sees what was assumed.
 */
function restoreLeadingZero(digits: string): string | null {
  if (digits.length !== 7 && digits.length !== 11 && digits.length !== 13) return null;
  const padded = `0${digits}`;
  return normalizeGtin(padded) === null ? null : padded;
}

export function parseBarcodeCell(cell: RawCell | undefined, invalidCode: 'INVALID_BARCODE' | 'INVALID_PACK_BARCODE'): BarcodeResult {
  const raw = rawCellText(cell);
  const fail = (message: string, params?: Record<string, string | number>): BarcodeResult => ({
    raw,
    gtin: null,
    problem: reason(invalidCode, message, params),
    warning: null,
  });
  if (!cell || cell.kind === 'empty') return { raw: '', gtin: null, problem: null, warning: null };

  let digits: string;
  if (cell.kind === 'number') {
    if (!Number.isInteger(cell.value) || cell.value <= 0 || cell.value >= 1e15) {
      return fail(`"${raw}" is not a barcode (digits only, no decimals)`, { value: raw });
    }
    digits = String(cell.value);
  } else {
    digits = cell.value.replace(/[\s-]/g, '');
    if (/^\d+(\.\d+)?e\+?\d+$/i.test(digits)) {
      return fail(`"${raw}" looks like scientific notation: format the barcode column as Text in Excel`, { value: raw });
    }
    if (!/^\d+$/.test(digits)) return fail(`"${raw}" is not a barcode: it must contain digits only`, { value: raw });
  }

  const gtin = normalizeGtin(digits);
  if (gtin !== null) return { raw, gtin, problem: null, warning: null };

  const padded = restoreLeadingZero(digits);
  if (padded !== null) {
    return {
      raw,
      gtin: normalizeGtin(padded),
      problem: null,
      warning: reason('LEADING_ZEROS_RESTORED', `Excel removed a leading zero: ${digits} was read as ${padded}`, { from: digits, to: padded }),
    };
  }
  if (![8, 12, 13, 14].includes(digits.length)) {
    return fail(`"${raw}" has ${digits.length} digits: a barcode has 8, 12, 13 or 14 digits`, { value: raw, digits: digits.length });
  }
  return fail(`"${raw}" has an invalid check digit`, { value: raw });
}

function parseName(cell: RawCell | undefined): { name: string; problem: ImportReason | null } {
  const text = rawCellText(cell)
    // eslint-disable-next-line no-control-regex -- control characters must never end up in a product name
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return { name: '', problem: reason('MISSING_NAME', 'The product name is missing') };
  if (text.length > PRODUCT_NAME_MAX) {
    return { name: text, problem: reason('NAME_TOO_LONG', `The name has ${text.length} characters (the limit is ${PRODUCT_NAME_MAX})`, { length: text.length, max: PRODUCT_NAME_MAX }) };
  }
  return { name: text, problem: null };
}

/** A numeric cell, rounded to 6 decimals so formula noise like 35.900000000000006 is not read as a 15-decimal price. */
function cleanNumber(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function parsePrice(cell: RawCell | undefined): { agorot: number | null; problem: ImportReason | null } {
  if (!cell || cell.kind === 'empty') return { agorot: null, problem: reason('MISSING_PRICE', 'The unit price is missing') };
  const raw = rawCellText(cell);
  const bad = (): { agorot: null; problem: ImportReason } => ({
    agorot: null,
    problem: reason('INVALID_PRICE', `"${raw}" is not a valid price: use a ₪ amount with at most 2 decimals, not negative`, { value: raw }),
  });
  let text: string;
  if (cell.kind === 'number') {
    if (cell.value < 0) return bad();
    text = String(cleanNumber(cell.value));
    if (/e/i.test(text)) return bad();
  } else {
    text = cell.value;
  }
  const agorot = parseIlsToAgorot(text);
  return agorot === null ? bad() : { agorot, problem: null };
}

function parseWholeNumber(
  cell: RawCell | undefined,
): { value: number | null; kind: 'empty' | 'ok' | 'bad' } {
  if (!cell || cell.kind === 'empty') return { value: null, kind: 'empty' };
  if (cell.kind === 'number') {
    const n = cleanNumber(cell.value);
    return Number.isInteger(n) && n >= 0 ? { value: n, kind: 'ok' } : { value: null, kind: 'bad' };
  }
  const compact = cell.value.replace(/\s/g, '');
  if (/^\d+$/.test(compact)) return { value: Number(compact), kind: 'ok' };
  if (/^\d{1,3}(,\d{3})+$/.test(compact)) return { value: Number(compact.replace(/,/g, '')), kind: 'ok' };
  return { value: null, kind: 'bad' };
}

function parseQuantity(cell: RawCell | undefined): { quantity: number | null; problem: ImportReason | null } {
  const parsed = parseWholeNumber(cell);
  if (parsed.kind === 'empty') return { quantity: null, problem: reason('MISSING_QUANTITY', 'The quantity is missing') };
  const raw = rawCellText(cell);
  if (parsed.kind === 'bad' || parsed.value === null) {
    return { quantity: null, problem: reason('INVALID_QUANTITY', `"${raw}" is not a valid quantity: use a whole number, 0 or more`, { value: raw }) };
  }
  if (parsed.value > MAX_QUANTITY) {
    return { quantity: null, problem: reason('QUANTITY_TOO_LARGE', `The quantity ${parsed.value} is above the limit of ${MAX_QUANTITY}`, { value: parsed.value, max: MAX_QUANTITY }) };
  }
  return { quantity: parsed.value, problem: null };
}

function parseUnitsPerPack(cell: RawCell | undefined): { units: number | null; empty: boolean; problem: ImportReason | null } {
  const parsed = parseWholeNumber(cell);
  if (parsed.kind === 'empty') return { units: null, empty: true, problem: null };
  const raw = rawCellText(cell);
  if (parsed.kind === 'bad' || parsed.value === null || parsed.value < 2 || parsed.value > MAX_UNITS_PER_SCAN) {
    return {
      units: null,
      empty: false,
      problem: reason('INVALID_UNITS_PER_PACK', `"${raw}" is not valid: units per pack must be a whole number from 2 to ${MAX_UNITS_PER_SCAN}`, { value: raw, max: MAX_UNITS_PER_SCAN }),
    };
  }
  return { units: parsed.value, empty: false, problem: null };
}

// --- rows -----------------------------------------------------------------------------------------------------

interface Claim {
  row: number;
  role: 'PRIMARY' | 'PACK';
}

/**
 * Validate every row. Rows are judged in file order, and the FIRST row that uses a barcode owns it: a later row with
 * the same barcode is `DUPLICATE_IN_FILE`; a later row that uses a barcode an earlier row claimed in another role (its
 * pack barcode, or as a product) is `INVALID` with `BARCODE_CONFLICT_IN_FILE`.
 */
export function validateImportRows(rows: readonly RawImportRow[], existing: ExistingIndex): ImportRowDto[] {
  const claims = new Map<string, Claim>();
  const out: ImportRowDto[] = [];

  for (const row of rows) {
    const reasons: ImportReason[] = [];
    const warnings: ImportReason[] = [];

    // --- barcode
    const barcode = parseBarcodeCell(row.cells.barcode, 'INVALID_BARCODE');
    if (barcode.raw === '') reasons.push(reason('MISSING_BARCODE', 'The barcode is missing'));
    else if (barcode.problem) reasons.push(barcode.problem);
    if (barcode.warning) warnings.push(barcode.warning);

    // --- the other required cells
    const { name, problem: nameProblem } = parseName(row.cells.name);
    if (nameProblem) reasons.push(nameProblem);
    const { agorot, problem: priceProblem } = parsePrice(row.cells.unitPrice);
    if (priceProblem) reasons.push(priceProblem);
    const { quantity, problem: quantityProblem } = parseQuantity(row.cells.quantity);
    if (quantityProblem) reasons.push(quantityProblem);

    // --- the optional pack columns (both or neither)
    const packBarcode = parseBarcodeCell(row.cells.packBarcode, 'INVALID_PACK_BARCODE');
    const units = parseUnitsPerPack(row.cells.unitsPerPack);
    const packGiven = packBarcode.raw !== '';
    if (packBarcode.problem) reasons.push(packBarcode.problem);
    if (packBarcode.warning) warnings.push(packBarcode.warning);
    if (units.problem) reasons.push(units.problem);
    if (packGiven && units.empty) {
      reasons.push(reason('PACK_INCOMPLETE', 'A pack barcode needs "Units per Pack" (2 or more)'));
    } else if (!packGiven && !units.empty && !units.problem) {
      reasons.push(reason('PACK_INCOMPLETE', '"Units per Pack" needs a pack barcode'));
    }
    const packGtin = packBarcode.gtin;
    const unitsPerPack = units.units;

    // --- who owns the barcode
    let duplicateOfRow: number | null = null;
    let existingEntry: ExistingBarcodeEntry | undefined;
    if (barcode.gtin !== null) {
      const claim = claims.get(barcode.gtin);
      if (claim?.role === 'PRIMARY') {
        duplicateOfRow = claim.row;
        reasons.push(reason('DUPLICATE_IN_FILE', `The same barcode is already in row ${claim.row}`, { row: claim.row }));
      } else if (claim) {
        reasons.push(reason('BARCODE_CONFLICT_IN_FILE', `This barcode is the pack barcode of row ${claim.row}`, { row: claim.row }));
      } else {
        claims.set(barcode.gtin, { row: row.rowNumber, role: 'PRIMARY' });
        existingEntry = existing.get(barcode.gtin);
        if (existingEntry && existingEntry.unitsPerScan > 1) {
          reasons.push(
            reason('BARCODE_IS_PACK_LINK', `This barcode is already linked as a pack of ${existingEntry.unitsPerScan} units of "${existingEntry.product.name}"`, {
              name: existingEntry.product.name,
              units: existingEntry.unitsPerScan,
            }),
          );
          existingEntry = undefined;
        }
      }
    }

    // --- who owns the pack barcode
    if (packGtin !== null && unitsPerPack !== null) {
      if (packGtin === barcode.gtin) {
        reasons.push(reason('PACK_SAME_AS_BARCODE', 'The pack barcode is the same as the product barcode'));
      } else {
        const claim = claims.get(packGtin);
        const taken = existing.get(packGtin);
        if (claim) {
          reasons.push(reason('BARCODE_CONFLICT_IN_FILE', `The pack barcode is also used in row ${claim.row}`, { row: claim.row }));
        } else if (taken && existingEntry && taken.product.productId === existingEntry.product.productId && taken.unitsPerScan === unitsPerPack) {
          warnings.push(reason('PACK_LINK_ALREADY_EXISTS', 'This pack barcode is already linked to the product'));
        } else if (taken) {
          reasons.push(
            reason('PACK_BARCODE_TAKEN', `The pack barcode already belongs to "${taken.product.name}" in this session`, { name: taken.product.name }),
          );
        } else {
          claims.set(packGtin, { row: row.rowNumber, role: 'PACK' });
        }
      }
    }

    let status: ImportRowStatus;
    if (duplicateOfRow !== null) status = 'DUPLICATE_IN_FILE';
    else if (reasons.length > 0) status = 'INVALID';
    else if (existingEntry) status = 'EXISTS';
    else status = 'VALID';

    out.push({
      rowNumber: row.rowNumber,
      status,
      reasons,
      warnings,
      rawBarcode: barcode.raw,
      barcode: barcode.gtin,
      name,
      unitPriceAgorot: agorot,
      quantity,
      packBarcode: packGtin,
      unitsPerPack,
      duplicateOfRow,
      existing: status === 'EXISTS' && existingEntry ? existingEntry.product : null,
    });
  }
  return out;
}

export function computeImportCounts(rows: readonly ImportRowDto[]): ImportCounts {
  const counts: ImportCounts = { total: rows.length, valid: 0, invalid: 0, duplicateInFile: 0, exists: 0, withPackLink: 0 };
  for (const row of rows) {
    if (row.status === 'VALID') counts.valid += 1;
    else if (row.status === 'INVALID') counts.invalid += 1;
    else if (row.status === 'DUPLICATE_IN_FILE') counts.duplicateInFile += 1;
    else counts.exists += 1;
    const importable = row.status === 'VALID' || row.status === 'EXISTS';
    if (importable && row.packBarcode !== null && row.unitsPerPack !== null && !row.warnings.some((w) => w.code === 'PACK_LINK_ALREADY_EXISTS')) {
      counts.withPackLink += 1;
    }
  }
  return counts;
}
