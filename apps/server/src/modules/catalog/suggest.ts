import { catalogKey, phoneticKeys, phoneticQueryKeys, soundsLike } from '@stockcounter/shared';
import type { NameSuggestResponse, NameSuggestion, NameSuggestionMatch, NameSuggestionSource } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { normalizeTokens } from '../reference/text.js';

/**
 * Name suggestions for the new-product form: what the person types, in ANY of Hebrew, Arabic or Latin letters, finds the
 * same products ("rambo" = "ראמבו" = "רמבו" = "رامبو" all find "Rambo chips").
 *
 * Three places are searched, best first: the shop's own catalog, the names used in the shop's earlier counts, then the
 * reference data (price files, Open Food Facts, ...; its index also holds the "sounds like" tokens, see `reference/text.ts`).
 * The catalog and the earlier counts are small, so they are matched in memory (and kept in a short-lived cache); the reference
 * data has millions of rows, so only its FTS index is asked, for a handful of rows.
 *
 * Order: a source boost (catalog +30, earlier counts +20, reference +0) on top of how the text matched: the exact name, a name
 * that starts with it, every typed word starting a word of the name, the text inside the name, and last the SAME SOUND in a
 * different spelling. So spelling in the same script always beats the sound-alike.
 */

const MATCH_SCORE: Record<NameSuggestionMatch, number> = { EXACT: 100, PREFIX: 80, WORDS: 65, CONTAINS: 50, SOUND: 35 };
const SOURCE_BOOST: Record<NameSuggestionSource, number> = { CATALOG: 30, COUNT: 20, REFERENCE: 0 };
/** A reference hit whose NAME matches neither way (the index matched its brand or size) still counts, low. */
const UNMATCHED_SCORE = 20;
/** How long the in-memory lists are reused before they are read again (a catalog change drops them at once). */
const CACHE_MS = 30_000;
/** Earlier-count names read at most (newest first). */
const COUNT_NAMES_MAX = 60_000;

interface Entry {
  source: 'CATALOG' | 'COUNT';
  name: string;
  barcode: string | null;
  unitLabel: string | null;
  priceAgorot: number | null;
  /** normalized tokens of the name (same normalization as the reference search) */
  tokens: string[];
  joined: string;
  keys: string[];
}

interface Cache {
  at: number;
  /** the catalog version this was read at: an edit bumps it, so the change shows up at once */
  version: number;
  entries: Entry[];
}

const caches = new WeakMap<object, Cache>();
const versions = new WeakMap<object, number>();

/** Called after every committed catalog change (add, edit, delete, import): the next suggestion reads the lists again. */
export function bumpCatalogVersion(ctx: Pick<AppContext, 'prisma'>): void {
  versions.set(ctx.prisma, (versions.get(ctx.prisma) ?? 0) + 1);
}

function entryOf(source: 'CATALOG' | 'COUNT', name: string, barcode: string | null, unitLabel: string | null, priceAgorot: number | null): Entry {
  const tokens = normalizeTokens(name);
  return { source, name, barcode, unitLabel, priceAgorot, tokens, joined: tokens.join(' '), keys: phoneticKeys(name) };
}

async function loadEntries(ctx: AppContext): Promise<Entry[]> {
  const version = versions.get(ctx.prisma) ?? 0;
  const now = Date.now();
  const cached = caches.get(ctx.prisma);
  if (cached && cached.version === version && now - cached.at < CACHE_MS) return cached.entries;

  const catalog = await ctx.prisma.catalogItem.findMany({ select: { barcode: true, name: true, unitLabel: true, priceAgorot: true } });
  const seen = new Set(catalog.map((row) => row.barcode));
  const entries = catalog.map((row) => entryOf('CATALOG', row.name, row.barcode, row.unitLabel, row.priceAgorot));

  const products = await ctx.prisma.product.findMany({
    select: { primaryBarcode: true, name: true, unitLabel: true, unitPriceAgorot: true },
    orderBy: { updatedAt: 'desc' },
    take: COUNT_NAMES_MAX,
  });
  for (const row of products) {
    const key = catalogKey(row.primaryBarcode);
    if (seen.has(key) || seen.has(row.primaryBarcode)) continue; // the newest spelling of a barcode wins; the catalog wins over counts
    seen.add(key);
    entries.push(entryOf('COUNT', row.name, row.primaryBarcode, row.unitLabel, row.unitPriceAgorot > 0 ? row.unitPriceAgorot : null));
  }
  caches.set(ctx.prisma, { at: now, version, entries });
  return entries;
}

