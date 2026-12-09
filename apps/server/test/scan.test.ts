/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { REFERENCE_ATTRIBUTIONS } from '@stockcounter/shared';
import type { ReferenceHit } from '@stockcounter/shared';
import type { ReferenceLookup } from '../src/modules/reference/lookup.js';
import { scanTuning } from '../src/modules/scan/service.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUser, createUserAndLogin, loginAs, opId, postQuantity, setupInventory } from './helpers/fixtures.js';

/** A valid EAN-13 from its first 12 digits (GS1 check digit appended). */
function ean13(body12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(body12[i]) * (i % 2 === 0 ? 1 : 3);
  return `${body12}${(10 - (sum % 10)) % 10}`;
}

const lookups: string[] = [];
let referenceMode: 'empty' | 'hit' | 'invalid' | 'throw' | 'slow' = 'empty';
const REF_HIT: ReferenceHit = {
  gtin: '0036000291452',
  source: 'OPEN_FOOD_FACTS',
  name: 'Tissues 100',
  brand: 'Kleenex',
  sizeText: '100 pcs',
  retailPriceAgorot: 1290,
  attribution: REFERENCE_ATTRIBUTIONS.OPEN_FOOD_FACTS,
  live: false,
};
const reference: ReferenceLookup = {
  lookupBarcode: async (gtin) => {
    lookups.push(gtin);
    if (referenceMode === 'throw') throw new Error('source exploded');
    if (referenceMode === 'slow') await new Promise((resolve) => setTimeout(resolve, 400));
    if (referenceMode === 'hit' || referenceMode === 'slow') return [{ ...REF_HIT, gtin, apiKey: 'leak-me' } as ReferenceHit];
    if (referenceMode === 'invalid') return [{ name: 'no gtin or source' } as unknown as ReferenceHit];
    return [];
  },
  searchByName: () => Promise.resolve([]),
};

let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ reference });
});
afterAll(() => t.close());
afterEach(() => {
  referenceMode = 'empty';
  lookups.length = 0;
  scanTuning.referenceTimeoutMs = 8000;
});

const scanBody = (barcode: string, extra: Record<string, unknown> = {}) => ({ clientOpId: opId('scan'), barcode, method: 'CAMERA', ...extra });
const scanEvents = (sessionId: string) => t.prisma.auditEvent.findMany({ where: { action: 'BARCODE_SCAN', countSessionId: sessionId }, orderBy: { createdAt: 'asc' } });

describe('POST /api/scan: a barcode the session knows (FOUND)', () => {
  it('returns the product, unitsPerScan and matchedBarcode, logs one BARCODE_SCAN and changes no quantity', async () => {
    const barcode = ean13('729000000001');
    const { agent, session, product, user } = await setupInventory(t, { barcode, name: 'Olive oil', quantity: 7 });
    const res = await agent.post('/api/scan').send(scanBody(barcode, { format: 'ean_13' }));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'FOUND', barcode, unitsPerScan: 1, matchedBarcode: barcode });
    expect(res.body.product).toMatchObject({ id: product.id, name: 'Olive oil', quantity: 7 });

    const events = await scanEvents(session.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ userId: user.id, productId: product.id, barcode, method: 'CAMERA', unitsPerScan: 1 });
    expect(JSON.parse(events[0]?.meta ?? '{}')).toMatchObject({ result: 'FOUND', format: 'ean_13', matchedBarcode: barcode });
    expect(res.body.eventId).toBe(events[0]?.id);
    // A scan never touches the quantity: no QTY_* event, same number.
    expect(await t.prisma.auditEvent.count({ where: { action: { startsWith: 'QTY_' }, productId: product.id } })).toBe(0);
    expect((await t.prisma.product.findUnique({ where: { id: product.id } }))?.quantity).toBe(7);
  });

  it('finds a product stored in another GS1 form of the same code (UPC-A vs EAN-13)', async () => {
    const stored13 = '0036000291452';
    const { agent } = await setupInventory(t, { barcode: stored13, name: 'Tissues' });
    const viaUpcA = await agent.post('/api/scan').send(scanBody('036000291452'));
    expect(viaUpcA.body).toMatchObject({ status: 'FOUND', matchedBarcode: stored13, barcode: '036000291452' });

    const { agent: agent2 } = await setupInventory(t, { barcode: '036000291452', name: 'Tissues 12' });
    const via13 = await agent2.post('/api/scan').send(scanBody(stored13));
    expect(via13.body).toMatchObject({ status: 'FOUND', matchedBarcode: '036000291452' });
  });

  it('a linked PACK barcode answers with the multiplier, and the pack contract still holds (packs, never amount)', async () => {
    const unit = ean13('729000000010');
    const pack = ean13('729000000011');
    const { agent, product } = await setupInventory(t, {
      barcode: unit,
      name: 'Beer 330ml',
      quantity: 12,
      packLinks: [{ barcode: pack, unitsPerScan: 6, label: '6-pack' }],
    });
    const res = await agent.post('/api/scan').send(scanBody(pack));
    expect(res.body).toMatchObject({ status: 'FOUND', unitsPerScan: 6, matchedBarcode: pack });
    expect(res.body.product.barcodes).toEqual(expect.arrayContaining([expect.objectContaining({ barcode: pack, unitsPerScan: 6, label: '6-pack' })]));

    const withAmount = await postQuantity(agent, product.id, { op: 'ADD', amount: 1, barcodeUsed: pack });
    expect(withAmount.status).toBe(400);
    const withPacks = await postQuantity(agent, product.id, { op: 'ADD', packs: 1, barcodeUsed: pack });
    expect(withPacks.status).toBe(200);
    expect(withPacks.body.qtyDelta).toBe(6);
  });

  it('manual entry is recorded as MANUAL', async () => {
    const barcode = ean13('729000000020');
    const { agent, session } = await setupInventory(t, { barcode });
    const res = await agent.post('/api/scan').send(scanBody(barcode, { method: 'MANUAL' }));
    expect(res.status).toBe(200);
    expect((await scanEvents(session.id))[0]?.method).toBe('MANUAL');
  });

  it('a retried request (same clientOpId) is logged once; different ids are separate scans', async () => {
    const barcode = ean13('729000000030');
    const { agent, session } = await setupInventory(t, { barcode });
    const body = scanBody(barcode);
    const first = await agent.post('/api/scan').send(body);
    const retry = await agent.post('/api/scan').send(body);
    expect(first.body.replayed).toBeUndefined();
    expect(retry.body).toMatchObject({ status: 'FOUND', replayed: true, eventId: first.body.eventId });
    expect(await scanEvents(session.id)).toHaveLength(1);

    await agent.post('/api/scan').send(scanBody(barcode));
    expect(await scanEvents(session.id)).toHaveLength(2);
  });
});

