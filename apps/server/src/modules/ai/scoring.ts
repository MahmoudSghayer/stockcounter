import { normalizeNameForMatch } from '@stockcounter/shared';
import type { AiLevel, AiSuggestion } from '@stockcounter/shared';

/**
 * Turn the model's answer into HIGH / LOW / FAIL.
 *
 * The model's own confidence is NEVER trusted alone: measured on this PC, `qwen2.5vl:3b` answered selfConfidence 0.95-1 for
 * a BLANK image ("Not specified" in every field) and for a label whose size it had mis-transliterated into Cyrillic.
 * score = 0.6 × selfConfidence + 0.4 × checks - 0.2 if a field uses a script that does not belong here, where the checks are
 * things the server can verify:
 *   0.50  the words of the name really appear in the text the model says it read (consistency)
 *   0.25  a real brand was found
 *   0.25  a size with a number was found
 * FAIL outright (score 0): the name is empty, too long, a placeholder ("Not specified", "unknown", "לא ידוע") or written in
 * a script other than Hebrew / Latin. Placeholders in brand / size / text count as empty.
 * `ai.highThreshold` / `ai.lowThreshold` are settings, calibrated with `npm run ai:benchmark` on the shop's own photos
 * (docs/AI-MODELS.md). The caller adds a boost when the name matches the reference table.
 */
export const SELF_CONFIDENCE_WEIGHT = 0.6;
export const CHECKS_WEIGHT = 0.4;
/** Taken off when brand / size / text contain letters of an unexpected script (Cyrillic, CJK, ...). */
export const FOREIGN_SCRIPT_PENALTY = 0.2;

const PLACEHOLDER_EXACT = new Set(
  [
    'unknown', 'n a', 'na', 'none', 'null', 'nil', 'product', 'item', 'label', 'image', 'photo', 'picture', 'package', 'packaging',
    'לא ידוע', 'לא מזוהה', 'מוצר', 'אין', 'לא קריא', 'תמונה',
  ].map(normalizeNameForMatch),
);
/** Phrases models write when they see nothing ("Not specified", "unreadable", "לא צוין"...). */
const PLACEHOLDER_PHRASE =
  /\b(?:not (?:specified|visible|available|readable|clear|provided|identified|applicable|shown)|unspecified|unreadable|illegible|unknown|no (?:name|text|brand|size|label)|n a)\b|לא (?:ידוע|צוינ|מצוינ|קריא|מזוהה|זמינ)/u; // matched on the normalised text: Hebrew final letters are folded (צוין → צוינ)

/** True for an empty value or a "nothing here" filler. Short phrases only: a real long product name is not a placeholder. */
export function isPlaceholder(text: string): boolean {
  const normalized = normalizeNameForMatch(text);
  if (normalized === '') return true;
  if (PLACEHOLDER_EXACT.has(normalized)) return true;
  return normalized.split(' ').length <= 5 && PLACEHOLDER_PHRASE.test(normalized);
}

/** Letters of a script that does not belong on a Hebrew / English shop's products (Arabic may appear in the printed text). */
export function hasUnexpectedScript(text: string, allowArabic = false): boolean {
  for (const char of text) {
    if (!/\p{L}/u.test(char)) continue;
    if (/\p{Script=Hebrew}|\p{Script=Latin}/u.test(char)) continue;
    if (allowArabic && /\p{Script=Arabic}/u.test(char)) continue;
    return true;
  }
  return false;
}

export interface ScoreBreakdown {
  nameValid: boolean;
  /** Share of the name's words found in `visibleText`, 0..1. */
  nameInVisibleText: number;
  brandPresent: boolean;
  sizePresent: boolean;
  /** Brand, size or text used an unexpected script: the 0.2 penalty applied. */
  foreignScript: boolean;
}

export interface ScoreResult {
  score: number;
  level: AiLevel;
  breakdown: ScoreBreakdown;
}

function nameWords(name: string): string[] {
  return normalizeNameForMatch(name)
    .split(' ')
    .filter((word) => word.length >= 2);
}

/** The level a score earns (a misordered pair, low above high, collapses to one threshold). */
export function levelFor(score: number, thresholds: { high: number; low: number }): AiLevel {
  const high = Math.max(thresholds.high, thresholds.low);
  return score >= high ? 'HIGH' : score >= thresholds.low ? 'LOW' : 'FAIL';
}

export function scoreSuggestion(suggestion: AiSuggestion, thresholds: { high: number; low: number }): ScoreResult {
  const name = suggestion.name.trim();
  const nameValid =
    name.length >= 2 && name.length <= 120 && /[\p{L}\p{N}]/u.test(name) && !isPlaceholder(name) && !hasUnexpectedScript(name);

  const brandForeign = hasUnexpectedScript(suggestion.brand);
  const sizeForeign = hasUnexpectedScript(suggestion.size);
  const textForeign = hasUnexpectedScript(suggestion.visibleText, true);
  const foreignScript = brandForeign || sizeForeign || textForeign;

  const words = nameWords(name);
  const text = isPlaceholder(suggestion.visibleText) ? '' : normalizeNameForMatch(suggestion.visibleText);
  const found = words.filter((word) => text.includes(word)).length;
  const nameInVisibleText = words.length === 0 || text === '' ? 0 : found / words.length;

  const brandPresent = suggestion.brand.trim().length >= 2 && !isPlaceholder(suggestion.brand) && !brandForeign;
  const sizePresent = /\d/.test(suggestion.size) && !isPlaceholder(suggestion.size) && !sizeForeign;

  const breakdown: ScoreBreakdown = { nameValid, nameInVisibleText, brandPresent, sizePresent, foreignScript };
  if (!nameValid) return { score: 0, level: 'FAIL', breakdown };

  const checks = 0.5 * Math.min(1, nameInVisibleText / 0.5) + 0.25 * Number(brandPresent) + 0.25 * Number(sizePresent);
  const raw = SELF_CONFIDENCE_WEIGHT * suggestion.selfConfidence + CHECKS_WEIGHT * checks - (foreignScript ? FOREIGN_SCRIPT_PENALTY : 0);
  const score = Math.round(Math.max(0, raw) * 1000) / 1000;
  return { score, level: levelFor(score, thresholds), breakdown };
}
