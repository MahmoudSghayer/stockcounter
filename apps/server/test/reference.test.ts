/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REFERENCE_ATTRIBUTIONS, STORED_REFERENCE_SOURCES } from '@stockcounter/shared';
import type { ReferenceHit } from '@stockcounter/shared';
import { setSetting } from '../src/db/app-settings.js';
import type { ReferenceLookup } from '../src/modules/reference/lookup.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createUserAndLogin } from './helpers/fixtures.js';

const DB_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+00:00$/;

interface SourceRow {
  id: string;
  enabled: boolean;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastError: string | null;
  itemCount: number;
  meta: unknown;
}

const lookups: string[] = [];
const searches: Array<{ text: string; limit: number }> = [];

function hit(overrides: Partial<ReferenceHit> = {}): ReferenceHit {
  return {
    gtin: '0036000291452',
    source: 'OPEN_FOOD_FACTS',
    name: 'Tissues 100',
    brand: 'Kleenex',
    sizeText: '100 pcs',
    attribution: REFERENCE_ATTRIBUTIONS.OPEN_FOOD_FACTS,
    live: false,
    ...overrides,
  };
}

/** A lookup that records its calls and, like a careless implementation, returns more than it should. */
const fakeLookup: ReferenceLookup = {
  lookupBarcode: (gtin) => {
    lookups.push(gtin);
    return Promise.resolve([
      { ...hit(), apiKey: 'leak-me', rawResponse: { secret: true } } as ReferenceHit,
      hit({ source: 'BARCODE_OF_ISRAEL', live: true, attribution: REFERENCE_ATTRIBUTIONS.BARCODE_OF_ISRAEL }),
    ]);
  },
  searchByName: (text, limit) => {
    searches.push({ text, limit });
    return Promise.resolve([hit({ name: 'a' }), hit({ name: 'b' }), hit({ name: 'c' })]);
  },
};

