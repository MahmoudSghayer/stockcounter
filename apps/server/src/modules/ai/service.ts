import {
  FUZZY_MATCH_THRESHOLD,
  composeProductName,
  nameSimilarity,
  parseModelOutput,
  referenceHitSchema,
} from '@stockcounter/shared';
import type {
  AiFailReason,
  AiLevel,
  AiRecognizeResponse,
  AiStatusResponse,
  AiSuggestion,
  ReferenceHit,
} from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { getSetting, getSettings } from '../../db/app-settings.js';
import { withTransaction } from '../../db/transaction.js';
import { auditService } from '../audit/service.js';
import { findActiveSession } from '../count-sessions/service.js';
import { getOllamaUrl } from '../settings/service.js';
import { OllamaError, createOllamaClient, modelIsPulled } from './ollama.js';
import type { OllamaClient } from './ollama.js';
import { hasUnexpectedScript, isPlaceholder, levelFor, scoreSuggestion } from './scoring.js';

/** Bilingual on purpose: the packages are Hebrew or English, and the small model follows both. */
export const SYSTEM_PROMPT = [
  "You are the product-recognition step of a shop's inventory app in Israel. You get ONE photo of a retail product package (food, drinks, household or cosmetics).",
  'אתה שלב זיהוי המוצרים באפליקציית ספירת מלאי של חנות בישראל. מקבלים תמונה אחת של אריזת מוצר.',
  '',
  'Rules / כללים:',
  '1. Read the printed text. "name" is the product name exactly as printed on the front, in its ORIGINAL language (Hebrew stays Hebrew, English stays English). / "name" הוא שם המוצר כפי שהוא מודפס על האריזה, בשפת המקור.',
  '2. "brand" is the brand or manufacturer if you can see it, otherwise "". "size" is the package size with its unit (e.g. 1 ליטר, 500 גרם, 330ml), otherwise "". / "brand" המותג, "size" הגודל עם יחידה, אחרת "".',
  '3. "type" is the kind of product in one or two words (e.g. milk, cola, shampoo). / "type" סוג המוצר.',
  '4. "visibleText" is the other readable text on the package, separated by " | ". Never invent text. / "visibleText" שאר הכיתוב הקריא. אל תמציא.',
  '5. "selfConfidence" is a number from 0 to 1: how sure you are that "name" is exactly what is printed. Use 0.9 or more when the name is printed large and is clearly readable, about 0.5 when it is only partly readable, and 0.3 or less when the photo is blurry, the name is cut off, or you are guessing. / "selfConfidence" מספר בין 0 ל-1: 0.9 ומעלה כששם המוצר מודפס בגדול ובבירור, בערך 0.5 כשהוא קריא חלקית, ו-0.3 ומטה כשהתמונה מטושטשת, השם חתוך או שאתה מנחש.',
  '6. If you cannot identify a product, return an empty name and selfConfidence 0. Never write "Not specified", "unknown" or similar words: leave the field empty. / אם אי אפשר לזהות, החזר name ריק ו-selfConfidence 0. אל תכתוב "לא ידוע" או "Not specified": השאר ריק.',
  '7. Write only in Hebrew or English letters. Never use Cyrillic or any other script, even for units (write גרם or g, not "грам"). / כתוב רק באותיות עבריות או לטיניות, גם ביחידות מידה.',
  'Answer with the JSON object only. / ענה באובייקט JSON בלבד.',
].join('\n');

export const USER_PROMPT = 'Identify this product. / זהה את המוצר בתמונה.';

const STATUS_TTL_MS = 3000;
const REFERENCE_TIMEOUT_MS = 4000;
/** Loading the model into the GPU took over 3 minutes the very first time on this PC: be patient, but never forever. */
const WARM_UP_TIMEOUT_MS = 10 * 60_000;
/** A reference-table match is strong evidence: it adds up to this much to the score (times the match similarity). */
export const REFERENCE_BOOST = 0.3;
/** At this similarity the reference entry's name replaces the AI's wording (it is the proper Hebrew name). */
const REFERENCE_NAME_SIMILARITY = 0.8;

export interface RecognizeInput {
  /** The photo. Held in memory only; this module never writes it anywhere. */
  image: Buffer;
  /** The barcode being resolved (for the audit row only). */
  barcode?: string | undefined;
}

/** The model to use: an owner-set `ai.model` setting wins, else `OLLAMA_MODEL`. */
async function resolveModel(ctx: AppContext): Promise<string> {
  const stored = await ctx.prisma.appSetting.findUnique({ where: { key: 'ai.model' } });
  return stored ? getSetting(ctx.prisma, 'ai.model') : ctx.config.ollamaModel;
}

/**
 * The Ollama client: one passed in by a test, else one at the `ai.ollamaUrl` the owner set on the Settings page, else
 * `OLLAMA_URL`. Read on every call, so a change on the Settings page applies to the very next photo.
 */
