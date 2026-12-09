/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REFERENCE_ATTRIBUTIONS, AI_RESPONSE_JSON_SCHEMA } from '@stockcounter/shared';
import type { ReferenceHit } from '@stockcounter/shared';
import { setSetting } from '../src/db/app-settings.js';
import { createOllamaClient } from '../src/modules/ai/ollama.js';
import { hasUnexpectedScript, isPlaceholder, scoreSuggestion } from '../src/modules/ai/scoring.js';
import { aiService } from '../src/modules/ai/service.js';
import type { ReferenceLookup } from '../src/modules/reference/lookup.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createUserAndLogin, opId, setupInventory } from './helpers/fixtures.js';
import { GOOD_ANSWER, chatReply, startMockOllama } from './helpers/mock-ollama.js';
import type { MockOllama } from './helpers/mock-ollama.js';

/** Bytes that start like a JPEG (the server checks the magic bytes, the mock never decodes). */
function jpeg(marker = 'photo'): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0'), Buffer.from(marker), Buffer.from([0xff, 0xd9])]);
}

const LOADED = { name: 'qwen2.5vl:3b', size: 3_000_000_000, size_vram: 3_000_000_000 };
let searchResults: ReferenceHit[] = [];
const reference: ReferenceLookup = {
  lookupBarcode: () => Promise.resolve([]),
  searchByName: () => Promise.resolve(searchResults),
};

let mock: MockOllama;
let t: TestApp;
let agent: Awaited<ReturnType<typeof createUserAndLogin>>['agent'];
let userId: string;

beforeAll(async () => {
  mock = await startMockOllama();
  t = await createTestApp({ config: { ollamaUrl: mock.url }, reference });
  const login = await createUserAndLogin(t);
  agent = login.agent;
  userId = login.user.id;
  await createCountSession(t, userId);
});
afterAll(async () => {
  await t.close();
  await mock.close();
});
beforeEach(async () => {
  mock.chat = chatReply(GOOD_ANSWER);
  mock.models = ['qwen2.5vl:3b'];
  mock.tagsDown = false;
  mock.running = [LOADED]; // the model is in memory: photos are answered at once
  mock.generateDelayMs = 0;
  mock.requests.length = 0;
  searchResults = [];
  await t.prisma.appSetting.deleteMany({ where: { key: { startsWith: 'ai.' } } });
  // The AI is OFF by default now (the owner removed it from the app); these tests are about the module switched ON.
  await setSetting(t.prisma, 'ai.enabled', true, null);
});

const recognize = (buffer = jpeg(), fields: Record<string, string> = {}) => {
  const req = agent.post('/api/ai/recognize').attach('image', buffer, { filename: 'p.jpg', contentType: 'image/jpeg' });
  for (const [key, value] of Object.entries(fields)) void req.field(key, value);
  return req;
};
const chatCalls = () => mock.requests.filter((r) => r.path === '/api/chat');
const aiEvents = () => t.prisma.auditEvent.findMany({ where: { action: 'AI_RECOGNITION' }, orderBy: { createdAt: 'asc' } });

