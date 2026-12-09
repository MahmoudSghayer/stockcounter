/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setSetting } from '../src/db/app-settings.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createUserAndLogin, opId, setupInventory } from './helpers/fixtures.js';
import { GOOD_ANSWER, chatReply, startMockOllama } from './helpers/mock-ollama.js';
import type { MockOllama } from './helpers/mock-ollama.js';

/**
 * PROOF that a product photo is never stored: not as a file under DATA_DIR, not as a temp file, not in the database.
 * The photo carries a unique marker; after every kind of upload (accepted, failed, rejected, too big) nothing on the
 * disk that changed during the test contains that marker, and the database has no column that could hold bytes.
 */

const MARKER = `PHOTO-MARKER-${randomUUID()}`;
const markerBytes = Buffer.from(MARKER);

function photo(): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0'),
    markerBytes,
    randomBytes(200_000), // a realistic size, so any streaming-to-disk threshold would be crossed
    Buffer.from([0xff, 0xd9]),
  ]);
}

/** Every file under `dir` (depth-limited; unreadable folders are skipped). */
function walk(dir: string, depth = 4, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (depth > 0) walk(full, depth - 1, out);
    } else out.push(full);
  }
  return out;
}

/** Files modified since `since` (ms) that contain `needle`. Big files are skipped (a photo is far smaller). */
function filesContaining(dir: string, needle: Buffer, since: number): string[] {
  const hits: string[] = [];
  for (const file of walk(dir)) {
    try {
      const stat = statSync(file);
      if (stat.mtimeMs < since || stat.size > 64 * 1024 * 1024) continue;
      if (readFileSync(file).includes(needle)) hits.push(file);
    } catch {
      // a temp file that vanished or is locked by another program is not ours
    }
  }
  return hits;
}

let mock: MockOllama;
let t: TestApp;
let dataDir: string;

