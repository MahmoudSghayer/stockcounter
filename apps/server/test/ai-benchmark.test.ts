import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  calibrationTable,
  detailsCsv,
  markdownTable,
  parseCsv,
  parseLabels,
  percentile,
  runBenchmark,
  summarize,
  summaryCsv,
} from '../src/modules/ai/benchmark.js';
import { chatReply, startMockOllama } from './helpers/mock-ollama.js';
import type { MockOllama } from './helpers/mock-ollama.js';

describe('benchmark helpers', () => {
  it('reads CSV with quotes, commas inside names, CRLF and a BOM', () => {
    const csv = '﻿file,name_he,name_en\r\nmilk.jpg,"חלב תנובה, 3%",Tnuva milk\r\n\r\n"cola ""zero"".png",,"Cola Zero"\r\n';
    expect(parseCsv(csv)).toEqual([
      ['file', 'name_he', 'name_en'],
      ['milk.jpg', 'חלב תנובה, 3%', 'Tnuva milk'],
      ['cola "zero".png', '', 'Cola Zero'],
    ]);
  });

  it('labels need a file column and at least one of the two name columns', () => {
    expect(parseLabels('file,name_he,name_en\na.jpg,חלב,\nb.jpg,,Cola\nc.jpg,,\n')).toEqual([
      { file: 'a.jpg', nameHe: 'חלב', nameEn: '' },
      { file: 'b.jpg', nameHe: '', nameEn: 'Cola' },
    ]);
    expect(parseLabels('file,name_en\nz.png,Chips')).toEqual([{ file: 'z.png', nameHe: '', nameEn: 'Chips' }]);
    expect(() => parseLabels('photo,title\nx,y')).toThrow(/columns/);
    expect(() => parseLabels('')).toThrow(/empty/);
  });

  it('percentiles use the nearest rank', () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([5], 95)).toBe(5);
    const ten = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(ten, 50)).toBe(50);
    expect(percentile(ten, 95)).toBe(100);
    expect(percentile([3, 1, 2], 50)).toBe(2);
  });
});