describe('POST /api/scan: an unknown barcode (UNKNOWN + suggestions)', () => {
  it('logs the scan and answers UNKNOWN; the reference lookup gets the NORMALIZED GTIN', async () => {
    const { agent, session } = await setupInventory(t);
    const upcA = '012345678905';
    const res = await agent.post('/api/scan').send(scanBody(upcA));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'UNKNOWN',
      barcode: upcA,
      gtin: '0012345678905',
      suggestions: { history: null, reference: [], referenceStatus: 'OK' },
    });
    expect(lookups).toEqual(['0012345678905']);
    const events = await scanEvents(session.id);
    expect(events.at(-1)).toMatchObject({ barcode: upcA, productId: null });
    expect(JSON.parse(events.at(-1)?.meta ?? '{}')).toMatchObject({ result: 'UNKNOWN' });
  });

  it('a shop-internal code (no valid GS1 check digit) skips the reference lookup', async () => {
    const { agent } = await setupInventory(t);
    const res = await agent.post('/api/scan').send(scanBody('12345'));
    expect(res.body).toMatchObject({ status: 'UNKNOWN', gtin: null, suggestions: { reference: [], referenceStatus: 'SKIPPED' } });
    expect(lookups).toEqual([]);
  });

  it('reference hits come with attribution and the retail price as a hint; extra fields never leak; bad hits are dropped', async () => {
    const { agent } = await setupInventory(t);
    referenceMode = 'hit';
    const res = await agent.post('/api/scan').send(scanBody('0036000291452'));
    const [hit] = res.body.suggestions.reference as Array<Record<string, unknown>>;
    expect(hit).toMatchObject({
      name: 'Tissues 100',
      brand: 'Kleenex',
      retailPriceAgorot: 1290,
      attribution: { label: expect.stringContaining('Open Food Facts') },
      live: false,
    });
    expect(hit).not.toHaveProperty('apiKey');

    referenceMode = 'invalid';
    const dropped = await agent.post('/api/scan').send(scanBody('0036000291452'));
    expect(dropped.body.suggestions).toMatchObject({ reference: [], referenceStatus: 'OK' });
  });

  it('a failing or too-slow reference source never fails the scan', async () => {
    const { agent } = await setupInventory(t);
    referenceMode = 'throw';
    const failed = await agent.post('/api/scan').send(scanBody('0036000291452'));
    expect(failed.status).toBe(200);
    expect(failed.body.suggestions).toMatchObject({ reference: [], referenceStatus: 'ERROR' });

    referenceMode = 'slow';
    scanTuning.referenceTimeoutMs = 50;
    const slow = await agent.post('/api/scan').send(scanBody('0036000291452'));
    expect(slow.status).toBe(200);
    expect(slow.body.suggestions).toMatchObject({ reference: [], referenceStatus: 'TIMEOUT' });
  });
});

