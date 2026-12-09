import { z } from 'zod';
import type { ReferenceHit } from './reference.js';

/**
 * OWNED BY WAVE 2 / SESSION A (Scanner + AI): AI recognition contract (`POST /api/ai/recognize`,
 * `GET /api/ai/status`), the model's JSON shape, and the name-matching helpers shared by the server
 * (reference enrichment), the web app (composing a product name) and the benchmark script.
 */

/** Photos are downsized in the browser to this long edge before upload. */
export const AI_IMAGE_MAX_EDGE_PX = 1024;
/** Hard cap on an uploaded photo (the browser sends ~150-400 KB). */
export const AI_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Image types the server accepts (checked by declared type AND by the file's magic bytes). */
export const AI_ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

/** HIGH = accepted but editable, LOW = confirm or correct, FAIL = type it manually. */
export const AI_LEVELS = ['HIGH', 'LOW', 'FAIL'] as const;
export type AiLevel = (typeof AI_LEVELS)[number];

export const AI_FAIL_REASONS = [
  /** `ai.enabled` is off. */
  'DISABLED',
  /** Ollama is not reachable (not installed, not running, wrong URL). */
  'UNAVAILABLE',
  /** Ollama answers but the configured model is not pulled. */
  'MODEL_MISSING',
  /** The model is being loaded into the GPU (the first time takes minutes): nothing was sent, try again shortly. */
  'WARMING_UP',
  /** No answer within `ai.timeoutMs`. */
  'TIMEOUT',
  /** The answer was not the JSON we asked for. */
  'INVALID_RESPONSE',
  /** A valid answer, but no usable product name or a score below the low threshold. */
  'LOW_QUALITY',
] as const;
export type AiFailReason = (typeof AI_FAIL_REASONS)[number];

/** What the model returns (after tolerant parsing: see `parseModelOutput`). */
export interface AiSuggestion {
  name: string;
  brand: string;
  type: string;
  size: string;
  /** All the text the model could read on the package, joined with " | ". */
  visibleText: string;
  /** The model's own 0..1 rating of its name. Never trusted alone. */
  selfConfidence: number;
}

/** JSON Schema handed to Ollama's `format` field (structured output). */
export const AI_RESPONSE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Product name exactly as printed on the front, in its original language' },
    brand: { type: 'string', description: 'Brand / manufacturer, or an empty string' },
    type: { type: 'string', description: 'Kind of product, e.g. milk, cola, shampoo' },
    size: { type: 'string', description: 'Package size with its unit, e.g. 1 L, 330 ml, 500 g; or an empty string' },
    visibleText: { type: 'string', description: 'All readable text on the package, separated by " | "' },
    selfConfidence: { type: 'number', description: 'Your honest confidence from 0 to 1 that the name is exactly right' },
  },
  required: ['name', 'brand', 'type', 'size', 'visibleText', 'selfConfidence'],
} as const;

const looseText = z
  .union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))])
  .nullish()
  .transform((value) => {
    if (value === null || value === undefined) return '';
    if (Array.isArray(value)) return value.map(String).join(' | ');
    return String(value);
  });

/** Models sometimes answer 85 instead of 0.85, or a string: accept both, clamp to 0..1. */
const looseConfidence = z
  .union([z.number(), z.string()])
  .nullish()
  .transform((value) => {
    const n = typeof value === 'string' ? Number(value.replace('%', '').trim()) : (value ?? 0);
    if (!Number.isFinite(n)) return 0;
    const scaled = n > 1 ? n / 100 : n;
    return Math.min(1, Math.max(0, scaled));
  });

const modelOutputSchema = z.object({
  name: looseText,
  brand: looseText,
  type: looseText,
  size: looseText,
  visibleText: looseText,
  selfConfidence: looseConfidence,
});

/** Parse the model's reply (a JSON string or an already-parsed object). `null` = not usable JSON. */
export function parseModelOutput(raw: unknown): AiSuggestion | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
      value = JSON.parse(text);
    } catch {
      return null;
    }
  }
  const parsed = modelOutputSchema.safeParse(value);
  if (!parsed.success) return null;
  const s = parsed.data;
  return {
    name: s.name.trim(),
    brand: s.brand.trim(),
    type: s.type.trim(),
    size: s.size.trim(),
    visibleText: s.visibleText.trim(),
    selfConfidence: s.selfConfidence,
  };
}