describe('npm run ai:benchmark (against a mocked Ollama)', () => {
  const photos: Record<string, { marker: string; he: string; en: string }> = {
    'milk.jpg': { marker: 'PHOTO-MILK', he: 'חלב תנובה 3%', en: 'Tnuva milk 3%' },
    'cola.jpg': { marker: 'PHOTO-COLA', he: '', en: 'Coca-Cola Zero 330ml' },
    'tahini.png': { marker: 'PHOTO-TAHINI', he: 'טחינה גולמית אל ארז', en: '' },
    'chips.jpg': { marker: 'PHOTO-CHIPS', he: 'שבבי תפוחי אדמה', en: 'Potato chips' },
  };
  let mock: MockOllama;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sc-bench-'));
    for (const [file, p] of Object.entries(photos)) {
      const head = file.endsWith('.png') ? Buffer.from([0x89, 0x50, 0x4e, 0x47]) : Buffer.from([0xff, 0xd8, 0xff]);
      writeFileSync(join(dir, file), Buffer.concat([head, Buffer.from(p.marker)]));
    }
    mock = await startMockOllama();
    mock.models = ['good:1b', 'bad:1b'];
    mock.running = [{ name: 'good:1b', size: 4 * 1024 ** 3, size_vram: 3 * 1024 ** 3 }];
    mock.chat = (body) => {
      const model = body.model as string;
      const image = Buffer.from(((body.messages as Array<{ images?: string[] }>)[1]?.images?.[0]) ?? '', 'base64').toString('latin1');
      const photo = Object.values(photos).find((p) => image.includes(p.marker));
      const truth = photo?.he || photo?.en || '';
      if (model === 'good:1b') {
        return chatReply({ name: truth, brand: 'x', type: 'x', size: '1', visibleText: truth, selfConfidence: 0.9 });
      }
      // bad model: one invalid reply, one wrong product, the rest right
      if (image.includes('PHOTO-COLA')) return { raw: 'I think it is a drink' };
      if (image.includes('PHOTO-CHIPS')) return chatReply({ name: 'Orange juice', brand: '', type: '', size: '', visibleText: '', selfConfidence: 0.9 });
      return chatReply({ name: truth, brand: '', type: '', size: '', visibleText: truth, selfConfidence: 0.7 });
    };
  });
  afterAll(async () => {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const labels = Object.entries(photos).map(([file, p]) => ({ file, nameHe: p.he, nameEn: p.en }));

  it('measures accuracy per language, JSON failures, latency, VRAM, and skips a model that is not pulled', async () => {
    const reports = await runBenchmark({ dir, labels, models: ['good:1b', 'bad:1b', 'absent:7b'], ollamaUrl: mock.url, timeoutMs: 5000 });
    const [good, bad, absent] = reports.map(summarize);

    expect(good).toMatchObject({ model: 'good:1b', available: true, photos: 4, accuracy: 1, accuracyHe: 1, accuracyEn: 1, jsonFailureRate: 0, errorRate: 0 });
    expect(good?.firstCallMs).not.toBeNull();
    expect(good?.p95Ms).toBeGreaterThanOrEqual(good?.p50Ms ?? 0);
    expect(good?.vramGb).toBeCloseTo(3, 5);
    expect(good?.offloadedShare).toBeCloseTo(0.25, 5); // a quarter of the model runs on the CPU

    expect(bad).toMatchObject({ available: true, photos: 4, jsonFailureRate: 0.25 });
    expect(bad?.accuracy).toBeCloseTo(0.5, 5); // milk + tahini right, cola unreadable, chips wrong
    expect(bad?.vramGb).toBeNull(); // not reported as loaded by /api/ps in this mock

    expect(absent).toMatchObject({ model: 'absent:7b', available: false });
    // Models were unloaded before each candidate (keep_alive: 0), so the memory numbers belong to one model.
    const unloads = mock.requests.filter((r) => r.path === '/api/generate');
    expect(unloads.some((r) => r.body?.keep_alive === 0 && r.body?.model === 'good:1b')).toBe(true);
    // Same prompt and schema as the app.
    const chat = mock.requests.find((r) => r.path === '/api/chat')?.body as { format?: { required?: string[] }; keep_alive?: string };
    expect(chat.format?.required).toContain('selfConfidence');
    expect(chat.keep_alive).toBe('30m');
  });

  it('renders the Markdown table, both CSVs and the threshold calibration', async () => {
    mock.requests.length = 0;
    const reports = await runBenchmark({ dir, labels, models: ['good:1b', 'bad:1b', 'absent:7b'], ollamaUrl: mock.url, timeoutMs: 5000, warmup: false });
    expect(reports[0]?.firstCallMs).toBeNull();
    const summaries = reports.map(summarize);

    const table = markdownTable(summaries);
    expect(table).toContain('| good:1b | 4 | 100% | 100% | 100% | 0% | 0% |');
    expect(table).toContain('3.0 GB');
    expect(table).toContain('| absent:7b | not pulled in Ollama (skipped)');
    expect(table.split('\n')).toHaveLength(5);

    expect(summaryCsv(summaries).split('\n')[0]).toBe('model,available,photos,accuracy,accuracy_he,accuracy_en,json_failure_rate,error_rate,p50_ms,p95_ms,first_call_ms,vram_gb,off_gpu_share');
    expect(summaryCsv(summaries).split('\n')).toHaveLength(4);
    const details = detailsCsv(reports).split('\n');
    expect(details[0]).toBe('model,file,outcome,latency_ms,name,sim_he,sim_en,correct,score,level');
    expect(details).toHaveLength(1 + 4 + 4); // header + 4 photos per available model
    expect(details.join('\n')).toContain('INVALID_JSON');

    const calibration = calibrationTable(reports[0]?.results ?? []);
    expect(calibration).toContain('| Score at least | Answers | Coverage | Precision |');
    expect(calibration).toContain('| 0.40 | 4 | 100% | 100% |');
  });

  it('a photo that is not an image type, and an unreachable Ollama, are clear errors', async () => {
    await expect(runBenchmark({ dir, labels: [{ file: 'notes.txt', nameHe: 'x', nameEn: '' }], models: ['good:1b'], ollamaUrl: mock.url, timeoutMs: 1000 })).rejects.toThrow();
    await expect(runBenchmark({ dir, labels, models: ['good:1b'], ollamaUrl: 'http://127.0.0.1:1', timeoutMs: 1000 })).rejects.toThrow(/not reachable/);
  });
});
