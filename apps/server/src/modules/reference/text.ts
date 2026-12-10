/**
 * Search-text normalization for barcode reference data (Hebrew + English product names).
 *
 * The SAME function normalizes the text that is indexed (importers) and the text that is searched
 * (`searchByName`), so what a user types matches what the files contain:
 *  - niqqud and cantillation marks are stripped, Latin accents are folded (NFKD, combining marks removed);
 *  - quotes, geresh and gershayim disappear (`בע"מ` → `בעמ`, `ג'` → `ג`); other punctuation becomes a space;
 *  - Hebrew final letters are folded (ך→כ ם→מ ן→נ ף→פ ץ→צ);
 *  - units are normalized so `500 גרם`, `500ג'`, `500 gr` and `500g` all become `500 g`
 *    (g, kg, ml, l, pcs); a single-letter unit only counts right after a number;
 *  - everything is lower case with single spaces.
 */

import { phoneticQueryKeys, phoneticTokens, PHONETIC_PREFIX } from '@stockcounter/shared';

const FINAL_LETTERS: Record<string, string> = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };

/** Multi-letter unit words, already folded (final letters) and lower case. */
const UNIT_WORDS: Record<string, string> = {
  // grams
  גרמ: 'g',
  גר: 'g',
  gr: 'g',
  gm: 'g',
  gram: 'g',
  grams: 'g',
  grm: 'g',
  // kilograms
  קילוגרמ: 'kg',
  קילו: 'kg',
  קג: 'kg',
  kg: 'kg',
  kgs: 'kg',
  kilo: 'kg',
  kilogram: 'kg',
  // millilitres
  מיליליטר: 'ml',
  מל: 'ml',
  ml: 'ml',
  mls: 'ml',
  milliliter: 'ml',
  millilitre: 'ml',
  // litres
  ליטר: 'l',
  lt: 'l',
  ltr: 'l',
  lit: 'l',
  liter: 'l',
  litre: 'l',
  liters: 'l',
  litres: 'l',
  // pieces
  יחידות: 'pcs',
  יחידה: 'pcs',
  יח: 'pcs',
  pcs: 'pcs',
  pc: 'pcs',
  pieces: 'pcs',
  piece: 'pcs',
  units: 'pcs',
  unit: 'pcs',
};

/** One-letter units: only after a number (`500 ג`, `1 ל`). */
const SINGLE_LETTER_UNITS: Record<string, string> = { ג: 'g', g: 'g', ל: 'l', l: 'l' };

// maqaf, paseq and sof pasuq separate words; geresh and gershayim are quote-like and removed.
const HEBREW_SEPARATORS = /[־׀׃]/gu;
const QUOTE_LIKE = /["'`´‘’‚“”„‹›«»׳״]/gu;

function foldFinalLetters(text: string): string {
  return text.replace(/[ךםןףץ]/gu, (ch) => FINAL_LETTERS[ch] ?? ch);
}

/** Lower-case, fold and strip: no unit handling (see `normalizeTokens`). */
function baseFold(text: string): string {
  let out = text.replace(HEBREW_SEPARATORS, ' ');
  out = out.normalize('NFKD').replace(/\p{M}/gu, ''); // niqqud, cantillation, Latin accents
  out = out.replace(QUOTE_LIKE, ''); // בע"מ → בעמ, ג' → ג
  out = foldFinalLetters(out).toLowerCase();
  out = out.replace(/(\d),(\d)/g, '$1.$2'); // 1,5 → 1.5
  out = out.replace(/(\d)(?=\p{L})/gu, '$1 '); // 500גרם → 500 גרם, 1.5l → 1.5 l
  out = out.replace(/[^\p{L}\p{N}.]+/gu, ' '); // everything else separates tokens
  out = out.replace(/(?<!\p{N})\.|\.(?!\p{N})/gu, ' '); // a dot only survives inside a number
  return out;
}

function isNumberToken(token: string): boolean {
  return /^\d+(\.\d+)?$/.test(token);
}

/** Normalized tokens (units normalized). */
export function normalizeTokens(text: string): string[] {
  const folded = baseFold(text).split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const token of folded) {
    const previous = out[out.length - 1];
    const unit = UNIT_WORDS[token];
    if (unit !== undefined) {
      out.push(unit);
    } else if (previous !== undefined && isNumberToken(previous) && SINGLE_LETTER_UNITS[token] !== undefined) {
      out.push(SINGLE_LETTER_UNITS[token] ?? token);
    } else {
      out.push(token);
    }
  }
  return out;
}

/** The normalized string used to compare names and to build search queries. */
export function normalizeSearchText(text: string): string {
  return normalizeTokens(text).join(' ');
}

/** Everything searchable about one reference row, normalized (names in both languages, brand, manufacturer, size). */
export function buildSearchText(parts: {
  nameHe?: string | null;
  nameEn?: string | null;
  brand?: string | null;
  manufacturer?: string | null;
  sizeText?: string | null;
}): string {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const part of [parts.nameHe, parts.nameEn, parts.brand, parts.manufacturer, parts.sizeText]) {
    if (!part) continue;
    for (const token of normalizeTokens(part)) {
      if (seen.has(token)) continue;
      seen.add(token);
      tokens.push(token);
    }
  }
  return tokens.join(' ');
}

/**
 * What goes into the search index: the normalized text of `buildSearchText` plus the cross-script "sounds like" tokens
 * (`zq<key>`, see `phoneticTokens`) of the names and the brand, so "rambo", "ראמבו" and "رامبو" find the same row.
 */
export function buildIndexedText(parts: {
  nameHe?: string | null;
  nameEn?: string | null;
  brand?: string | null;
  manufacturer?: string | null;
  sizeText?: string | null;
}): string {
  const base = buildSearchText(parts);
  const tokens = phoneticTokens([parts.nameHe, parts.nameEn, parts.brand, parts.manufacturer].filter(Boolean).join(' '));
  return tokens.length === 0 ? base : `${base} ${tokens.join(' ')}`.trim();
}

/**
 * FTS5 MATCH expression for a user query: every token must match, the last one as a prefix
 * (search-as-you-type). `mode: 'any'` loosens it to "any token" for a second, fuzzier pass.
 * Returns null when the text has no usable token.
 */
export function buildFtsQuery(text: string, mode: 'all' | 'any' = 'all'): string | null {
  const tokens = normalizeTokens(text)
    .map((token) => token.replace(/"/g, ''))
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return null;
  const parts = tokens.map((token, index) => {
    const isLast = index === tokens.length - 1;
    // The last token is always a prefix match; in 'any' mode every token of 3+ characters is.
    const prefix = isLast || (mode === 'any' && token.length >= 3);
    return `"${token}"${prefix ? '*' : ''}`;
  });
  return parts.join(mode === 'all' ? ' AND ' : ' OR ');
}

/**
 * FTS5 MATCH expression for the "sounds like" search: every typed word's key must start some word's key of the row.
 * Null when the text has no key of two letters or more (a very short text would match half the table).
 */
export function buildPhoneticQuery(text: string): string | null {
  const keys = phoneticQueryKeys(text);
  if (keys.length === 0) return null;
  return keys.map((key) => `"${PHONETIC_PREFIX}${key}"*`).join(' AND ');
}
