import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { FUZZY_MATCH_THRESHOLD, defaultSettings, nameSimilarity, parseModelOutput } from '@stockcounter/shared';
import type { AiLevel } from '@stockcounter/shared';
import { OllamaError, createOllamaClient, modelIsPulled } from './ollama.js';
import { SYSTEM_PROMPT, USER_PROMPT } from './service.js';
import { scoreSuggestion } from './scoring.js';

/**
 * The model benchmark behind `npm run ai:benchmark`: runs every candidate model over a folder of product photos with
 * the SAME prompt, schema, scoring and name matching the app uses, and reports accuracy, latency, VRAM and JSON
 * reliability. The pure parts (CSV, percentiles, summary, tables) live here so they can be tested.
 */

/** Models worth measuring on this PC (6 GB VRAM): see docs/AI-MODELS.md. */
export const DEFAULT_CANDIDATES = ['qwen2.5vl:3b', 'gemma3:4b', 'qwen3-vl:4b', 'qwen2.5vl:7b'];

export interface LabelRow {
  file: string;
  nameHe: string;
  nameEn: string;
}

/** One row per line, `,` separated, `"` quotes with `""` as an escaped quote. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] as string;
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

/** `labels.csv`: header `file,name_he,name_en` (either name may be empty, not both). */
export function parseLabels(csv: string): LabelRow[] {
  const [header, ...rows] = parseCsv(csv);
  if (!header) throw new Error('labels.csv is empty');
  const index = (name: string): number => header.findIndex((h) => h.trim().toLowerCase() === name);
  const file = index('file');
  const he = index('name_he');
  const en = index('name_en');
  if (file < 0 || (he < 0 && en < 0)) throw new Error('labels.csv needs the columns: file, name_he and/or name_en');
  return rows
    .map((r) => ({ file: (r[file] ?? '').trim(), nameHe: (r[he] ?? '').trim(), nameEn: (r[en] ?? '').trim() }))
    .filter((r) => r.file !== '' && (r.nameHe !== '' || r.nameEn !== ''));
}

/** Nearest-rank percentile (p in 0..100) of a list of numbers; 0 for an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] as number;
}

export type Outcome = 'OK' | 'INVALID_JSON' | 'TIMEOUT' | 'ERROR';

export interface PhotoResult {
  file: string;
  model: string;
  outcome: Outcome;
  latencyMs: number;
  name: string;
  /** Best similarity against the Hebrew / English label (null = no such label for this photo). */
  simHe: number | null;
  simEn: number | null;
  correct: boolean;
  score: number;
  level: AiLevel;
}

export interface ModelReport {
  model: string;
  /** false = the model is not pulled in Ollama, so nothing was measured. */
  available: boolean;
  photos: number;
  results: PhotoResult[];
  /** The first call (loads the model into memory): reported separately from the steady-state latencies. */
  firstCallMs: number | null;
  vramBytes: number | null;
  sizeBytes: number | null;
}

export interface ModelSummary {
  model: string;
  available: boolean;
  photos: number;
  accuracy: number;
  accuracyHe: number | null;
  accuracyEn: number | null;
  jsonFailureRate: number;
  errorRate: number;
  p50Ms: number;
  p95Ms: number;
  firstCallMs: number | null;
  vramGb: number | null;
  /** Share of the model that did NOT fit in VRAM (it runs partly on the CPU): 0 = fully on the GPU. */
  offloadedShare: number | null;
}

const ratio = (part: number, whole: number): number => (whole === 0 ? 0 : part / whole);

export function summarize(report: ModelReport): ModelSummary {
  const { results } = report;
  const he = results.filter((r) => r.simHe !== null);
  const en = results.filter((r) => r.simEn !== null);
  const timed = results.filter((r) => r.outcome === 'OK' || r.outcome === 'INVALID_JSON');
  const hasMemory = report.vramBytes !== null && report.sizeBytes !== null && report.sizeBytes > 0;
  return {
    model: report.model,
    available: report.available,
    photos: report.photos,
    accuracy: ratio(results.filter((r) => r.correct).length, results.length),
    // "Hebrew" / "English" = the photos that HAVE a label in that language. A photo labelled in both counts a right answer
    // in either (a bilingual package may be read in either language).
    accuracyHe: he.length === 0 ? null : ratio(he.filter((r) => r.correct).length, he.length),
    accuracyEn: en.length === 0 ? null : ratio(en.filter((r) => r.correct).length, en.length),
    jsonFailureRate: ratio(results.filter((r) => r.outcome === 'INVALID_JSON').length, results.length),
    errorRate: ratio(results.filter((r) => r.outcome === 'ERROR' || r.outcome === 'TIMEOUT').length, results.length),
    p50Ms: percentile(timed.map((r) => r.latencyMs), 50),
    p95Ms: percentile(timed.map((r) => r.latencyMs), 95),
    firstCallMs: report.firstCallMs,
    vramGb: report.vramBytes === null ? null : report.vramBytes / 1024 ** 3,
    offloadedShare: hasMemory ? 1 - (report.vramBytes as number) / (report.sizeBytes as number) : null,
  };
}