describe('POST /api/ai/recognize: HIGH / LOW / FAIL', () => {
  it('HIGH: a confident, self-consistent answer is accepted (editable), with the audit event and the exact Ollama request', async () => {
    const image = jpeg('high-case');
    const res = await recognize(image, { barcode: '7290000000099' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      level: 'HIGH',
      failReason: null,
      model: 'qwen2.5vl:3b',
      suggestion: { name: 'חלב תנובה 3%', brand: 'תנובה', size: '1 ליטר' },
      proposedName: 'חלב תנובה 3% 1 ליטר',
    });
    expect(res.body.score).toBeGreaterThanOrEqual(0.8);
    expect(typeof res.body.latencyMs).toBe('number');

    // What went to Ollama: structured output, keep_alive, bilingual prompt, the photo as base64 and nothing else.
    const call = chatCalls().at(-1)?.body as {
      model: string;
      stream: boolean;
      keep_alive: string;
      format: { required: string[] };
      messages: Array<{ role: string; content: string; images?: string[] }>;
    };
    expect(call.model).toBe('qwen2.5vl:3b');
    expect(call.stream).toBe(false);
    expect(call.keep_alive).toBe('30m');
    expect(call.format).toEqual(JSON.parse(JSON.stringify(AI_RESPONSE_JSON_SCHEMA)));
    expect(call.format.required).toEqual(['name', 'brand', 'type', 'size', 'visibleText', 'selfConfidence']);
    expect(call.messages[0]?.role).toBe('system');
    expect(call.messages[0]?.content).toMatch(/[֐-׿]/); // Hebrew
    expect(call.messages[0]?.content).toMatch(/JSON/);
    expect(call.messages[1]?.images).toEqual([image.toString('base64')]);

    // The audit event: suggestion, score, model, latency (and no photo).
    const [event] = await aiEvents();
    expect(res.body.eventId).toBe(event?.id);
    expect(event).toMatchObject({ userId, barcode: '7290000000099', method: 'AI' });
    expect(JSON.parse(event?.newValue ?? '{}')).toMatchObject({ level: 'HIGH', suggestion: { name: 'חלב תנובה 3%' }, proposedName: 'חלב תנובה 3% 1 ליטר' });
    expect(JSON.parse(event?.meta ?? '{}')).toMatchObject({ model: 'qwen2.5vl:3b', imageBytes: image.length });
    expect(JSON.parse(event?.meta ?? '{}').latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('LOW: a plausible but thin answer must be confirmed or corrected', async () => {
    mock.chat = chatReply({ name: 'מוצר חלבי', brand: '', type: '', size: '', visibleText: 'מוצר חלבי', selfConfidence: 0.6 });
    const res = await recognize();
    expect(res.body).toMatchObject({ level: 'LOW', failReason: null, proposedName: 'מוצר חלבי' });
    expect(res.body.score).toBeGreaterThanOrEqual(0.4);
    expect(res.body.score).toBeLessThan(0.8);
  });

  it("the model's own confidence alone can never make HIGH", async () => {
    mock.chat = chatReply({ name: 'Cola', brand: '', type: '', size: '', visibleText: '', selfConfidence: 1 });
    const res = await recognize();
    expect(res.body.level).toBe('LOW');
    expect(res.body.score).toBeLessThan(0.8);
  });

  it('FAIL: an empty or placeholder name, or a hopeless score, means type it manually', async () => {
    mock.chat = chatReply({ name: '', brand: '', type: '', size: '', visibleText: '', selfConfidence: 0 });
    const empty = await recognize();
    expect(empty.body).toMatchObject({ level: 'FAIL', failReason: 'LOW_QUALITY', proposedName: null, score: 0 });

    mock.chat = chatReply({ name: 'לא ידוע', brand: 'x', type: '', size: '1 L', visibleText: 'לא ידוע', selfConfidence: 0.99 });
    const placeholder = await recognize();
    expect(placeholder.body).toMatchObject({ level: 'FAIL', failReason: 'LOW_QUALITY' });
    expect(placeholder.body.eventId).toBeTruthy(); // still audited
  });

  it('FAIL: text that is not the requested JSON', async () => {
    mock.chat = { raw: 'Sorry, I cannot help with that.' };
    expect((await recognize()).body).toMatchObject({ level: 'FAIL', failReason: 'INVALID_RESPONSE', suggestion: null });
    mock.chat = { json: { model: 'mock', message: { role: 'assistant', content: 'not json at all' } } };
    expect((await recognize()).body).toMatchObject({ level: 'FAIL', failReason: 'INVALID_RESPONSE' });
    mock.chat = { json: { model: 'mock' } };
    expect((await recognize()).body).toMatchObject({ level: 'FAIL', failReason: 'INVALID_RESPONSE' });
  });

  it('accepts a confidence given as a percentage and JSON wrapped in a code fence', async () => {
    mock.chat = { json: { message: { role: 'assistant', content: `\`\`\`json\n${JSON.stringify({ ...GOOD_ANSWER, selfConfidence: 95 })}\n\`\`\`` } } };
    expect((await recognize()).body).toMatchObject({ level: 'HIGH' });
  });

  it('enriches brand and size from the reference table by fuzzy name match, and ignores unrelated names', async () => {
    mock.chat = chatReply({ name: 'חלב תנובה 3%', brand: '', type: 'חלב', size: '', visibleText: 'חלב תנובה 3%', selfConfidence: 0.9 });
    const related: ReferenceHit = {
      gtin: '7290000000012',
      source: 'PRICE_FILE',
      name: 'חלב תנובה 3% 1 ליטר',
      brand: 'תנובה',
      sizeText: '1 ליטר',
      attribution: REFERENCE_ATTRIBUTIONS.PRICE_FILE,
      live: false,
    };
    const unrelated: ReferenceHit = { ...related, gtin: '7290000000029', name: 'שמפו הד אנד שולדרס' };
    searchResults = [unrelated, related];
    const res = await recognize();
    expect(res.body.enrichment).toMatchObject({ gtin: '7290000000012', brand: 'תנובה', sizeText: '1 ליטר' });
    expect(res.body.proposedName).toBe('חלב תנובה 3% 1 ליטר');

    searchResults = [unrelated];
    expect((await recognize()).body.enrichment).toBeNull();
  });
});

describe('POST /api/ai/recognize: Ollama trouble degrades to manual entry', () => {
  it('timeout: no answer within ai.timeoutMs is a FAIL/TIMEOUT, not a hung request', async () => {
    await setSetting(t.prisma, 'ai.timeoutMs', 1000, null);
    mock.chat = { ...chatReply(GOOD_ANSWER), delayMs: 1800 };
    const started = Date.now();
    const res = await recognize();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ level: 'FAIL', failReason: 'TIMEOUT', suggestion: null });
    expect(Date.now() - started).toBeLessThan(1700);
    expect(res.body.eventId).toBeTruthy();
  });

  it('Ollama not running: FAIL/UNAVAILABLE, and the status endpoint says so', async () => {
    const down = await createTestApp({ config: { ollamaUrl: 'http://127.0.0.1:1' } });
    await setSetting(down.prisma, 'ai.enabled', true, null);
    try {
      const { agent: a } = await createUserAndLogin(down);
      const res = await a.post('/api/ai/recognize').attach('image', jpeg(), { filename: 'p.jpg', contentType: 'image/jpeg' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ level: 'FAIL', failReason: 'UNAVAILABLE', suggestion: null, proposedName: null });
      const status = await a.get('/api/ai/status?fresh=true');
      expect(status.body).toMatchObject({ enabled: true, reachable: false, modelPresent: false, model: 'qwen2.5vl:3b' });
    } finally {
      await down.close();
    }
  });

  it('model not pulled: FAIL/MODEL_MISSING', async () => {
    mock.chat = { status: 404, json: { error: "model 'qwen2.5vl:3b' not found" } };
    expect((await recognize()).body).toMatchObject({ level: 'FAIL', failReason: 'MODEL_MISSING' });
  });

  it('an HTTP error from Ollama is UNAVAILABLE', async () => {
    mock.chat = { status: 500, json: { error: 'boom' } };
    expect((await recognize()).body).toMatchObject({ level: 'FAIL', failReason: 'UNAVAILABLE' });
  });

  it('ai.enabled = false: no call to Ollama, no event', async () => {
    await setSetting(t.prisma, 'ai.enabled', false, null);
    const before = (await aiEvents()).length;
    const res = await recognize();
    expect(res.body).toMatchObject({ level: 'FAIL', failReason: 'DISABLED', eventId: null });
    expect(chatCalls()).toHaveLength(0);
    expect(await aiEvents()).toHaveLength(before);
  });

  it('the model comes from the ai.model setting when the owner set one, else OLLAMA_MODEL', async () => {
    await setSetting(t.prisma, 'ai.model', 'gemma3:4b', null);
    await recognize();
    expect((chatCalls().at(-1)?.body as Record<string, unknown>).model).toBe('gemma3:4b');
  });

  it('thresholds are settings: raising the high threshold turns the same answer from HIGH to LOW', async () => {
    await setSetting(t.prisma, 'ai.highThreshold', 0.99, null);
    expect((await recognize()).body.level).toBe('LOW');
    // A misordered pair (low above high) collapses to one threshold instead of producing an unreachable HIGH.
    await setSetting(t.prisma, 'ai.highThreshold', 0.5, null);
    await setSetting(t.prisma, 'ai.lowThreshold', 0.9, null);
    expect((await recognize()).body.level).toBe('HIGH');
  });
});

describe('GET /api/ai/status', () => {
  it('reports reachable + model present, then model missing, then Ollama down', async () => {
    expect((await agent.get('/api/ai/status?fresh=true')).body).toMatchObject({ enabled: true, reachable: true, modelPresent: true, model: 'qwen2.5vl:3b' });
    mock.models = ['llama3.2-vision:11b'];
    expect((await agent.get('/api/ai/status?fresh=true')).body).toMatchObject({ reachable: true, modelPresent: false });
    mock.tagsDown = true;
    expect((await agent.get('/api/ai/status?fresh=true')).body).toMatchObject({ reachable: false, modelPresent: false });
  });

  it('reports a disabled AI without calling Ollama, and needs a login', async () => {
    await setSetting(t.prisma, 'ai.enabled', false, null);
    mock.requests.length = 0;
    expect((await agent.get('/api/ai/status?fresh=true')).body).toMatchObject({ enabled: false, reachable: false });
    expect(mock.requests).toHaveLength(0);
    expect((await t.agent().get('/api/ai/status')).status).toBe(401);
  });
});

describe('the upload is validated before anything happens', () => {
  it('rejects a missing photo, a non-image, a lying content type and an oversized photo', async () => {
    const none = await agent.post('/api/ai/recognize').field('barcode', '123');
    expect(none.status).toBe(400);

    const text = await agent.post('/api/ai/recognize').attach('image', Buffer.from('hello'), { filename: 'a.txt', contentType: 'text/plain' });
    expect(text.status).toBe(400);
    expect(text.body.error.code).toBe('VALIDATION_ERROR');

    const lying = await agent.post('/api/ai/recognize').attach('image', Buffer.from('<?php echo 1;'), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(lying.status).toBe(400);

    const pngAsJpeg = await agent
      .post('/api/ai/recognize')
      .attach('image', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(pngAsJpeg.status).toBe(400);

    const huge = Buffer.concat([jpeg(), Buffer.alloc(5 * 1024 * 1024 + 1024)]);
    const big = await agent.post('/api/ai/recognize').attach('image', huge, { filename: 'big.jpg', contentType: 'image/jpeg' });
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(chatCalls()).toHaveLength(0);
  });

  it('accepts PNG and WebP too, and needs a login', async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
    expect((await agent.post('/api/ai/recognize').attach('image', png, { filename: 'a.png', contentType: 'image/png' })).status).toBe(200);
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
    expect((await agent.post('/api/ai/recognize').attach('image', webp, { filename: 'a.webp', contentType: 'image/webp' })).status).toBe(200);
    expect((await t.agent().post('/api/ai/recognize').attach('image', jpeg(), { filename: 'p.jpg', contentType: 'image/jpeg' })).status).toBe(401);
  });
});

describe('PRODUCT_CREATE keeps the AI link (suggested vs accepted name)', () => {
  it('records the AI event id and the accepted name in the PRODUCT_CREATE meta', async () => {
    const { agent: counter, user } = await setupInventory(t, { barcode: '7290000000500' });
    const ai = await counter.post('/api/ai/recognize').attach('image', jpeg(), { filename: 'p.jpg', contentType: 'image/jpeg' });
    expect(ai.body.level).toBe('HIGH');
    const created = await counter.post('/api/products').send({
      clientOpId: opId(),
      barcode: '7290000000501',
      name: 'חלב תנובה 3% 1 ליטר (אריזה חדשה)',
      unitPriceAgorot: 650,
      source: 'SCAN',
      method: 'CAMERA',
      aiEventId: ai.body.eventId,
    });
    expect(created.status).toBe(201);
    const row = await t.prisma.auditEvent.findFirst({ where: { action: 'PRODUCT_CREATE', productId: created.body.product.id } });
    expect(row?.userId).toBe(user.id);
    expect(JSON.parse(row?.meta ?? '{}')).toEqual({
      ai: { eventId: ai.body.eventId, suggestedName: 'חלב תנובה 3% 1 ליטר', acceptedName: 'חלב תנובה 3% 1 ליטר (אריזה חדשה)', level: 'HIGH' },
    });
  });

  it('a product made without AI has no ai meta; a foreign or non-AI event id is refused', async () => {
    const { agent: counter, session } = await setupInventory(t, { barcode: '7290000000510' });
    const plain = await counter.post('/api/products').send({ clientOpId: opId(), barcode: '7290000000511', name: 'Plain', unitPriceAgorot: 100 });
    expect(plain.status).toBe(201);
    const plainRow = await t.prisma.auditEvent.findFirst({ where: { action: 'PRODUCT_CREATE', productId: plain.body.product.id } });
    expect(plainRow?.meta).toBeNull();

    const ai = await counter.post('/api/ai/recognize').attach('image', jpeg(), { filename: 'p.jpg', contentType: 'image/jpeg' });
    const other = await createUserAndLogin(t);
    const stolen = await other.agent
      .post('/api/products')
      .send({ clientOpId: opId(), barcode: '7290000000512', name: 'X', unitPriceAgorot: 100, aiEventId: ai.body.eventId });
    expect(stolen.status).toBe(422);

    const scanEvent = await t.prisma.auditEvent.findFirst({ where: { countSessionId: session.id, action: 'PRODUCT_CREATE' } });
    const wrongKind = await counter
      .post('/api/products')
      .send({ clientOpId: opId(), barcode: '7290000000513', name: 'Y', unitPriceAgorot: 100, aiEventId: scanEvent?.id });
    expect(wrongKind.status).toBe(422);
    expect(await t.prisma.product.count({ where: { primaryBarcode: { in: ['7290000000512', '7290000000513'] } } })).toBe(0);
  });
});

describe('what the real model really does (measured on this PC) and how the score reacts', () => {
  const answer = (overrides: Record<string, unknown>) => chatReply({ ...GOOD_ANSWER, ...overrides });

  it('a BLANK image answered "Not specified" everywhere with confidence 0.95 is a FAIL, never a suggestion', async () => {
    mock.chat = chatReply({ name: 'Not specified', brand: 'Not specified', type: 'Not specified', size: 'Not specified', visibleText: 'Not specified', selfConfidence: 0.95 });
    const res = await recognize();
    expect(res.body).toMatchObject({ level: 'FAIL', failReason: 'LOW_QUALITY', score: 0, proposedName: null });
    expect(res.body.eventId).toBeTruthy();
  });

  it('Hebrew mis-transliterated into Cyrillic ("80 грам") with selfConfidence 1 cannot be HIGH; the same answer in Hebrew is', async () => {
    const bamba = { name: 'BAMBA peanut snack', brand: 'BAMBA', type: 'snack', visibleText: 'אסם | במבה | BAMBA peanut snack | 80 גרם', selfConfidence: 1 };
    mock.chat = answer({ ...bamba, size: '80 грам' });
    const cyrillic = await recognize();
    expect(cyrillic.body.level).toBe('LOW');
    expect(cyrillic.body.score).toBeLessThan(0.8);

    mock.chat = answer({ ...bamba, size: '80 גרם' });
    const hebrew = await recognize();
    expect(hebrew.body.level).toBe('HIGH');
    expect(Number(hebrew.body.score)).toBeGreaterThan(Number(cyrillic.body.score));
  });

  it('a NAME written in Cyrillic (or any script that is not Hebrew/Latin) is a FAIL', async () => {
    mock.chat = answer({ name: 'Молоко Тнува', brand: 'Тнува', size: '1 л', visibleText: 'Молоко | Тнува', selfConfidence: 0.99 });
    expect((await recognize()).body).toMatchObject({ level: 'FAIL', failReason: 'LOW_QUALITY', proposedName: null });
  });

  it('a reference-table match is strong evidence: it lifts a LOW answer to HIGH and supplies the missing brand and size', async () => {
    mock.chat = answer({ name: 'חלב תנובה 3%', brand: '', size: '', visibleText: 'חלב תנובה 3%', selfConfidence: 0.7 });
    const without = await recognize();
    expect(without.body.level).toBe('LOW');

    searchResults = [
      { gtin: '7290000000012', source: 'PRICE_FILE', name: 'חלב תנובה 3% 1 ליטר', brand: 'תנובה', sizeText: '1 ליטר', attribution: REFERENCE_ATTRIBUTIONS.PRICE_FILE, live: false },
    ];
    const boosted = await recognize();
    expect(boosted.body.level).toBe('HIGH');
    expect(Number(boosted.body.score)).toBeGreaterThan(Number(without.body.score) + 0.15);
    expect(boosted.body.enrichment).toMatchObject({ gtin: '7290000000012' });
    expect(boosted.body.proposedName).toBe('חלב תנובה 3% 1 ליטר');
    const event = await t.prisma.auditEvent.findUnique({ where: { id: boosted.body.eventId } });
    expect(JSON.parse(event?.newValue ?? '{}').enrichment).toMatchObject({ gtin: '7290000000012', similarity: expect.any(Number) });
  });

  it('a near-exact reference match supplies the PROPER name (the reference wording replaces the AI\'s)', async () => {
    mock.chat = answer({ name: 'חלב תנובה', brand: 'תנובה', size: '1 ליטר', visibleText: 'חלב תנובה 1 ליטר', selfConfidence: 0.6 });
    searchResults = [
      { gtin: '7290000000012', source: 'PRICE_FILE', name: 'חלב תנובה 3% 1 ליטר', brand: 'תנובה', sizeText: '1 ליטר', attribution: REFERENCE_ATTRIBUTIONS.PRICE_FILE, live: false },
    ];
    expect((await recognize()).body.proposedName).toBe('חלב תנובה 3% 1 ליטר');
  });

  it('the reference search is also tried with the brand and the printed texts, not only the name', async () => {
    const queries: string[] = [];
    const spy = { lookupBarcode: (...args) => reference.lookupBarcode(...args), searchByName: (q: string) => { queries.push(q); return Promise.resolve(searchResults); } } satisfies ReferenceLookup;
    const own = await createTestApp({ config: { ollamaUrl: mock.url }, reference: spy });
    await setSetting(own.prisma, 'ai.enabled', true, null);
    try {
      const login = await createUserAndLogin(own);
      mock.chat = answer({ name: 'Cola Zero', brand: 'Coca-Cola', visibleText: 'Coca-Cola | Cola Zero | 330 ml' });
      await login.agent.post('/api/ai/recognize').attach('image', jpeg(), { filename: 'p.jpg', contentType: 'image/jpeg' });
      expect(queries).toEqual(expect.arrayContaining(['Cola Zero', 'Coca-Cola Cola Zero', 'Coca-Cola']));
    } finally {
      await own.close();
    }
  });
});

describe('warming the model up (the first load into the GPU took minutes on this PC)', () => {
  it('while the model is not loaded nothing is sent: FAIL/WARMING_UP at once, one single load is started', async () => {
    mock.running = []; // pulled, but not in memory
    mock.generateDelayMs = 400;
    const first = await recognize();
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ level: 'FAIL', failReason: 'WARMING_UP', suggestion: null, eventId: null });
    const second = await recognize();
    expect(second.body.failReason).toBe('WARMING_UP');
    expect(chatCalls()).toHaveLength(0);
    const loads = mock.requests.filter((r) => r.path === '/api/generate');
    expect(loads).toHaveLength(1); // single flight
    expect(loads[0]?.body).toMatchObject({ model: 'qwen2.5vl:3b', keep_alive: '30m' });

    // the status says so while it loads, and says "loaded" afterwards; then photos work
    expect((await agent.get('/api/ai/status?fresh=true')).body).toMatchObject({ reachable: true, modelPresent: true, loaded: false, warmingUp: true });
    mock.running = [LOADED];
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await agent.get('/api/ai/status?fresh=true')).body).toMatchObject({ loaded: true, warmingUp: false });
    expect((await recognize()).body.level).toBe('HIGH');
  });

  it('a model that is not even pulled is MODEL_MISSING (not an endless "warming up")', async () => {
    mock.models = [];
    mock.running = [];
    mock.chat = { status: 404, json: { error: "model 'qwen2.5vl:3b' not found" } };
    expect((await recognize()).body).toMatchObject({ level: 'FAIL', failReason: 'MODEL_MISSING' });
    expect(mock.requests.filter((r) => r.path === '/api/generate')).toHaveLength(0);
  });

  it('opening the status (the unknown-product sheet does) starts loading a cold model, so it is ready by the time the photo is taken', async () => {
    mock.running = [];
    await agent.get('/api/ai/status?fresh=true');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mock.requests.filter((r) => r.path === '/api/generate')).toHaveLength(1);
  });

  it('warmUp() (run at server start) loads the model and says what it did; it skips quietly when it cannot', async () => {
    const client = createOllamaClient(mock.url);
    mock.running = [LOADED];
    expect(await aiService.warmUp(t.ctx, client)).toMatch(/already loaded/);
    expect(mock.requests.filter((r) => r.path === '/api/generate')).toHaveLength(0);

    mock.running = [];
    expect(await aiService.warmUp(t.ctx, client)).toMatch(/qwen2\.5vl:3b loaded in \d+ s/);
    expect(mock.requests.filter((r) => r.path === '/api/generate')).toHaveLength(1);

    mock.models = [];
    expect(await aiService.warmUp(t.ctx, client)).toMatch(/not pulled/);
    expect(await aiService.warmUp(t.ctx, createOllamaClient('http://127.0.0.1:1'))).toMatch(/not running/);

    await setSetting(t.prisma, 'ai.enabled', false, null);
    expect(await aiService.warmUp(t.ctx, client)).toMatch(/switched off/);
  });
});