export interface AiRecognizeResponse {
  level: AiLevel;
  /** 0..1: the model's self-rating combined with the server's sanity checks. */
  score: number;
  failReason: AiFailReason | null;
  suggestion: AiSuggestion | null;
  /** A ready-to-use product name (brand + name + size without repeating words). `null` on FAIL. */
  proposedName: string | null;
  /** The best fuzzy match in the local reference table (adds brand / size). A suggestion, never a fact. */
  enrichment: ReferenceHit | null;
  model: string;
  latencyMs: number;
  /** The AI_RECOGNITION audit event (send it as `aiEventId` when creating the product). `null` when no call was made. */
  eventId: string | null;
}

export interface AiStatusResponse {
  /** The `ai.enabled` setting. */
  enabled: boolean;
  /** Ollama answered `/api/tags`. */
  reachable: boolean;
  /** The configured model is among the pulled models. */
  modelPresent: boolean;
  /** The model is in memory right now (`ollama ps`): a photo is answered in seconds. */
  loaded: boolean;
  /** A warm-up (loading the model) is running: show "AI is warming up" and ask again in a few seconds. */
  warmingUp: boolean;
  model: string;
  checkedAt: string;
}

// --- names ------------------------------------------------------------------------------------------------------

const FINAL_LETTERS: Record<string, string> = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };

/** Lower-case, strip niqqud and punctuation, fold Hebrew final letters, collapse spaces: the form used for matching. */
export function normalizeNameForMatch(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[֑-ׇ]/g, '') // niqqud and cantillation
    .replace(/["'׳״`´’‘“”]/g, '') // geresh, gershayim, quotes
    .replace(/[ךםןףץ]/g, (c) => FINAL_LETTERS[c] ?? c)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}%.]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function bigrams(text: string): Map<string, number> {
  const compact = text.replace(/ /g, '');
  const out = new Map<string, number>();
  if (compact.length === 1) out.set(compact, 1);
  for (let i = 0; i < compact.length - 1; i += 1) {
    const gram = compact.slice(i, i + 2);
    out.set(gram, (out.get(gram) ?? 0) + 1);
  }
  return out;
}

function dice(a: string, b: string): number {
  const x = bigrams(a);
  const y = bigrams(b);
  let overlap = 0;
  let total = 0;
  for (const count of x.values()) total += count;
  for (const count of y.values()) total += count;
  if (total === 0) return 0;
  for (const [gram, count] of x) overlap += Math.min(count, y.get(gram) ?? 0);
  return (2 * overlap) / total;
}

function tokenF1(a: string, b: string): number {
  const x = a.split(' ').filter(Boolean);
  const y = b.split(' ').filter(Boolean);
  if (x.length === 0 || y.length === 0) return 0;
  const pool = [...y];
  let hit = 0;
  for (const token of x) {
    const index = pool.indexOf(token);
    if (index >= 0) {
      hit += 1;
      pool.splice(index, 1);
    }
  }
  const precision = hit / x.length;
  const recall = hit / y.length;
  return precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
}

/** Similarity of two product names in 0..1: the better of a character-bigram Dice score and a word-level F1. */
export function nameSimilarity(a: string, b: string): number {
  const x = normalizeNameForMatch(a);
  const y = normalizeNameForMatch(b);
  if (x === '' || y === '') return 0;
  if (x === y) return 1;
  return Math.max(dice(x, y), tokenF1(x, y));
}

/** Two names count as "the same product" at or above this similarity (enrichment and the benchmark). */
export const FUZZY_MATCH_THRESHOLD = 0.72;

/** `brand + name + size`, never repeating a part the name already contains. */
export function composeProductName(parts: { name: string; brand?: string | undefined; size?: string | undefined }): string {
  const name = parts.name.trim();
  const contains = (part: string): boolean => {
    const needle = normalizeNameForMatch(part);
    return needle === '' || normalizeNameForMatch(name).includes(needle);
  };
  const brand = parts.brand?.trim() ?? '';
  const size = parts.size?.trim() ?? '';
  return [brand !== '' && !contains(brand) ? brand : '', name, size !== '' && !contains(size) ? size : '']
    .filter(Boolean)
    .join(' ');
}