describe('reference API (/api/reference)', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;
  let counter: Awaited<ReturnType<typeof createUserAndLogin>>;

  beforeAll(async () => {
    t = await createTestApp({ reference: fakeLookup });
    admin = await createUserAndLogin(t, { username: 'root' });
    counter = await createUserAndLogin(t, { username: 'counter1', role: 'COUNTER' });
  });
  afterAll(async () => {
    await t.close();
  });

  it('requires a login for every endpoint', async () => {
    const anonymous = t.agent();
    const before = lookups.length;
    for (const res of [
      await anonymous.get('/api/reference/lookup/036000291452'),
      await anonymous.get('/api/reference/search?q=olive'),
      await anonymous.get('/api/reference/sources'),
      await anonymous.get('/api/reference/status'),
      await anonymous.post('/api/reference/sync').send({}),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
    expect(lookups.length).toBe(before);
  });

  it('lets any logged-in user look up and search, and keeps sources/status/sync to admins', async () => {
    expect((await counter.agent.get('/api/reference/lookup/036000291452')).status).toBe(200);
    expect((await counter.agent.get('/api/reference/search?q=olive')).status).toBe(200);
    for (const res of [
      await counter.agent.get('/api/reference/sources'),
      await counter.agent.get('/api/reference/status'),
      await counter.agent.post('/api/reference/sync').send({}),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect((await admin.agent.get('/api/reference/sources')).status).toBe(200);
    expect((await admin.agent.get('/api/reference/status')).status).toBe(200);
  });

  it('normalizes the barcode before it reaches the lookup (UPC-A, UPC-E, hyphens, GTIN-14)', async () => {
    const cases: Array<[string, string]> = [
      ['036000291452', '0036000291452'],
      ['0036000291452', '0036000291452'],
      ['036-000-291-452', '0036000291452'],
      ['04252614', '0042100005264'], // UPC-E → UPC-A → 13 digits
      ['96385074', '0000096385074'], // EAN-8
      ['04006381333931', '4006381333931'], // GTIN-14 with indicator 0
      ['10614141000415', '10614141000415'], // GTIN-14 with indicator 1 stays 14 digits
    ];
    for (const [typed, expected] of cases) {
      const res = await counter.agent.get(`/api/reference/lookup/${typed}`);
      expect(res.status, typed).toBe(200);
      expect(res.body.gtin, typed).toBe(expected);
      expect(lookups.at(-1), typed).toBe(expected);
    }
  });

  it('rejects an invalid barcode with 400 and never calls the lookup', async () => {
    const before = lookups.length;
    for (const bad of ['4006381333932', 'abc', '1234', '036000291453']) {
      const res = await counter.agent.get(`/api/reference/lookup/${bad}`);
      expect(res.status, bad).toBe(400);
      expect(res.body.error.code, bad).toBe('VALIDATION_ERROR');
    }
    expect(lookups.length).toBe(before);
  });

  it('returns only ReferenceHit fields: nothing from a raw API response reaches the browser', async () => {
    const res = await counter.agent.get('/api/reference/lookup/036000291452');
    expect(res.body.hits).toEqual([
      hit(),
      hit({ source: 'BARCODE_OF_ISRAEL', live: true, attribution: REFERENCE_ATTRIBUTIONS.BARCODE_OF_ISRAEL }),
    ]);
    expect(JSON.stringify(res.body)).not.toContain('leak-me');
    expect(JSON.stringify(res.body)).not.toContain('rawResponse');
  });

  it('search passes the trimmed text and limit, returns at most `limit` hits and validates the query', async () => {
    const limited = await counter.agent.get('/api/reference/search').query({ q: ' olive ', limit: 2 });
    expect(limited.status).toBe(200);
    expect(searches.at(-1)).toEqual({ text: 'olive', limit: 2 });
    expect(limited.body.hits.map((h: { name: string }) => h.name)).toEqual(['a', 'b']);

    const defaulted = await counter.agent.get('/api/reference/search').query({ q: 'olive' });
    expect(searches.at(-1)).toEqual({ text: 'olive', limit: 10 });
    expect(defaulted.body.hits).toHaveLength(3);

    const before = searches.length;
    for (const query of [{ q: 'a' }, { q: 'olive', limit: 51 }, { q: 'olive', limit: 0 }, {}]) {
      const res = await counter.agent.get('/api/reference/search').query(query);
      expect(res.status, JSON.stringify(query)).toBe(400);
    }
    expect(searches.length).toBe(before);
  });

  it('lists the stored sources with defaults, then reflects a sync row and the owner switch', async () => {
    const first = await admin.agent.get('/api/reference/sources');
    expect(first.body.sources.map((s: { id: string }) => s.id)).toEqual([...STORED_REFERENCE_SOURCES]);
    // every source with real data is ON by default; GS1 is only an adapter slot
    expect(first.body.sources.map((s: { enabled: boolean }) => s.enabled)).toEqual(STORED_REFERENCE_SOURCES.map((id) => id !== 'GS1'));
    for (const source of first.body.sources) {
      expect(source).toMatchObject({ lastSyncAt: null, lastSyncStatus: null, lastError: null, itemCount: 0, meta: null });
      expect(source.attribution).toEqual(REFERENCE_ATTRIBUTIONS[source.id as keyof typeof REFERENCE_ATTRIBUTIONS]);
    }

    await t.prisma.referenceSource.create({
      data: {
        id: 'OPEN_FOOD_FACTS',
        enabled: true,
        lastSyncAt: new Date('2026-12-07T08:00:00.000Z'),
        lastSyncStatus: 'OK',
        itemCount: 1234,
        metaJson: '{"dump":"2026-12-01"}',
      },
    });
    await t.prisma.referenceSource.create({
      data: { id: 'PRICE_FILE', lastSyncStatus: 'ERROR', lastError: 'boom', itemCount: 10, metaJson: '{not json' },
    });
    await setSetting(t.prisma, 'reference.gs1.enabled', true, null);

    const second = await admin.agent.get('/api/reference/sources');
    const byId = new Map((second.body.sources as SourceRow[]).map((s) => [s.id, s] as const));
    expect(byId.get('OPEN_FOOD_FACTS')).toMatchObject({
      lastSyncAt: '2026-12-07T08:00:00.000Z',
      lastSyncStatus: 'OK',
      itemCount: 1234,
      meta: { dump: '2026-12-01' },
    });
    expect(byId.get('PRICE_FILE')).toMatchObject({ lastSyncStatus: 'ERROR', lastError: 'boom', itemCount: 10, meta: null }); // broken meta JSON → null, not a 500
    expect(byId.get('GS1')?.enabled).toBe(true); // the owner's AppSetting switch wins over the row
    expect(byId.get('BARCODE_OF_ISRAEL')?.enabled).toBe(true);
  });

  it('reports status: item total, live-source switches and the WizStore budget', async () => {
    const sources = (await admin.agent.get('/api/reference/sources')).body.sources as Array<{ itemCount: number }>;
    const res = await admin.agent.get('/api/reference/status');
    expect(res.status).toBe(200);
    expect(res.body.totalItems).toBe(sources.reduce((sum, s) => sum + s.itemCount, 0));
    expect(res.body.sources).toHaveLength(STORED_REFERENCE_SOURCES.length);
    expect(res.body.live).toEqual({
      barcodeOfIsrael: { enabled: true },
      wizstore: { enabled: false, keyConfigured: false, dailyBudget: 800, usedToday: 0 },
      upcitemdb: { enabled: true, dailyBudget: 90, usedToday: 0 },
    });
    expect(res.body.syncing).toBe(false);
  });

  it('sync is validated and admin only; a switched-off or unconfigured source is refused (no network is touched)', async () => {
    const live = await admin.agent.post('/api/reference/sync').send({ source: 'WIZSTORE' }); // live-only: nothing to sync
    expect(live.status).toBe(400);
    expect(live.body.error.code).toBe('VALIDATION_ERROR');
    expect((await counter.agent.post('/api/reference/sync').send({})).status).toBe(403);
    await setSetting(t.prisma, 'reference.barcodeOfIsrael.enabled', false, null); // ON by default (integration): the owner switches it off
    const disabled = await admin.agent.post('/api/reference/sync').send({ source: 'BARCODE_OF_ISRAEL' });
    expect(disabled.status).toBe(422);
    expect(disabled.body.error.details).toEqual({ reason: 'DISABLED' });
    await setSetting(t.prisma, 'reference.barcodeOfIsrael.enabled', true, null);
    const gs1 = await admin.agent.post('/api/reference/sync').send({ source: 'GS1' }); // switched on above, but it is only an adapter slot
    expect(gs1.status).toBe(422);
    expect(gs1.body.error.details).toEqual({ reason: 'NOT_CONFIGURED' });
  });
});

describe('reference API with no implementation installed (the stub)', () => {
  let t: TestApp;
  let agent: Awaited<ReturnType<typeof createUserAndLogin>>['agent'];

  beforeAll(async () => {
    t = await createTestApp();
    agent = (await createUserAndLogin(t)).agent;
  });
  afterAll(async () => {
    await t.close();
  });

  it('answers "not found" with empty lists, never an error', async () => {
    const lookup = await agent.get('/api/reference/lookup/036000291452');
    expect(lookup.status).toBe(200);
    expect(lookup.body).toEqual({ gtin: '0036000291452', hits: [] });
    const search = await agent.get('/api/reference/search?q=olive');
    expect(search.status).toBe(200);
    expect(search.body).toEqual({ hits: [] });
  });
});

describe('WizStore API key', () => {
  it('is reported only as keyConfigured and never appears in any response', async () => {
    const secret = 'sk-test-DO-NOT-LEAK-123';
    const keyed = await createTestApp({ config: { wizstoreApiKey: secret } });
    try {
      const { agent } = await createUserAndLogin(keyed);
      const status = await agent.get('/api/reference/status');
      expect(status.body.live.wizstore.keyConfigured).toBe(true);
      for (const path of ['/api/reference/status', '/api/reference/sources', '/api/reference/lookup/036000291452']) {
        const res = await agent.get(path);
        expect(res.status, path).toBe(200);
        expect(JSON.stringify(res.body), path).not.toContain('DO-NOT-LEAK');
      }
    } finally {
      await keyed.close();
    }
  });
});

describe('reference tables (migration 20261207120000_reference_data)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('creates both tables with the frozen columns and the gtin indexes', () => {
    const db = new Database(t.dbFile, { readonly: true });
    try {
      const columns = (table: string) =>
        (db.prepare(`PRAGMA table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name).sort();
      expect(columns('BarcodeReference')).toEqual(
        ['brand', 'chainName', 'gtin', 'seq', 'importedAt', 'manufacturer', 'nameEn', 'nameHe', 'retailPriceAgorot', 'searchText', 'sizeText', 'source', 'sourceUpdatedAt', 'unitLabel', 'phoneticDone'].sort(),
      );
      expect(columns('ReferenceSource')).toEqual(['enabled', 'id', 'itemCount', 'lastError', 'lastSyncAt', 'lastSyncStatus', 'metaJson'].sort());
      const indexes = db.prepare(`PRAGMA index_list('BarcodeReference')`).all() as Array<{ name: string; unique: number }>;
      expect(indexes.find((i) => i.name === 'BarcodeReference_gtin_source_key')?.unique).toBe(1);
      expect(indexes.find((i) => i.name === 'BarcodeReference_source_idx')?.unique).toBe(0);
      const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM BarcodeReference WHERE gtin = ?').all('0036000291452') as Array<{ detail: string }>;
      expect(plan.map((p) => p.detail).join(' ')).toMatch(/USING (COVERING )?INDEX BarcodeReference_gtin/);
    } finally {
      db.close();
    }
  });

  it('allows one row per (gtin, source): the same GTIN from another source is fine, a duplicate is rejected', async () => {
    const base = { gtin: '0036000291452', sourceUpdatedAt: new Date('2026-12-01T00:00:00.000Z') };
    await t.prisma.barcodeReference.create({ data: { ...base, source: 'OPEN_FOOD_FACTS', nameEn: 'Tissues' } });
    await t.prisma.barcodeReference.create({ data: { ...base, source: 'PRICE_FILE', nameHe: 'ממחטות', retailPriceAgorot: 1290, chainName: 'Shufersal' } });
    await expect(t.prisma.barcodeReference.create({ data: { ...base, source: 'OPEN_FOOD_FACTS', nameEn: 'Again' } })).rejects.toBeTruthy();
    expect(await t.prisma.barcodeReference.count({ where: { gtin: base.gtin } })).toBe(2);

    const db = new Database(t.dbFile, { readonly: true });
    try {
      const row = db.prepare('SELECT importedAt AS value, typeof(importedAt) AS type FROM BarcodeReference LIMIT 1').get() as { value: string; type: string };
      expect(row.type).toBe('text');
      expect(row.value).toMatch(DB_ISO); // same stored format as every other DateTime
    } finally {
      db.close();
    }
  });
});