beforeAll(async () => {
  mock = await startMockOllama();
  mock.running = [{ name: 'qwen2.5vl:3b', size: 3_000_000_000, size_vram: 3_000_000_000 }]; // loaded: photos are answered at once
  dataDir = mkdtempSync(join(tmpdir(), 'sc-noimg-data-'));
  t = await createTestApp({ config: { ollamaUrl: mock.url, dataDir } });
  await setSetting(t.prisma, 'ai.enabled', true, null); // off by default: this test is about the module switched on
});
afterAll(async () => {
  await t.close();
  await mock.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('no product photo is ever stored', () => {
  it('leaves no file under DATA_DIR or the OS temp folder, and nothing in the database', async () => {
    const since = Date.now() - 2000;
    const { agent, user } = await setupInventory(t, { barcode: '7290000000600' });
    const image = photo();
    const upload = (buffer: Buffer, type = 'image/jpeg') => agent.post('/api/ai/recognize').attach('image', buffer, { filename: 'p.jpg', contentType: type });

    // 1. accepted and recognised; 2. the model answers garbage; 3. Ollama is slow to say no; 4. rejected as not an image;
    // 5. refused as too big; 6. the product is created from the suggestion.
    const ok = await upload(image);
    expect(ok.body.level).toBe('HIGH');
    mock.chat = { raw: 'definitely not json' };
    expect((await upload(image)).body.failReason).toBe('INVALID_RESPONSE');
    mock.chat = chatReply(GOOD_ANSWER);
    expect((await upload(Buffer.concat([Buffer.from('plain text '), markerBytes]), 'text/plain')).status).toBe(400);
    const tooBig = await upload(Buffer.concat([image, Buffer.alloc(5 * 1024 * 1024)]));
    expect(tooBig.status).toBe(413);
    const created = await agent.post('/api/products').send({
      clientOpId: opId(),
      barcode: '7290000000601',
      name: 'Milk',
      unitPriceAgorot: 600,
      source: 'SCAN',
      method: 'CAMERA',
      aiEventId: ok.body.eventId,
    });
    expect(created.status).toBe(201);

    // The photo went to Ollama (that is the point) but is not echoed back by any response.
    const sent = mock.requests.find((r) => r.path === '/api/chat')?.body as { messages: Array<{ images?: string[] }> };
    expect(Buffer.from(sent.messages[1]?.images?.[0] ?? '', 'base64').includes(markerBytes)).toBe(true);
    expect(JSON.stringify([ok.body, created.body])).not.toContain(MARKER);
    expect(JSON.stringify(ok.body)).not.toContain(image.subarray(0, 48).toString('base64'));

    // --- the disk ---
    // A canary proves the search is not blind: a file WITH the marker is found, then removed.
    const canary = join(tmpdir(), `sc-canary-${randomUUID()}.bin`);
    writeFileSync(canary, markerBytes);
    expect(filesContaining(tmpdir(), markerBytes, since)).toEqual([canary]);
    rmSync(canary);
    expect(filesContaining(tmpdir(), markerBytes, since)).toEqual([]);
    expect(walk(dataDir)).toEqual([]); // DATA_DIR gained no file at all (no upload folder, no cache)
    expect(existsSync(join(dataDir, 'uploads'))).toBe(false);

    // --- the database ---
    const raw = Buffer.concat(['', '-wal'].map((suffix) => (existsSync(`${t.dbFile}${suffix}`) ? readFileSync(`${t.dbFile}${suffix}`) : Buffer.alloc(0))));
    expect(raw.includes(markerBytes)).toBe(false);
    expect(raw.includes(Buffer.from(image.subarray(0, 48).toString('base64')))).toBe(false);

    const events = await t.prisma.auditEvent.findMany({ where: { userId: user.id } });
    expect(events.length).toBeGreaterThan(2);
    expect(JSON.stringify(events)).not.toContain(MARKER);
    const aiRow = events.find((e) => e.action === 'AI_RECOGNITION');
    expect(JSON.parse(aiRow?.meta ?? '{}')).toMatchObject({ imageBytes: image.length }); // only the SIZE is kept

    // No table has a column that could hold image bytes (BLOB), and no column is named like one.
    const db = new Database(t.dbFile, { readonly: true });
    try {
      // The barcode-reference search index (session E) is an FTS5 table: SQLite keeps its index pages in internal shadow tables
      // `BarcodeReferenceFts_data` (a BLOB `block`), `_idx`, `_docsize`, `_config` and `_content`. That is search-index data of product
      // NAMES, never a photo, so the shadow tables are not part of this check; every other table still is.
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>
      ).filter(({ name }) => !/^BarcodeReferenceFts(World)?(_|$)/.test(name)); // both search indexes (near and world)
      expect(tables.length).toBeGreaterThan(5);
      for (const { name } of tables) {
        const columns = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; type: string }>;
        for (const column of columns) {
          expect(column.type.toUpperCase(), `${name}.${column.name}`).not.toContain('BLOB');
          expect(column.name, `${name}.${column.name}`).not.toMatch(/image|photo|picture|thumbnail/i);
        }
      }
    } finally {
      db.close();
    }
  }, 90_000); // it walks the whole OS temp folder (depth 4): slow on a busy laptop with a big temp folder

  it('the upload handler uses memory storage and is the only reader of the photo', () => {
    // A second, independent check on the code itself: no disk storage anywhere in the AI module.
    const dir = join(import.meta.dirname, '..', 'src', 'modules', 'ai');
    const source = walk(dir)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    expect(source).toContain('multer.memoryStorage()');
    expect(source).not.toMatch(/diskStorage|writeFile|createWriteStream|appendFile|mkdtemp|copyFile|\bdest\s*:/);
  });

  it('a non-admin counter gets the same behaviour (nothing user-specific writes the photo)', async () => {
    const { agent } = await createUserAndLogin(t, { role: 'COUNTER' });
    const since = Date.now() - 1000;
    const res = await agent.post('/api/ai/recognize').attach('image', photo(), { filename: 'p.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(200);
    expect(filesContaining(tmpdir(), markerBytes, since)).toEqual([]);
    expect(walk(dataDir)).toEqual([]);
  });
});
