import { z } from 'zod';
import type { Locale } from './common.js';

/**
 * Money is stored and computed as INTEGER AGOROT (₪35.90 → 3590).
 * Value = quantity × unit price, always in integers - never floats.
 */

/** Highest accepted unit price: ₪1,000,000.00. */
export const MAX_PRICE_AGOROT = 100_000_000;

/** Zod schema for an integer agorot amount (unit price). */
export const agorotSchema = z.number().int().min(0).max(MAX_PRICE_AGOROT);

/** 3590 → "35.90". Negative amounts keep their sign: -150 → "-1.50". */
export function agorotToIlsString(agorot: number): string {
  if (!Number.isSafeInteger(agorot)) {
    throw new RangeError(`agorot must be a safe integer, got ${agorot}`);
  }
  const sign = agorot < 0 ? '-' : '';
  const abs = Math.abs(agorot);
  const shekels = Math.trunc(abs / 100);
  const rest = abs % 100;
  return `${sign}${shekels}.${rest.toString().padStart(2, '0')}`;
}

/**
 * Parse a user-typed ₪ amount into agorot. Accepts "35.9", "35.90", "35,90",
 * "₪35.90", " 1,234.50 " (thousand separators with a 2-digit decimal). Returns
 * `null` for anything invalid, negative, or with more than two decimals.
 */
export function parseIlsToAgorot(input: string): number | null {
  let s = input.trim().replace(/[₪\s]/g, '');
  if (s === '') return null;
  // "1,234.50" → thousand separators; "35,90" → decimal comma.
  if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)) {
    s = s.replace(/,/g, '');
  } else if (/^\d+,\d{1,2}$/.test(s)) {
    s = s.replace(',', '.');
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole = '0', frac = ''] = s.split('.');
  const agorot = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(agorot) || agorot > MAX_PRICE_AGOROT) return null;
  return agorot;
}

/** Line value in agorot: quantity × unit price (both integers). */
export function lineValueAgorot(quantity: number, unitPriceAgorot: number): number {
  const value = quantity * unitPriceAgorot;
  if (!Number.isSafeInteger(value)) {
    throw new RangeError('value exceeds the safe integer range');
  }
  return value;
}

/**
 * Display format using Intl: he → "‏35.90 ₪", en → "₪35.90". The decimal string
 * is passed straight to Intl so there is no float rounding step.
 */
export function formatILS(agorot: number, locale: Locale = 'he'): string {
  const nf = new Intl.NumberFormat(locale === 'he' ? 'he-IL' : 'en-IL', {
    style: 'currency',
    currency: 'ILS',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  // Intl.NumberFormat v3 accepts exact decimal strings; older engines coerce to Number.
  return nf.format(agorotToIlsString(agorot) as unknown as number);
}