describe('scoreSuggestion (the server-side sanity checks)', () => {
  const thresholds = { high: 0.8, low: 0.4 };
  const base = { name: 'Cola Zero', brand: 'Coca-Cola', type: 'soda', size: '330 ml', visibleText: 'Coca-Cola | Cola Zero | 330 ml', selfConfidence: 0.9 };

  it('weights the self-rating 0.6 and the checks 0.4', () => {
    expect(scoreSuggestion(base, thresholds)).toMatchObject({ level: 'HIGH', score: 0.94 });
    expect(scoreSuggestion({ ...base, brand: '', size: '' }, thresholds).score).toBe(0.74);
    expect(scoreSuggestion({ ...base, visibleText: '', brand: '', size: '' }, thresholds).score).toBe(0.54);
  });

  it('a name the text does not support loses the consistency points', () => {
    const result = scoreSuggestion({ ...base, name: 'Pepsi Max', visibleText: 'Coca-Cola | 330 ml' }, thresholds);
    expect(result.breakdown.nameInVisibleText).toBe(0);
    expect(result.level).toBe('LOW');
  });

  it('treats filler words as placeholders (English and Hebrew) but not real product names', () => {
    for (const filler of ['Not specified', 'not visible', 'Unspecified', 'N/A', 'unknown', 'Unreadable text', 'לא צוין', 'לא מצוין', 'לא קריא', '', '  ']) {
      expect(isPlaceholder(filler), filler).toBe(true);
    }
    for (const real of ['Unknown Pleasures Tahini Halva Deluxe Edition 500g', 'חלב תנובה 3%', 'Coca-Cola Zero', 'שוקולד מריר']) {
      expect(isPlaceholder(real), real).toBe(false);
    }
  });

  it('flags letters of an unexpected script, and lets Arabic through only in the printed text', () => {
    expect(hasUnexpectedScript('80 грам')).toBe(true);
    expect(hasUnexpectedScript('牛乳')).toBe(true);
    expect(hasUnexpectedScript('حليب')).toBe(true);
    expect(hasUnexpectedScript('حليب', true)).toBe(false);
    expect(hasUnexpectedScript('חלב Milk 3% 1L 80 גרם')).toBe(false);
  });

  it('a foreign-script brand or size loses the check points and takes a 0.2 penalty; placeholders in brand/size count as empty', () => {
    const clean = scoreSuggestion(base, thresholds);
    const foreign = scoreSuggestion({ ...base, size: '330 мл' }, thresholds);
    expect(foreign.breakdown).toMatchObject({ foreignScript: true, sizePresent: false });
    expect(foreign.score).toBeCloseTo(clean.score - 0.1 - 0.2, 3);
    const filler = scoreSuggestion({ ...base, brand: 'Not specified', size: 'unknown' }, thresholds);
    expect(filler.breakdown).toMatchObject({ brandPresent: false, sizePresent: false, foreignScript: false });
  });

  it('rejects empty, too long and placeholder names outright', () => {
    for (const name of ['', ' ', 'x', 'unknown', 'N/A', 'Not specified', 'לא ידוע', 'Молоко', 'a'.repeat(121)]) {
      expect(scoreSuggestion({ ...base, name }, thresholds), name).toMatchObject({ level: 'FAIL', score: 0 });
    }
  });
});

describe('the AI is off by default (the owner removed it from the app)', () => {
  it('ai.enabled is false when nothing is stored, and then NOTHING calls Ollama: not the start-up warm-up, not the status, not a photo', async () => {
    await t.prisma.appSetting.deleteMany({ where: { key: { startsWith: 'ai.' } } });
    mock.requests.length = 0;

    expect(await aiService.warmUp(t.ctx)).toMatch(/switched off/);
    const status = await aiService.getStatus(t.ctx, { fresh: true });
    expect(status).toMatchObject({ enabled: false, reachable: false, modelPresent: false });
    const { agent } = await createUserAndLogin(t);
    const res = await agent.post('/api/ai/recognize').attach('image', jpeg(), { filename: 'p.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ level: 'FAIL' });
    expect(mock.requests).toHaveLength(0); // not one request reached Ollama
    const settings = await agent.get('/api/settings');
    expect(settings.body.values['ai.enabled']).toBe(false);
  });
});