describe('POST /api/scan: history suggestion (earlier sessions)', () => {
  it('offers the LATEST earlier product with that barcode: name, price, kind, pack size', async () => {
    const { user, agent, session } = await setupInventory(t, { barcode: ean13('729000000099') });
    const barcode = ean13('729000000040');
    const older = await createCountSession(t, user.id, { name: 'Spring count', status: 'COMPLETED' });
    await createProduct(t, { countSessionId: older.id, userId: user.id, barcode, name: 'Old name', unitPriceAgorot: 100 });
    const newer = await createCountSession(t, user.id, { name: 'Autumn count', status: 'COMPLETED' });
    await createProduct(t, { countSessionId: newer.id, userId: user.id, barcode, name: 'Cola 6x', unitPriceAgorot: 3590, kind: 'PACK', packSize: 6 });
    await t.prisma.countSession.update({ where: { id: older.id }, data: { createdAt: new Date('2026-03-01T00:00:00Z') } });
    await t.prisma.countSession.update({ where: { id: newer.id }, data: { createdAt: new Date('2026-09-01T00:00:00Z') } });
    // the session that was ACTIVE in setupInventory was completed by the fixtures; make a fresh ACTIVE one
    const active = await createCountSession(t, user.id, { name: 'Today' });
    expect(active.id).not.toBe(session.id);

    const res = await agent.post('/api/scan').send(scanBody(barcode));
    expect(res.body.status).toBe('UNKNOWN');
    expect(res.body.suggestions.history).toMatchObject({
      name: 'Cola 6x',
      unitPriceAgorot: 3590,
      kind: 'PACK',
      packSize: 6,
      sessionName: 'Autumn count',
      primaryBarcode: barcode,
      unitsPerScan: 1,
      currentSessionProduct: null,
    });
  });

  it('a barcode that was a PACK link before: reports the pack info and the unit product when it exists today', async () => {
    const { user, agent } = await setupInventory(t, { barcode: ean13('729000000098') });
    const unit = ean13('729000000050');
    const pack = ean13('729000000051');
    const old = await createCountSession(t, user.id, { name: 'Last month', status: 'COMPLETED' });
    await createProduct(t, {
      countSessionId: old.id,
      userId: user.id,
      barcode: unit,
      name: 'Beer 330ml',
      unitPriceAgorot: 490,
      packLinks: [
        { barcode: pack, unitsPerScan: 6, label: '6-pack' },
        { barcode: ean13('729000000052'), unitsPerScan: 24, label: 'crate' },
      ],
    });
    const active = await createCountSession(t, user.id, { name: 'Now' });

    const before = await agent.post('/api/scan').send(scanBody(pack));
    expect(before.body.suggestions.history).toMatchObject({
      name: 'Beer 330ml',
      unitPriceAgorot: 490,
      unitsPerScan: 6,
      packLabel: '6-pack',
      primaryBarcode: unit,
      otherPackLinks: [{ barcode: ean13('729000000052'), unitsPerScan: 24, label: 'crate' }],
      currentSessionProduct: null,
    });

    await createProduct(t, { countSessionId: active.id, userId: user.id, barcode: unit, name: 'Beer 330ml', unitPriceAgorot: 500 });
    const after = await agent.post('/api/scan').send(scanBody(pack));
    expect(after.body.suggestions.history.currentSessionProduct).toMatchObject({ primaryBarcode: unit, name: 'Beer 330ml' });
  });

  it('never suggests from the CURRENT session (that would have been FOUND) and stays empty with no history', async () => {
    const { agent } = await setupInventory(t, { barcode: ean13('729000000097') });
    const res = await agent.post('/api/scan').send(scanBody(ean13('729000000060')));
    expect(res.body.suggestions.history).toBeNull();
  });
});

describe('POST /api/scan: rules', () => {
  it('without an ACTIVE session the write is refused (409) and nothing is stored, not even the idempotency key', async () => {
    const own = await createTestApp({ reference });
    try {
      const { agent, user } = await createUserAndLogin(own);
      const body = scanBody(ean13('729000000070'));
      const refused = await agent.post('/api/scan').send(body);
      expect(refused.status).toBe(409);
      expect(refused.body.error.code).toBe('SESSION_NOT_ACTIVE');
      expect(await own.prisma.auditEvent.count({ where: { action: 'BARCODE_SCAN' } })).toBe(0);
      expect(await own.prisma.processedOperation.count()).toBe(0);

      await createCountSession(own, user.id);
      const retry = await agent.post('/api/scan').send(body);
      expect(retry.status).toBe(200);
      expect(retry.body.replayed).toBeUndefined();
    } finally {
      await own.close();
    }
  });

  it('needs a login, a clientOpId and a plausible barcode', async () => {
    const { agent } = await setupInventory(t);
    expect((await t.agent().post('/api/scan').send(scanBody('12345'))).status).toBe(401);
    expect((await agent.post('/api/scan').send({ barcode: '12345' })).status).toBe(400);
    expect((await agent.post('/api/scan').send(scanBody('has space'))).status).toBe(400);
    expect((await agent.post('/api/scan').send(scanBody('12345', { method: 'TELEPATHY' }))).status).toBe(400);
  });

  it('a non-admin counter can scan', async () => {
    const { user: admin } = await createUserAndLogin(t);
    await createCountSession(t, admin.id);
    const { user, password } = await createUser(t, { role: 'COUNTER' });
    const agent = await loginAs(t, { username: user.username, password });
    expect((await agent.post('/api/scan').send(scanBody('12345'))).status).toBe(200);
  });
});
