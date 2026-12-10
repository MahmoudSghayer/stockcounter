import { REFERENCE_ATTRIBUTIONS } from '@stockcounter/shared';
import type { ReferenceHit, ReferenceHitSource } from '@stockcounter/shared';
import type { StoredRow } from './store.js';
import { normalizeSearchText, normalizeTokens } from './text.js';

/**
 * Turning stored rows into `ReferenceHit`s, ranking them and removing duplicates.
 * Every hit carries its source, the attribution to show next to it and the `live` flag.
 */

const HEBREW_LETTER = /[א-ת]/u;

/** Tie-break between sources of otherwise equal quality (higher wins). */
const SOURCE_PRIORITY: Record<ReferenceHitSource, number> = {
  LOCAL: 5,
  GS1: 4,
  PRICE_FILE: 3,
  WIZSTORE: 2,
  OPEN_FOOD_FACTS: 1,
  OPEN_PRODUCTS_FACTS: 1,
  OPEN_BEAUTY_FACTS: 1,
  OPEN_PET_FOOD_FACTS: 1,
  UPCITEMDB: 1,
  BARCODE_OF_ISRAEL: 0,
};

/** What the team itself wrote for a barcode beats every outside source, whatever the language or the details. */
const TEAM_BONUS = 100;

export function rowToHit(row: StoredRow): ReferenceHit | null {
  const name = (row.nameHe ?? '').trim() || (row.nameEn ?? '').trim();
  if (name === '') return null;
  const hit: ReferenceHit = {
    gtin: row.gtin,
    source: row.source,
    name,
    attribution: REFERENCE_ATTRIBUTIONS[row.source],
    live: false,
  };
  const brand = (row.brand ?? '').trim() || (row.manufacturer ?? '').trim();
  if (brand !== '') hit.brand = brand;
  const size = (row.sizeText ?? '').trim();
  if (size !== '') hit.sizeText = size;
  if (row.retailPriceAgorot !== null && Number.isInteger(row.retailPriceAgorot) && row.retailPriceAgorot >= 0) {
    hit.retailPriceAgorot = row.retailPriceAgorot;
  }
  const chain = (row.chainName ?? '').trim();
  if (chain !== '') hit.chainName = chain;
  const unit = (row.unitLabel ?? '').trim();
  if (unit !== '') hit.unitLabel = unit;
  return hit;
}

/** How useful a hit is as a suggestion: a Hebrew name first, then completeness, then the source. */
export function hitScore(hit: ReferenceHit): number {
  let score = SOURCE_PRIORITY[hit.source];
  if (hit.source === 'LOCAL') score += TEAM_BONUS;
  if (HEBREW_LETTER.test(hit.name)) score += 10;
  if (hit.brand !== undefined) score += 2;
  if (hit.sizeText !== undefined) score += 2;
  if (hit.retailPriceAgorot !== undefined) score += 1;
  return score;
}

/** Best first; stable for equal scores. */
export function rankHits(hits: readonly ReferenceHit[]): ReferenceHit[] {
  return hits
    .map((hit, index) => ({ hit, index, score: hitScore(hit) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.hit);
}

/**
 * One barcode, several sources: keep every source's hit (each has its own attribution and price),
 * except that a BarcodeOfIsrael record repeating another hit's name is dropped, because the
 * BarcodeOfIsrael community layer is a mirror of Open Food Facts. One hit per source at most.
 */
export function dedupeLookupHits(hits: readonly ReferenceHit[]): ReferenceHit[] {
  const ranked = rankHits(hits);
  const seenSource = new Set<ReferenceHitSource>();
  const nonMirrorNames = new Set<string>();
  const out: ReferenceHit[] = [];
  for (const hit of ranked) {
    if (hit.source === 'BARCODE_OF_ISRAEL') continue; // second pass below
    if (seenSource.has(hit.source)) continue;
    seenSource.add(hit.source);
    nonMirrorNames.add(normalizeSearchText(hit.name));
    out.push(hit);
  }
  for (const hit of ranked) {
    if (hit.source !== 'BARCODE_OF_ISRAEL' || seenSource.has(hit.source)) continue;
    seenSource.add(hit.source);
    if (nonMirrorNames.has(normalizeSearchText(hit.name))) continue; // same record as the Open Food Facts one
    out.push(hit);
  }
  return rankHits(out);
}

/**
 * Order matches that came without a ranking (the world catalogues): most searched words found whole first, then the
 * shortest name (the plain product before the long variants), then the more complete record.
 */
export function rankByWords(hits: readonly ReferenceHit[], tokens: readonly string[]): ReferenceHit[] {
  return hits
    .map((hit, index) => {
      const words = normalizeTokens(`${hit.name} ${hit.brand ?? ''}`);
      const found = new Set(words);
      return { hit, index, whole: tokens.filter((token) => found.has(token)).length, length: words.length, score: hitScore(hit) };
    })
    .sort((a, b) => b.whole - a.whole || a.length - b.length || b.score - a.score || a.index - b.index)
    .map((entry) => entry.hit);
}

/** Search results: a GTIN appears once, as its best-ranked row (callers pass hits in match order). */
export function dedupeByGtin(hits: readonly ReferenceHit[]): ReferenceHit[] {
  const best = new Map<string, { hit: ReferenceHit; index: number }>();
  hits.forEach((hit, index) => {
    const current = best.get(hit.gtin);
    if (current === undefined) {
      best.set(hit.gtin, { hit, index });
    } else if (hitScore(hit) > hitScore(current.hit)) {
      best.set(hit.gtin, { hit, index: current.index }); // keep the position of the first match
    }
  });
  return [...best.values()].sort((a, b) => a.index - b.index).map((entry) => entry.hit);
}