const pct = (v: number | null): string => (v === null ? 'n/a' : `${(v * 100).toFixed(0)}%`);
const sec = (ms: number | null): string => (ms === null ? 'n/a' : `${(ms / 1000).toFixed(1)} s`);

export function markdownTable(summaries: ModelSummary[]): string {
  const lines = [
    '| Model | Photos | Accuracy | Hebrew | English | JSON failures | Errors | p50 | p95 | First call | VRAM | Off GPU |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const s of summaries) {
    lines.push(
      s.available
        ? `| ${s.model} | ${s.photos} | ${pct(s.accuracy)} | ${pct(s.accuracyHe)} | ${pct(s.accuracyEn)} | ${pct(s.jsonFailureRate)} | ${pct(s.errorRate)} | ${sec(s.p50Ms)} | ${sec(s.p95Ms)} | ${sec(s.firstCallMs)} | ${s.vramGb === null ? 'n/a' : `${s.vramGb.toFixed(1)} GB`} | ${pct(s.offloadedShare)} |`
        : `| ${s.model} | not pulled in Ollama (skipped) | | | | | | | | | | |`,
    );
  }
  return lines.join('\n');
}

export function summaryCsv(summaries: ModelSummary[]): string {
  const rows = [
    'model,available,photos,accuracy,accuracy_he,accuracy_en,json_failure_rate,error_rate,p50_ms,p95_ms,first_call_ms,vram_gb,off_gpu_share',
    ...summaries.map((s) =>
      [s.model, s.available, s.photos, s.accuracy.toFixed(4), s.accuracyHe?.toFixed(4) ?? '', s.accuracyEn?.toFixed(4) ?? '', s.jsonFailureRate.toFixed(4), s.errorRate.toFixed(4), s.p50Ms, s.p95Ms, s.firstCallMs ?? '', s.vramGb?.toFixed(2) ?? '', s.offloadedShare?.toFixed(4) ?? ''].join(','),
    ),
  ];
  return rows.join('\n');
}

const csvCell = (value: string | number | boolean | null): string => {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export function detailsCsv(reports: ModelReport[]): string {
  const rows = ['model,file,outcome,latency_ms,name,sim_he,sim_en,correct,score,level'];
  for (const report of reports) {
    for (const r of report.results) {
      rows.push([r.model, r.file, r.outcome, r.latencyMs, r.name, r.simHe?.toFixed(3) ?? '', r.simEn?.toFixed(3) ?? '', r.correct, r.score, r.level].map(csvCell).join(','));
    }
  }
  return rows.join('\n');
}

/**
 * Threshold calibration: for each score threshold, how many answers would be accepted (coverage) and how many of
 * those are right (precision). Pick `ai.highThreshold` where precision is high enough for the shop (e.g. >= 95%).
 */
export function calibrationTable(results: PhotoResult[]): string {
  const usable = results.filter((r) => r.outcome === 'OK');
  const lines = ['| Score at least | Answers | Coverage | Precision |', '|---:|---:|---:|---:|'];
  for (let t = 0.4; t < 0.96; t += 0.05) {
    const picked = usable.filter((r) => r.score >= t - 1e-9);
    lines.push(`| ${t.toFixed(2)} | ${picked.length} | ${pct(ratio(picked.length, results.length))} | ${picked.length === 0 ? 'n/a' : pct(ratio(picked.filter((r) => r.correct).length, picked.length))} |`);
  }
  return lines.join('\n');
}

// --- running ------------------------------------------------------------------------------------------------------

const MIME: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

export interface BenchmarkOptions {
  dir: string;
  labels: LabelRow[];
  models: string[];
  ollamaUrl: string;
  timeoutMs: number;
  /** One uncounted call per model first (loads it), reported as `firstCallMs`. Default true. */
  warmup?: boolean;
  log?: (message: string) => void;
  fetchImpl?: typeof fetch;
}

interface PsModel {
  name?: string;
  model?: string;
  size?: number;
  size_vram?: number;
}

async function listRunning(url: string, fetchImpl: typeof fetch): Promise<PsModel[]> {
  try {
    const response = await fetchImpl(new URL('api/ps', url.endsWith('/') ? url : `${url}/`));
    return ((await response.json()) as { models?: PsModel[] }).models ?? [];
  } catch {
    return [];
  }
}

/** `keep_alive: 0` makes Ollama drop the model from memory, so the next candidate is measured alone. */
async function unload(url: string, model: string, fetchImpl: typeof fetch): Promise<void> {
  try {
    await fetchImpl(new URL('api/generate', url.endsWith('/') ? url : `${url}/`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, keep_alive: 0 }),
    });
  } catch {
    // best effort
  }
}

