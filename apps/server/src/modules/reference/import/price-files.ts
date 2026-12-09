import { normalizeGtin } from '@stockcounter/shared';
import type { ReferenceRecord } from '../store.js';
import type { XmlRecord } from './xml-items.js';

/**
 * Turning price-transparency items into reference rows.
 *
 * One row per GTIN for the PRICE_FILE source: the longest name seen (several chains cut names at 20-30
 * characters), the manufacturer and size when the files give them, the MEDIAN shelf price across the
 * files read, and the chain that had the LOWEST price. The price is only ever a hint.
 */

export interface PriceItem {
  gtin: string;
  name: string;
  manufacturer?: string;
  sizeText?: string;
  priceAgorot?: number;
  updatedAt?: Date;
}

const HEBREW_LETTER = /[א-ת]/u;
const MAX_PRICE_AGOROT = 500_000; // ₪5,000: above that it is a data error for a supermarket shelf price
const MAX_PRICES_PER_GTIN = 200;

/** Case-insensitive view of a record (chains disagree on `ItemName` / `ItemNm` / `itemname`). */
function lowerKeys(raw: XmlRecord): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) out[key.toLowerCase()] = value;
  return out;
}

function pick(record: Record<string, string>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]?.trim();
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

/**
 * A GS1 check digit does not make a number a product barcode: about one internal shop code in ten passes
 * it. Drop the ranges that are never retail product barcodes: EAN prefixes 2xx (in-store / restricted use,
 * e.g. weighed goods), UPC number systems 2, 4 and 5 (random weight, in-store, coupons) and the coupon /
 * refund prefixes 98x-99x.
 */
export function isLikelyProductGtin(gtin: string): boolean {
  if (gtin.length === 14) return gtin[0] !== '9' && gtin[1] !== '2'; // indicator 9 = variable measure; digits 2-4 are the EAN prefix
  if (gtin.startsWith('2')) return false;
  if (gtin.startsWith('02') || gtin.startsWith('04') || gtin.startsWith('05')) return false;
  if (gtin.startsWith('98') || gtin.startsWith('99')) return false;
  return true;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

function sizeFrom(record: Record<string, string>): string | undefined {
  const quantity = Number.parseFloat(pick(record, 'quantity') ?? '');
  const unit = pick(record, 'unitqty');
  if (!Number.isFinite(quantity) || quantity <= 0 || unit === undefined) return undefined;
  if (/^(יחידה|יחידות|יח'?|unit|units)$/i.test(unit) && quantity <= 1) return undefined; // "1 unit" says nothing
  return `${formatNumber(quantity)} ${unit}`;
}

function parseDate(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** One `<Item>` → a priced product, or null (not a product barcode, no name, sold by weight, malformed). */
export function parsePriceItem(raw: XmlRecord): PriceItem | null {
  const record = lowerKeys(raw);
  const code = pick(record, 'itemcode', 'item_code', 'barcode');
  if (code === undefined) return null;
  const gtin = normalizeGtin(code);
  if (gtin === null || !isLikelyProductGtin(gtin)) return null;
  if (pick(record, 'bisweighted') === '1') return null; // priced per kg: no shelf-price hint for a unit

  const name = (pick(record, 'itemname', 'itemnm', 'itemdesc', 'manufactureitemdescription') ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (name.length < 2 || /^[\d\s.,-]+$/.test(name)) return null;

  const item: PriceItem = { gtin, name };
  const manufacturer = pick(record, 'manufacturename', 'manufacturername', 'manufacturer');
  if (manufacturer !== undefined) item.manufacturer = manufacturer;
  const sizeText = sizeFrom(record);
  if (sizeText !== undefined) item.sizeText = sizeText;
  const price = Number.parseFloat(pick(record, 'itemprice', 'price') ?? '');
  if (Number.isFinite(price) && price > 0) {
    const agorot = Math.round(price * 100);
    if (agorot <= MAX_PRICE_AGOROT) item.priceAgorot = agorot;
  }
  const updatedAt = parseDate(pick(record, 'priceupdatetime', 'priceupdatedate'));
  if (updatedAt !== undefined) item.updatedAt = updatedAt;
  return item;
}

interface Accumulator {
  name: string;
  manufacturer: string | undefined;
  sizeText: string | undefined;
  prices: Array<{ agorot: number; chain: string }>;
  updatedAt: Date | undefined;
}

function median(sorted: number[]): number {
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  if (sorted.length % 2 === 1) return upper;
  return Math.round((((sorted[middle - 1] ?? upper) + upper)) / 2);
}

export class PriceAggregator {
  private readonly byGtin = new Map<string, Accumulator>();

  add(chainName: string, item: PriceItem): void {
    let acc = this.byGtin.get(item.gtin);
    if (acc === undefined) {
      acc = { name: item.name, manufacturer: undefined, sizeText: undefined, prices: [], updatedAt: undefined };
      this.byGtin.set(item.gtin, acc);
    }
    if (item.name.length > acc.name.length) acc.name = item.name; // chains truncate names: keep the fullest
    acc.manufacturer ??= item.manufacturer;
    acc.sizeText ??= item.sizeText;
    if (item.priceAgorot !== undefined && acc.prices.length < MAX_PRICES_PER_GTIN) {
      acc.prices.push({ agorot: item.priceAgorot, chain: chainName });
    }
    if (item.updatedAt !== undefined && (acc.updatedAt === undefined || item.updatedAt > acc.updatedAt)) {
      acc.updatedAt = item.updatedAt;
    }
  }

  get size(): number {
    return this.byGtin.size;
  }

  /** One row per GTIN. `fallbackDate` stands in when no item carried an update time. */
  toRecords(fallbackDate: Date): ReferenceRecord[] {
    const records: ReferenceRecord[] = [];
    for (const [gtin, acc] of this.byGtin) {
      const record: ReferenceRecord = {
        gtin,
        manufacturer: acc.manufacturer ?? null,
        sizeText: acc.sizeText ?? null,
        sourceUpdatedAt: acc.updatedAt ?? fallbackDate,
      };
      if (HEBREW_LETTER.test(acc.name)) record.nameHe = acc.name;
      else record.nameEn = acc.name;
      if (acc.prices.length > 0) {
        const sorted = acc.prices.map((p) => p.agorot).sort((a, b) => a - b);
        record.retailPriceAgorot = median(sorted);
        const lowest = acc.prices.reduce((best, p) => (p.agorot < best.agorot ? p : best));
        record.chainName = lowest.chain;
      }
      records.push(record);
    }
    return records;
  }
}
