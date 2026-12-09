import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig, loadDotEnv } from '../src/config/env.js';
import {
  DEFAULT_CANDIDATES,
  calibrationTable,
  detailsCsv,
  markdownTable,
  parseLabels,
  runBenchmark,
  summarize,
  summaryCsv,
} from '../src/modules/ai/benchmark.js';

/**
 * `npm run ai:benchmark -- --dir <photos> --labels labels.csv [--models a,b,c] [--url http://127.0.0.1:11434]
 *                          [--timeout 90000] [--no-warmup] [--out <folder>]`
 * Runs each model over the photos with the app's own prompt and scoring, then prints a Markdown table and writes it,
 * a summary CSV and a per-photo CSV. docs/AI-MODELS.md explains the labels file and how to read the result.
 */
function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === 'no-warmup' || key === 'help') out[key] = true;
    else out[key] = argv[(i += 1)] ?? '';
  }
  return out;
}

async function main(): Promise<void> {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.dir || !args.labels) {
    console.log('Usage: npm run ai:benchmark -- --dir <photos folder> --labels <labels.csv> [--models a,b,c] [--url <ollama url>] [--timeout <ms>] [--no-warmup] [--out <folder>]');
    console.log('labels.csv has the columns: file, name_he, name_en (either name may be empty).');
    console.log(`Default models: ${DEFAULT_CANDIDATES.join(', ')} (the ones not pulled are skipped).`);
    process.exit(args.help ? 0 : 1);
  }
  const config = loadConfig();
  const dir = resolve(String(args.dir));
  const labels = parseLabels(readFileSync(resolve(String(args.labels)), 'utf8'));
  const models = args.models ? String(args.models).split(',').map((m) => m.trim()).filter(Boolean) : DEFAULT_CANDIDATES;
  const url = args.url ? String(args.url) : config.ollamaUrl;
  console.log(`[benchmark] ${labels.length} photos from ${dir}; models: ${models.join(', ')}; Ollama: ${url}\n`);

  const reports = await runBenchmark({
    dir,
    labels,
    models,
    ollamaUrl: url,
    timeoutMs: args.timeout ? Number(args.timeout) : 90_000,
    warmup: args['no-warmup'] !== true,
    log: (message) => console.log(`[benchmark] ${message}`),
  });
  const summaries = reports.map(summarize);

  const markdown = [
    `# AI model benchmark (${new Date().toISOString().slice(0, 16).replace('T', ' ')})`,
    '',
    `Photos: ${labels.length}. A name counts as right at fuzzy similarity >= 0.72. Latency is per photo, after one warm-up call.`,
    '',
    markdownTable(summaries),
    '',
    ...reports.filter((r) => r.available).flatMap((r) => [`## Threshold calibration: ${r.model}`, '', calibrationTable(r.results), '']),
  ].join('\n');

  const out = resolve(args.out ? String(args.out) : join(config.dataDir, 'benchmarks'));
  mkdirSync(out, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  writeFileSync(join(out, `ai-benchmark-${stamp}.md`), `${markdown}\n`);
  writeFileSync(join(out, `ai-benchmark-${stamp}.csv`), `${summaryCsv(summaries)}\n`);
  writeFileSync(join(out, `ai-benchmark-${stamp}-photos.csv`), `${detailsCsv(reports)}\n`);

  console.log(`\n${markdown}\n`);
  console.log(`[benchmark] saved to ${out} (ai-benchmark-${stamp}.md / .csv / -photos.csv)`);
}

main().catch((error: unknown) => {
  console.error('[benchmark] failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