interface Typed {
  tokens: string[];
  joined: string;
  keys: string[];
}

function typedOf(text: string): Typed {
  const tokens = normalizeTokens(text);
  return { tokens, joined: tokens.join(' '), keys: phoneticQueryKeys(text) };
}

/** How the typed text matches a name; null when it does not. */
export function matchKind(typed: Typed, name: { tokens: string[]; joined: string; keys: string[] }): NameSuggestionMatch | null {
  if (typed.tokens.length > 0 && name.tokens.length > 0) {
    if (typed.joined === name.joined) return 'EXACT';
    if (name.joined.startsWith(typed.joined)) return 'PREFIX';
    if (typed.tokens.every((token) => name.tokens.some((candidate) => candidate.startsWith(token)))) return 'WORDS';
    if (typed.joined.length >= 3 && name.joined.includes(typed.joined)) return 'CONTAINS';
  }
  if (soundsLike(typed.keys, name.keys)) return 'SOUND';
  return null;
}

interface Candidate {
  suggestion: NameSuggestion;
  score: number;
}

function score(source: NameSuggestionSource, match: NameSuggestionMatch | null): number {
  return SOURCE_BOOST[source] + (match === null ? UNMATCHED_SCORE : MATCH_SCORE[match]);
}

export async function suggestNames(ctx: AppContext, text: string, limit: number): Promise<NameSuggestResponse> {
  const typed = typedOf(text);
  if (typed.tokens.length === 0 && typed.keys.length === 0) return { suggestions: [] };
  const candidates: Candidate[] = [];
  const seenBarcodes = new Set<string>();
  const seenNames = new Set<string>();
  const add = (suggestion: NameSuggestion, match: NameSuggestionMatch | null): void => {
    const nameKey = `${suggestion.source}:${suggestion.name.trim().toLowerCase()}:${suggestion.barcode ?? ''}`;
    if (seenNames.has(nameKey)) return;
    if (suggestion.barcode !== null) {
      const key = catalogKey(suggestion.barcode);
      if (seenBarcodes.has(key)) return;
      seenBarcodes.add(key);
    }
    seenNames.add(nameKey);
    candidates.push({ suggestion, score: score(suggestion.source, match) });
  };

  // 1. the shop's own lists, in memory
  for (const entry of await loadEntries(ctx)) {
    const match = matchKind(typed, entry);
    if (match === null) continue;
    add({ source: entry.source, match, name: entry.name, barcode: entry.barcode, unitLabel: entry.unitLabel, priceAgorot: entry.priceAgorot }, match);
  }

  // 2. the reference data: its text index and, for other spellings, its "sounds like" tokens
  const reference = ctx.reference;
  const [byText, bySound] = await Promise.all([
    reference.searchByName(text, limit).catch(() => []),
    reference.searchByPhonetic ? reference.searchByPhonetic(text, limit).catch(() => []) : Promise.resolve([]),
  ]);
  for (const hit of [...byText, ...bySound]) {
    const nameParts = { tokens: normalizeTokens(hit.name), joined: '', keys: phoneticKeys(hit.name) };
    nameParts.joined = nameParts.tokens.join(' ');
    const match = matchKind(typed, nameParts);
    // a LOCAL row is the shop's own earlier work (a catalog mirror or learned from a count); it is shown as such
    const source: NameSuggestionSource = hit.source === 'LOCAL' ? 'COUNT' : 'REFERENCE';
    add(
      {
        source,
        match: match ?? 'CONTAINS',
        name: hit.name,
        barcode: hit.gtin,
        unitLabel: hit.unitLabel ?? null,
        priceAgorot: hit.retailPriceAgorot ?? null,
        ...(source === 'REFERENCE' ? { referenceSource: hit.source } : {}),
      },
      match,
    );
  }

  candidates.sort((a, b) => b.score - a.score || a.suggestion.name.length - b.suggestion.name.length || a.suggestion.name.localeCompare(b.suggestion.name));
  return { suggestions: candidates.slice(0, limit).map((candidate) => candidate.suggestion) };
}