async function clientFor(ctx: AppContext, injected?: OllamaClient): Promise<OllamaClient> {
  return injected ?? createOllamaClient(await getOllamaUrl(ctx.prisma, ctx.config));
}

function failReasonOf(error: unknown): AiFailReason {
  return error instanceof OllamaError ? error.kind : 'UNAVAILABLE';
}

// --- warming the model up -------------------------------------------------------------------------------------------

const warming = new WeakMap<AppContext, Promise<void>>();

/** Single-flight: load the model into memory (it stays there for `keep_alive`). Never rejects. */
function ensureWarm(ctx: AppContext, client: OllamaClient, model: string): Promise<void> {
  const running = warming.get(ctx);
  if (running) return running;
  const promise = client
    .warmUp(model, WARM_UP_TIMEOUT_MS)
    .catch((error: unknown) => console.warn('[ai] could not load the model:', error instanceof Error ? error.message : error))
    .finally(() => warming.delete(ctx));
  warming.set(ctx, promise);
  return promise;
}

/**
 * Load the model into the GPU now (called at server start): the first photo would otherwise wait for it, and the first
 * load took minutes. Resolves with a one-line outcome for the log; skips quietly when AI is off or Ollama is not there.
 */
export async function warmUp(ctx: AppContext, injected?: OllamaClient): Promise<string> {
  if (!(await getSetting(ctx.prisma, 'ai.enabled'))) return 'AI is switched off, nothing to load';
  const client = await clientFor(ctx, injected);
  const model = await resolveModel(ctx);
  let pulled: string[];
  try {
    pulled = await client.listModels(3000);
  } catch {
    return 'Ollama is not running, skipped (it is loaded on the first use instead)';
  }
  if (!modelIsPulled(pulled, model)) return `model ${model} is not pulled, skipped`;
  const running = await client.listRunning(3000).catch((): string[] => []);
  if (modelIsPulled(running, model)) return `${model} is already loaded`;
  const started = performance.now();
  await ensureWarm(ctx, client, model);
  return `${model} loaded in ${Math.round((performance.now() - started) / 1000)} s`;
}

// --- matching the reference table -----------------------------------------------------------------------------------

interface Enrichment {
  hit: ReferenceHit;
  similarity: number;
}

/** A brand or size the model wrote is only usable if it is not a filler and not in a foreign script. */
function usable(value: string): string {
  return isPlaceholder(value) || hasUnexpectedScript(value) ? '' : value.trim();
}

/**
 * The best local-table match for what the AI read (name, brand + name, the first printed texts). Adds the proper name,
 * brand and size, and a boost to the score. Never throws: this step is optional.
 */
async function findEnrichment(ctx: AppContext, suggestion: AiSuggestion): Promise<Enrichment | null> {
  try {
    const brand = usable(suggestion.brand);
    const full = composeProductName({ name: suggestion.name, brand, size: usable(suggestion.size) });
    const printed = isPlaceholder(suggestion.visibleText) ? [] : suggestion.visibleText.split('|').map((s) => s.trim()).filter((s) => s.length >= 3).slice(0, 2);
    const queries = [...new Set([suggestion.name, `${brand} ${suggestion.name}`.trim(), ...printed])].slice(0, 4);
    const lists = await Promise.race([
      Promise.all(queries.map((q) => ctx.reference.searchByName(q, 5).catch((): ReferenceHit[] => []))),
      new Promise<ReferenceHit[][]>((resolve) => setTimeout(() => resolve([]), REFERENCE_TIMEOUT_MS).unref()),
    ]);
    let best: Enrichment | null = null;
    for (const hit of lists.flat()) {
      const parsed = referenceHitSchema.safeParse(hit);
      if (!parsed.success) continue;
      const similarity = Math.max(nameSimilarity(suggestion.name, hit.name), nameSimilarity(full, hit.name));
      if (similarity >= FUZZY_MATCH_THRESHOLD && (best === null || similarity > best.similarity)) best = { hit: parsed.data, similarity };
    }
    return best;
  } catch {
    return null;
  }
}

/**
 * One photo in, one verdict out. The photo only ever lives in this call's memory: it is base64-encoded for
 * Ollama and then dropped. What IS stored (as an AI_RECOGNITION audit event) is the suggestion, the score, the
 * model and the latency, never the image.
 * While the model is still being loaded into the GPU nothing is sent (the request would just hang): the answer is
 * `FAIL / WARMING_UP` and the UI says "AI is warming up".
 */