export async function runBenchmark(options: BenchmarkOptions): Promise<ModelReport[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const client = createOllamaClient(options.ollamaUrl, fetchImpl);
  const log = options.log ?? (() => undefined);
  const thresholds = { high: defaultSettings()['ai.highThreshold'], low: defaultSettings()['ai.lowThreshold'] };
  const photos = options.labels.map((label) => {
    const mime = MIME[extname(label.file).toLowerCase()];
    if (!mime) throw new Error(`${label.file}: only .jpg, .png and .webp photos are supported`);
    return { label, base64: readFileSync(join(options.dir, label.file)).toString('base64') };
  });

  const pulled = await client.listModels(5000).catch((error: unknown) => {
    throw new Error(`Ollama is not reachable at ${options.ollamaUrl}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  });

  const reports: ModelReport[] = [];
  for (const model of options.models) {
    if (!modelIsPulled(pulled, model)) {
      log(`${model}: not pulled (ollama pull ${model}), skipped`);
      reports.push({ model, available: false, photos: photos.length, results: [], firstCallMs: null, vramBytes: null, sizeBytes: null });
      continue;
    }
    for (const running of await listRunning(options.ollamaUrl, fetchImpl)) await unload(options.ollamaUrl, running.name ?? running.model ?? '', fetchImpl);

    const chat = (image: string) => client.chat({ model, system: SYSTEM_PROMPT, prompt: USER_PROMPT, imageBase64: image, timeoutMs: options.timeoutMs });
    let firstCallMs: number | null = null;
    if (options.warmup !== false && photos[0]) {
      const started = performance.now();
      await chat(photos[0].base64).catch(() => undefined);
      firstCallMs = Math.round(performance.now() - started);
    }

    const results: PhotoResult[] = [];
    for (const [i, photo] of photos.entries()) {
      log(`${model}: photo ${i + 1}/${photos.length} ${photo.label.file}`);
      const started = performance.now();
      let outcome: Outcome = 'OK';
      let content = '';
      try {
        content = await chat(photo.base64);
      } catch (error) {
        // A reply that is not JSON at all is a JSON failure too, not a network error.
        const kind = error instanceof OllamaError ? error.kind : null;
        outcome = kind === 'TIMEOUT' ? 'TIMEOUT' : kind === 'INVALID_RESPONSE' ? 'INVALID_JSON' : 'ERROR';
      }
      const latencyMs = Math.round(performance.now() - started);
      const suggestion = outcome === 'OK' ? parseModelOutput(content) : null;
      if (outcome === 'OK' && suggestion === null) outcome = 'INVALID_JSON';
      const name = suggestion?.name ?? '';
      const simHe = photo.label.nameHe ? nameSimilarity(name, photo.label.nameHe) : null;
      const simEn = photo.label.nameEn ? nameSimilarity(name, photo.label.nameEn) : null;
      const scored = suggestion ? scoreSuggestion(suggestion, thresholds) : { score: 0, level: 'FAIL' as AiLevel };
      results.push({
        file: photo.label.file,
        model,
        outcome,
        latencyMs,
        name,
        simHe,
        simEn,
        correct: Math.max(simHe ?? 0, simEn ?? 0) >= FUZZY_MATCH_THRESHOLD,
        score: scored.score,
        level: scored.level,
      });
    }

    // The model is still loaded (keep_alive): `/api/ps` is what `ollama ps` prints, with exact byte counts.
    const loaded = (await listRunning(options.ollamaUrl, fetchImpl)).find((m) => (m.name ?? m.model) === model);
    reports.push({ model, available: true, photos: photos.length, results, firstCallMs, vramBytes: loaded?.size_vram ?? null, sizeBytes: loaded?.size ?? null });
  }
  return reports;
}