export async function recognize(
  ctx: AppContext,
  actor: Actor,
  input: RecognizeInput,
  injected?: OllamaClient,
): Promise<AiRecognizeResponse> {
  const settings = await getSettings(ctx.prisma);
  const model = await resolveModel(ctx);
  const client = await clientFor(ctx, injected);
  const failed = (failReason: AiFailReason): AiRecognizeResponse => ({
    level: 'FAIL', score: 0, failReason, suggestion: null, proposedName: null, enrichment: null, model, latencyMs: 0, eventId: null,
  });

  if (!settings['ai.enabled']) return failed('DISABLED');

  // `null` = could not ask (Ollama down, or too old to know `/api/ps`): go on, the chat call reports the real problem.
  const running = await client.listRunning(2000).catch(() => null);
  if (running !== null && !modelIsPulled(running, model)) {
    const pulled = await client.listModels(2000).catch(() => null);
    if (pulled !== null && modelIsPulled(pulled, model)) {
      void ensureWarm(ctx, client, model);
      return failed('WARMING_UP');
    }
  }

  const started = performance.now();
  let suggestion: AiSuggestion | null = null;
  let failReason: AiFailReason | null = null;
  try {
    const content = await client.chat({
      model,
      system: SYSTEM_PROMPT,
      prompt: USER_PROMPT,
      imageBase64: input.image.toString('base64'),
      timeoutMs: settings['ai.timeoutMs'],
    });
    suggestion = parseModelOutput(content);
    if (suggestion === null) failReason = 'INVALID_RESPONSE';
  } catch (error) {
    failReason = failReasonOf(error);
  }
  const latencyMs = Math.round(performance.now() - started);

  const thresholds = { high: settings['ai.highThreshold'], low: settings['ai.lowThreshold'] };
  let level: AiLevel = 'FAIL';
  let score = 0;
  let enrichment: Enrichment | null = null;
  let proposedName: string | null = null;
  if (suggestion !== null) {
    const scored = scoreSuggestion(suggestion, thresholds);
    score = scored.score;
    if (scored.breakdown.nameValid) {
      // A match in the reference table is strong evidence the name is right: boost the score and take its proper wording.
      enrichment = await findEnrichment(ctx, suggestion);
      if (enrichment) score = Math.round(Math.min(1, score + REFERENCE_BOOST * enrichment.similarity) * 1000) / 1000;
    }
    level = scored.breakdown.nameValid ? levelFor(score, thresholds) : 'FAIL';
    if (level === 'FAIL') failReason = 'LOW_QUALITY';
    else {
      const hit = enrichment?.hit;
      proposedName =
        hit && enrichment && enrichment.similarity >= REFERENCE_NAME_SIMILARITY
          ? composeProductName({ name: hit.name, brand: hit.brand ?? usable(suggestion.brand), size: hit.sizeText ?? usable(suggestion.size) })
          : composeProductName({ name: suggestion.name, brand: usable(suggestion.brand) || hit?.brand, size: usable(suggestion.size) || hit?.sizeText });
    }
  }

  // Read the active session BEFORE the transaction: its first statement must be the write.
  const active = await findActiveSession(ctx.prisma);
  const event = await withTransaction(ctx.prisma, (tx, after) =>
    auditService.record(
      tx,
      {
        operationId: newOperationId(),
        actor,
        action: 'AI_RECOGNITION',
        countSessionId: active?.id ?? null,
        barcode: input.barcode ?? null,
        method: 'AI',
        newValue: {
          level,
          score,
          failReason,
          suggestion,
          proposedName,
          enrichment: enrichment
            ? { source: enrichment.hit.source, gtin: enrichment.hit.gtin, name: enrichment.hit.name, similarity: Math.round(enrichment.similarity * 1000) / 1000 }
            : null,
        },
        // Sizes and timings only: the photo itself is never part of any record.
        meta: { model, latencyMs, imageBytes: input.image.length },
      },
      { after, realtime: ctx.realtime },
    ),
  );

  return { level, score, failReason, suggestion, proposedName, enrichment: enrichment?.hit ?? null, model, latencyMs, eventId: event.id };
}

const statusCache = new WeakMap<AppContext, { at: number; value: AiStatusResponse }>();

/** Is Ollama up, is the model there, is it loaded? Cached for a few seconds so a busy scanner page does not hammer it. */
export async function getStatus(
  ctx: AppContext,
  options: { fresh?: boolean } = {},
  injected?: OllamaClient,
): Promise<AiStatusResponse> {
  const cached = statusCache.get(ctx);
  if (!options.fresh && cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.value;

  const enabled = await getSetting(ctx.prisma, 'ai.enabled');
  const model = await resolveModel(ctx);
  const client = await clientFor(ctx, injected);
  let reachable = false;
  let modelPresent = false;
  let loaded = false;
  if (enabled) {
    try {
      modelPresent = modelIsPulled(await client.listModels(2500), model);
      reachable = true;
      if (modelPresent) {
        loaded = modelIsPulled(await client.listRunning(2500).catch((): string[] => []), model);
        // Opening the unknown-product sheet is a good moment to start loading the model: it is ready when the photo is.
        if (!loaded) void ensureWarm(ctx, client, model);
      }
    } catch {
      reachable = false;
    }
  }
  const value: AiStatusResponse = {
    enabled,
    reachable,
    modelPresent,
    loaded,
    warmingUp: warming.has(ctx),
    model,
    checkedAt: new Date().toISOString(),
  };
  statusCache.set(ctx, { at: Date.now(), value });
  return value;
}

export const aiService = { recognize, getStatus, warmUp };
