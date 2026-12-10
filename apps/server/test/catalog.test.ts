/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { XLSX_MIME, generateInternalCode, isInternalCode, matchCatalogColumn, catalogKey } from '@stockcounter/shared';
import { createReferenceModule } from '../src/modules/reference/module.js';
import { learnBarcodes } from '../src/modules/reference/import/local.js';
import { createFakeFetch, offlineError } from './helpers/reference-fixtures.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { asBinary, barcode, readWorkbook, workbookBuffer } from './helpers/excel.js';
import { createCountSession, createProduct, createUserAndLogin, opId } from './helpers/fixtures.js';

type Agent = ReturnType<TestApp['agent']>;

let t: TestApp;
let admin: { user: { id: string }; agent: Agent };
let worker: { user: { id: string }; agent: Agent };
let n = 0;
/** A fresh valid EAN-13 for every call. */
const nextBarcode = (): string => barcode(500_000 + (n += 1));

const add = (agent: Agent, body: Record<string, unknown> = {}) =>
  agent.post('/api/catalog/items').send({ clientOpId: opId(), name: 'חלב 3%', unitLabel: '1/6', priceAgorot: 1290, ...body });
const lookup = (agent: Agent, code: string) => agent.get('/api/catalog/lookup').query({ barcode: code });
const csv = (text: string | Buffer, name = 'list.csv') => ({ buffer: Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8'), name });
const upload = (agent: Agent, file: { buffer: Buffer; name: string }) =>
  agent.post('/api/catalog/import/preview').attach('file', file.buffer, { filename: file.name, contentType: file.name.endsWith('.csv') ? 'text/csv' : XLSX_MIME });
const commit = (agent: Agent, id: string, body: Record<string, unknown> = {}) =>
  agent.post(`/api/catalog/import/${id}/commit`).send({ clientOpId: opId(), ...body });
const auditOf = (action: string) => t.prisma.auditEvent.findMany({ where: { action }, orderBy: { createdAt: 'asc' } });

beforeAll(async () => {
  t = await createTestApp();
  // The real reference module on the test database, with no network at all: LOCAL rows are what it learns from the catalog.
  const fake = createFakeFetch(() => {
    throw offlineError();
  });
  t.ctx.reference = createReferenceModule({ prisma: t.prisma, config: t.ctx.config, now: t.ctx.now, nightly: false, fetchImpl: fake.fetch });
  admin = await createUserAndLogin(t, { displayName: 'Admin A' });
  worker = await createUserAndLogin(t, { role: 'COUNTER', displayName: 'Worker W' });
});
afterAll(async () => {
  await t.close();
});

describe('catalog helpers (shared)', () => {
  it('internal codes start with SC-, are never all digits and so can never be a GTIN', () => {
    for (let i = 0; i < 50; i += 1) {
      const code = generateInternalCode();
      expect(code).toMatch(/^SC-[2-9A-HJKMNP-Z]{6}$/);
      expect(isInternalCode(code)).toBe(true);
      expect(catalogKey(code)).toBe(code);
    }
  });

  it('a catalog key is the normalized GTIN: a 12-digit UPC-A and its EAN-13 form are one barcode', () => {
    expect(catalogKey('036000291452')).toBe('0036000291452');
    expect(catalogKey(' 0036000291452 ')).toBe('0036000291452');
  });

  it('headers are understood in Hebrew, Arabic and English', () => {
    expect(['ברקוד', 'Barcode', 'باركود', 'בר-קוד', 'EAN'].map(matchCatalogColumn)).toEqual(['barcode', 'barcode', 'barcode', 'barcode', 'barcode']);
    expect(['שם', 'שם פריט', 'פריט', 'اسم', 'Name', 'Product Name'].map(matchCatalogColumn)).toEqual(['name', 'name', 'name', 'name', 'name', 'name']);
    expect(['יח מדידה', "יח' מדידה", 'Unit', 'وحدة'].map(matchCatalogColumn)).toEqual(['unit', 'unit', 'unit', 'unit']);
    expect(['מחיר', 'מחיר צרכן', 'Price', 'سعر', 'السعر'].map(matchCatalogColumn)).toEqual(['price', 'price', 'price', 'price', 'price']);
    expect(matchCatalogColumn('משהו אחר')).toBeNull();
  });
});

describe('Catalog mode: scan (lookup) needs no active count and never changes a quantity', () => {
  it('an unknown barcode is UNKNOWN, a saved one is KNOWN "CATALOG" with its name, unit and price', async () => {
    const code = nextBarcode();
    const unknown = await lookup(worker.agent, code);
    expect(unknown.status).toBe(200);
    expect(unknown.body).toMatchObject({ status: 'UNKNOWN', barcode: code, gtin: code, suggestions: [] });

    const saved = await add(worker.agent, { barcode: code, name: 'מיץ תפוזים', unitLabel: '1/6', priceAgorot: 1590, source: 'SCAN', method: 'CAMERA' });
    expect(saved.status).toBe(201);
    expect(saved.body.item).toMatchObject({ barcode: code, name: 'מיץ תפוזים', unitLabel: '1/6', priceAgorot: 1590, internal: false, source: 'SCAN', createdByName: 'Worker W' });

    const known = await lookup(worker.agent, code);
    expect(known.body).toMatchObject({ status: 'KNOWN', where: 'CATALOG', name: 'מיץ תפוזים', unitLabel: '1/6', priceAgorot: 1590 });
    // the 12-digit UPC form of the same code is the same item
    const upc = code.startsWith('0') ? code.slice(1) : null;
    if (upc) expect((await lookup(worker.agent, upc)).body.where).toBe('CATALOG');
  });

  it('works with NO active count, writes no scan event and creates no product', async () => {
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED', endedAt: new Date() } });
    const before = { products: await t.prisma.product.count(), scans: await t.prisma.auditEvent.count({ where: { action: 'BARCODE_SCAN' } }) };
    const code = nextBarcode();
    expect((await lookup(worker.agent, code)).status).toBe(200);
    expect((await add(worker.agent, { barcode: code })).status).toBe(201);
    expect(await t.prisma.product.count()).toBe(before.products);
    expect(await t.prisma.auditEvent.count({ where: { action: 'BARCODE_SCAN' } })).toBe(before.scans);
  });

  it('a barcode from an earlier count is known too (HISTORY), and a LOCAL reference row (LOCAL)', async () => {
    const earlier = await createCountSession(t, admin.user.id, { status: 'COMPLETED', name: 'Old count' });
    const historyCode = nextBarcode();
    await createProduct(t, { countSessionId: earlier.id, userId: admin.user.id, barcode: historyCode, name: 'Old product', unitPriceAgorot: 777 });
    const fromHistory = await lookup(worker.agent, historyCode);
    expect(fromHistory.body).toMatchObject({ status: 'KNOWN', where: 'HISTORY', name: 'Old product', priceAgorot: 777 });

    const localCode = nextBarcode();
    await t.prisma.$executeRawUnsafe(
      `INSERT INTO "BarcodeReference" ("gtin","source","nameHe","importedAt","searchText") VALUES (?,?,?,?,?)`,
      localCode,
      'LOCAL',
      'מוצר מקומי',
      new Date().toISOString().replace('Z', '+00:00'),
      'מוצר מקומי',
    );
    expect((await lookup(worker.agent, localCode)).body).toMatchObject({ status: 'KNOWN', where: 'LOCAL', name: 'מוצר מקומי' });
  });

  it('a barcode only an outside source knows stays UNKNOWN but brings the suggested name for the form', async () => {
    const code = nextBarcode();
    await t.prisma.$executeRawUnsafe(
      `INSERT INTO "BarcodeReference" ("gtin","source","nameHe","retailPriceAgorot","importedAt","searchText") VALUES (?,?,?,?,?,?)`,
      code,
      'PRICE_FILE',
      'שוקולד חלב 100 גרם',
      990,
      new Date().toISOString().replace('Z', '+00:00'),
      'שוקולד חלב 100 גרם',
    );
    const res = await lookup(worker.agent, code);
    expect(res.body.status).toBe('UNKNOWN');
    expect(res.body.suggestions[0]).toMatchObject({ source: 'PRICE_FILE', name: 'שוקולד חלב 100 גרם', retailPriceAgorot: 990 });
  });
});

describe('Catalog mode: saving a product', () => {
  it('requires a name, a unit "1/N" (digits only) and a price of 0 or more', async () => {
    const bad: Array<Record<string, unknown>> = [
      { name: '' },
      { name: '   ' },
      { name: undefined },
      { unitLabel: undefined },
      { unitLabel: '' },
      { unitLabel: '1/0' },
      { unitLabel: '1/1000' },
      { unitLabel: '1/a' },
      { unitLabel: 'קרטון' },
      { priceAgorot: undefined },
      { priceAgorot: -1 },
      { priceAgorot: 12.5 },
      { priceAgorot: '12' },
    ];
    for (const patch of bad) {
      const res = await add(worker.agent, { barcode: nextBarcode(), ...patch });
      expect(res.status, JSON.stringify(patch)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    // 0 is a valid price; every quick unit and a custom 1/N are accepted
    for (const [unitLabel, priceAgorot] of [['1/1', 0], ['1/6', 100], ['1/24', 5], ['1/12', 99_999], ['1/999', 1]] as const) {
      expect((await add(worker.agent, { barcode: nextBarcode(), unitLabel, priceAgorot })).status, unitLabel).toBe(201);
    }
  });

  it('writes a CATALOG_ADD audit event with the actor', async () => {
    const code = nextBarcode();
    const res = await add(worker.agent, { barcode: code, name: 'חומוס', unitLabel: '1/24', priceAgorot: 1190 });
    const event = (await auditOf('CATALOG_ADD')).find((e) => e.barcode === code)!;
    expect(event).toMatchObject({ userId: worker.user.id, username: expect.any(String), countSessionId: null, productId: null, action: 'CATALOG_ADD' });
    expect(JSON.parse(event.newValue ?? '{}')).toMatchObject({ name: 'חומוס', unitLabel: '1/24', priceAgorot: 1190, internal: false });
    expect(res.body.item.id).toBeTruthy();
  });

  it('a barcode twice (also as its other GS1 form) is a 409 that shows the existing item', async () => {
    const code = nextBarcode();
    await add(worker.agent, { barcode: code, name: 'First one', priceAgorot: 100 });
    for (const form of [code, code.startsWith('0') ? code.slice(1) : code]) {
      const dup = await add(admin.agent, { barcode: form, name: 'Second try' });
      expect(dup.status).toBe(409);
      expect(dup.body.error.code).toBe('DUPLICATE_BARCODE');
      expect(dup.body.error.details.existing).toMatchObject({ barcode: code, name: 'First one', priceAgorot: 100 });
    }
    expect((await t.prisma.catalogItem.findMany({ where: { barcode: code } })).length).toBe(1);
  });

  it('is idempotent: the same clientOpId twice saves once', async () => {
    const body = { clientOpId: opId(), barcode: nextBarcode(), name: 'Once', unitLabel: '1/1', priceAgorot: 10 };
    const first = await worker.agent.post('/api/catalog/items').send(body);
    const second = await worker.agent.post('/api/catalog/items').send(body);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.item.id).toBe(first.body.item.id);
    expect(await t.prisma.catalogItem.count({ where: { barcode: body.barcode } })).toBe(1);
  });

  it('a name in Hebrew and in Arabic is stored as typed', async () => {
    const he = await add(worker.agent, { barcode: nextBarcode(), name: 'שוקולד פרה "מקופל"' });
    const ar = await add(worker.agent, { barcode: nextBarcode(), name: 'حليب كامل الدسم' });
    expect(he.body.item.name).toBe('שוקולד פרה "מקופל"');
    expect(ar.body.item.name).toBe('حليب كامل الدسم');
  });
});

describe('the "+" button: no barcode needed', () => {
  it('from the Catalog page: no barcode makes an internal SC- code, saved to the catalog only', async () => {
    const res = await add(worker.agent, { name: 'ביצים L', unitLabel: '1/30', priceAgorot: 3200 });
    expect(res.status).toBe(201);
    const code: string = res.body.item.barcode;
    expect(code).toMatch(/^SC-/);
    expect(/^\d+$/.test(code)).toBe(false);
    expect(res.body.item.internal).toBe(true);
    expect(res.body.product).toBeUndefined();
    // a blank barcode field counts as no barcode; two products never share a code
    const blank = await add(worker.agent, { barcode: '   ', name: 'גבינה' });
    expect(blank.body.item.barcode).toMatch(/^SC-/);
    expect(blank.body.item.barcode).not.toBe(code);
    // found again by its code, and by name in the list
    expect((await lookup(worker.agent, code)).body).toMatchObject({ status: 'KNOWN', where: 'CATALOG', name: 'ביצים L' });
    const list = await worker.agent.get('/api/catalog/items').query({ q: 'ביצים' });
    expect((list.body.items as Array<{ barcode: string }>).map((i) => i.barcode)).toContain(code);
  });

  it('while a count is ACTIVE it creates the product in the count AND saves it to the catalog', async () => {
    const session = await createCountSession(t, admin.user.id, { name: 'Plus count' });
    const res = await add(worker.agent, { name: 'לחם אחיד', unitLabel: '1/1', priceAgorot: 790, addToCount: true });
    expect(res.status).toBe(201);
    const { item, product } = res.body;
    expect(item.barcode).toMatch(/^SC-/);
    expect(product).toMatchObject({ countSessionId: session.id, primaryBarcode: item.barcode, name: 'לחם אחיד', unitLabel: '1/1', unitPriceAgorot: 790, quantity: 0 });
    expect(await t.prisma.catalogItem.count({ where: { barcode: item.barcode } })).toBe(1);
    expect(await t.prisma.productBarcode.count({ where: { countSessionId: session.id, barcode: item.barcode } })).toBe(1);
    expect(await t.prisma.auditEvent.count({ where: { action: 'PRODUCT_CREATE', productId: product.id } })).toBe(1);
    expect(await t.prisma.auditEvent.count({ where: { action: 'CATALOG_ADD', barcode: item.barcode } })).toBe(1);
  });

  it('into a count: the same barcode twice in that count is a 409 showing the existing product', async () => {
    await createCountSession(t, admin.user.id);
    const code = nextBarcode();
    expect((await add(worker.agent, { barcode: code, addToCount: true })).status).toBe(201);
    const dup = await add(worker.agent, { barcode: code, addToCount: true, name: 'Other' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE_BARCODE');
    expect(dup.body.error.details.product).toMatchObject({ primaryBarcode: code, name: 'חלב 3%' });
    expect(dup.body.error.details.existing).toMatchObject({ barcode: code });
  });

  it('into a count: a barcode the catalog already has still goes into the count, and the catalog entry is left as it is', async () => {
    const session = await createCountSession(t, admin.user.id);
    const code = nextBarcode();
    await add(admin.agent, { barcode: code, name: 'Catalog name', priceAgorot: 500 });
    const res = await add(worker.agent, { barcode: code, name: 'Name today', priceAgorot: 650, addToCount: true });
    expect(res.status).toBe(201);
    expect(res.body.product).toMatchObject({ name: 'Name today', unitPriceAgorot: 650, countSessionId: session.id });
    expect((await t.prisma.catalogItem.findUniqueOrThrow({ where: { barcode: code } })).name).toBe('Catalog name');
  });

  it('into a count with no active count: refused, and nothing is saved to the catalog', async () => {
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED', endedAt: new Date() } });
    const code = nextBarcode();
    const res = await add(worker.agent, { barcode: code, addToCount: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SESSION_NOT_ACTIVE');
    expect(await t.prisma.catalogItem.count({ where: { barcode: code } })).toBe(0);
  });
});

describe('count day: the catalog prefills the new-product form', () => {
  it('an unknown barcode scanned in a count comes back with the catalog name, unit and price', async () => {
    await createCountSession(t, admin.user.id);
    const code = nextBarcode();
    await add(admin.agent, { barcode: code, name: 'פסטה ברילה', unitLabel: '1/24', priceAgorot: 1490 });
    const scan = await worker.agent.post('/api/scan').send({ clientOpId: opId(), barcode: code, method: 'MANUAL' });
    expect(scan.status).toBe(200);
    expect(scan.body.status).toBe('UNKNOWN');
    expect(scan.body.suggestions.catalog).toEqual({ barcode: code, name: 'פסטה ברילה', unitLabel: '1/24', priceAgorot: 1490 });
  });

  it('a barcode the catalog does not have has no catalog suggestion', async () => {
    await createCountSession(t, admin.user.id);
    const scan = await worker.agent.post('/api/scan').send({ clientOpId: opId(), barcode: nextBarcode(), method: 'MANUAL' });
    expect(scan.body.suggestions.catalog).toBeNull();
  });
});

describe('editing and deleting', () => {
  it('a worker or an admin edits name, unit and price; CATALOG_EDIT keeps before and after; a no-op writes nothing', async () => {
    const code = nextBarcode();
    const id: string = (await add(worker.agent, { barcode: code, name: 'Before', unitLabel: '1/6', priceAgorot: 1000 })).body.item.id;
    const edited = await worker.agent.patch(`/api/catalog/items/${id}`).send({ name: 'After', unitLabel: '1/12', priceAgorot: 1250 });
    expect(edited.status).toBe(200);
    expect(edited.body.item).toMatchObject({ name: 'After', unitLabel: '1/12', priceAgorot: 1250, updatedByName: 'Worker W' });
    const events = (await auditOf('CATALOG_EDIT')).filter((e) => e.barcode === code);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.prevValue ?? '{}')).toEqual({ name: 'Before', unitLabel: '1/6', priceAgorot: 1000 });
    expect(JSON.parse(events[0]!.newValue ?? '{}')).toMatchObject({ name: 'After', unitLabel: '1/12', priceAgorot: 1250 });
    expect(events[0]!.userId).toBe(worker.user.id);

    await admin.agent.patch(`/api/catalog/items/${id}`).send({ name: 'After' }); // nothing changed
    expect((await auditOf('CATALOG_EDIT')).filter((e) => e.barcode === code)).toHaveLength(1);
  });

  it('refuses an edit with nothing to change, a bad unit or a negative price', async () => {
    const id: string = (await add(worker.agent, { barcode: nextBarcode() })).body.item.id;
    for (const body of [{}, { unitLabel: '1/0' }, { priceAgorot: -5 }, { name: '' }]) {
      expect((await worker.agent.patch(`/api/catalog/items/${id}`).send(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await worker.agent.patch('/api/catalog/items/nope').send({ name: 'x' })).status).toBe(404);
  });

  it('delete is for admins only; a worker gets 403 and the item stays', async () => {
    const code = nextBarcode();
    const id: string = (await add(worker.agent, { barcode: code })).body.item.id;
    expect((await worker.agent.delete(`/api/catalog/items/${id}`)).status).toBe(403);
    expect(await t.prisma.catalogItem.count({ where: { id } })).toBe(1);
    expect((await admin.agent.delete(`/api/catalog/items/${id}`)).status).toBe(204);
    expect(await t.prisma.catalogItem.count({ where: { id } })).toBe(0);
    const event = (await auditOf('CATALOG_DELETE')).find((e) => e.barcode === code)!;
    expect(event.userId).toBe(admin.user.id);
    expect((await admin.agent.delete(`/api/catalog/items/${id}`)).status).toBe(404);
    expect((await lookup(worker.agent, code)).body.status).toBe('UNKNOWN');
  });
});

describe('the list and the progress numbers', () => {
  it('searches by name (Hebrew or Arabic) and by barcode prefix, and pages', async () => {
    const code = nextBarcode();
    await add(worker.agent, { barcode: code, name: 'טחינה גולמית אלשמס' });
    const byName = await worker.agent.get('/api/catalog/items').query({ q: 'טחינה' });
    expect((byName.body.items as Array<{ barcode: string }>).some((i) => i.barcode === code)).toBe(true);
    const byCode = await worker.agent.get('/api/catalog/items').query({ q: code.slice(0, 9) });
    expect((byCode.body.items as Array<{ barcode: string }>).some((i) => i.barcode === code)).toBe(true);
    const page = await worker.agent.get('/api/catalog/items').query({ page: 1, pageSize: 5 });
    expect(page.body.items.length).toBeLessThanOrEqual(5);
    expect(page.body.total).toBeGreaterThan(5);
  });

  it('the summary counts every item, those added today and who added them', async () => {
    const before = (await worker.agent.get('/api/catalog/summary')).body;
    await add(worker.agent, { barcode: nextBarcode() });
    await add(worker.agent, { barcode: nextBarcode() });
    await add(admin.agent, { barcode: nextBarcode() });
    const after = (await admin.agent.get('/api/catalog/summary')).body;
    expect(after.total).toBe(before.total + 3);
    expect(after.addedToday).toBe(before.addedToday + 3);
    const by = Object.fromEntries((after.todayByUser as Array<{ displayName: string; count: number }>).map((u) => [u.displayName, u.count]));
    const was = Object.fromEntries((before.todayByUser as Array<{ displayName: string; count: number }>).map((u) => [u.displayName, u.count]));
    expect(by['Worker W']).toBe((was['Worker W'] ?? 0) + 2);
    expect(by['Admin A']).toBe((was['Admin A'] ?? 0) + 1);
  });

  it('items added days ago are in the total but not in today', async () => {
    const code = nextBarcode();
    await add(worker.agent, { barcode: code });
    await t.prisma.catalogItem.update({ where: { barcode: code }, data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } });
    const summary = (await worker.agent.get('/api/catalog/summary')).body;
    expect(summary.total).toBeGreaterThan(summary.addedToday);
  });
});

// `ctx.reference` is typed as the narrow lookup; the real module also exposes when its background learning has finished.
const learningIdle = (): Promise<void> | undefined => (t.ctx.reference as unknown as { learningIdle?: () => Promise<void> }).learningIdle?.();

describe('the catalog is mirrored to the reference data as LOCAL rows', () => {
  const localRow = (gtin: string) => t.prisma.barcodeReference.findFirst({ where: { gtin, source: 'LOCAL' } });

  it('add writes a LOCAL row with the unit and the price; edit updates it; delete removes it', async () => {
    const code = nextBarcode();
    const res = await add(worker.agent, { barcode: code, name: 'קפה שחור', unitLabel: '1/24', priceAgorot: 2490 });
    await learningIdle();
    expect(await localRow(code)).toMatchObject({ nameHe: 'קפה שחור', unitLabel: '1/24', retailPriceAgorot: 2490 });

    await worker.agent.patch(`/api/catalog/items/${res.body.item.id}`).send({ name: 'קפה טורקי', priceAgorot: 2690 });
    await learningIdle();
    expect(await localRow(code)).toMatchObject({ nameHe: 'קפה טורקי', retailPriceAgorot: 2690, unitLabel: '1/24' });

    await admin.agent.delete(`/api/catalog/items/${res.body.item.id}`);
    await learningIdle();
    expect(await localRow(code)).toBeNull();
  });

  it('an internal SC- code has no LOCAL row (nothing outside could ask for it)', async () => {
    const res = await add(worker.agent, { name: 'ירקות לפי משקל' });
    await learningIdle();
    expect(await t.prisma.barcodeReference.count({ where: { gtin: res.body.item.barcode } })).toBe(0);
  });

  it('what the catalog says wins over what a product taught, and it survives the product being gone', async () => {
    const session = await createCountSession(t, admin.user.id);
    const code = nextBarcode();
    await createProduct(t, { countSessionId: session.id, userId: admin.user.id, barcode: code, name: 'Product name' });
    await add(admin.agent, { barcode: code, name: 'Catalog name', unitLabel: '1/6', priceAgorot: 800 });
    await learningIdle();
    await learnBarcodes(t.prisma, t.prisma, [code], new Date());
    expect(await localRow(code)).toMatchObject({ nameEn: 'Catalog name', unitLabel: '1/6', retailPriceAgorot: 800 });
    // the product goes away (its count is trashed): the row is still there because the catalog has the barcode
    await t.prisma.countSession.update({ where: { id: session.id }, data: { deletedAt: new Date() } });
    await learnBarcodes(t.prisma, t.prisma, [code], new Date());
    expect(await localRow(code)).toMatchObject({ nameEn: 'Catalog name' });
  });

  it('a LOCAL hit from the catalog carries the unit and the price for name-search suggestions', async () => {
    const code = nextBarcode();
    await add(admin.agent, { barcode: code, name: 'ממרח שקדים מיוחד', unitLabel: '1/12', priceAgorot: 3490 });
    await learningIdle();
    const res = await worker.agent.get('/api/reference/search').query({ q: 'ממרח שקדים' });
    expect(res.status).toBe(200);
    expect((res.body.hits as Array<{ gtin: string }>).find((h) => h.gtin === code)).toMatchObject({ source: 'LOCAL', unitLabel: '1/12', retailPriceAgorot: 3490 });
  });
});

describe('import a supplier price list (admin only)', () => {
  const HE = ['ברקוד', 'שם', 'יח מדידה', 'מחיר'];

  it('a worker cannot preview, commit, cancel or download the template; they get 403', async () => {
    const buf = await workbookBuffer([HE, [nextBarcode(), 'x', '1/6', 5]]);
    expect((await upload(worker.agent, { buffer: buf, name: 'a.xlsx' })).status).toBe(403);
    expect((await commit(worker.agent, 'whatever')).status).toBe(403);
    expect((await worker.agent.delete('/api/catalog/import/whatever')).status).toBe(403);
    expect((await worker.agent.get('/api/catalog/import/template')).status).toBe(403);
  });

  it('previews an .xlsx with Hebrew headers: new, existing, invalid (with the reason) and repeated rows', async () => {
    const existing = nextBarcode();
    await add(admin.agent, { barcode: existing, name: 'Already here', unitLabel: '1/6', priceAgorot: 100 });
    const fresh = nextBarcode();
    const badDigit = `${fresh.slice(0, 12)}${(Number(fresh[12]) + 1) % 10}`;
    const rows = [
      ['מחירון ספק', null, null, null], // a title above the table
      HE,
      [fresh, 'שוקולד מריר', '1/24', 12.9],
      [existing, 'Already here (new name)', '1/12', '₪15.50'],
      [badDigit, 'ספרת ביקורת שגויה', '1/6', 5],
      [nextBarcode(), null, '1/6', 5],
      [null, 'בלי ברקוד', '1/6', 5],
      ['12345', 'קצר מדי', null, null],
      [nextBarcode(), 'מחיר שבור', '1/6', 'abc'],
      [fresh, 'Same barcode again', '1/6', 5],
      [nextBarcode(), 'יחידה לא מוכרת', '6', null],
    ];
    const res = await upload(admin.agent, { buffer: await workbookBuffer(rows), name: 'supplier.xlsx' });
    expect(res.status).toBe(201);
    const byName = (name: string) => (res.body.rows as Array<{ name: string; rowNumber: number }>).find((r) => r.name === name);
    expect(byName('שוקולד מריר')).toMatchObject({ status: 'NEW', barcode: fresh, unitLabel: '1/24', priceAgorot: 1290 });
    expect(byName('Already here (new name)')).toMatchObject({ status: 'EXISTS', unitLabel: '1/12', priceAgorot: 1550, existing: { name: 'Already here', unitLabel: '1/6', priceAgorot: 100 } });
    expect(byName('ספרת ביקורת שגויה')).toMatchObject({ status: 'INVALID', reason: 'BAD_CHECK_DIGIT' });
    expect((res.body.rows as Array<{ reason?: string }>).find((r) => r.reason === 'MISSING_NAME')).toMatchObject({ status: 'INVALID' });
    expect(byName('בלי ברקוד')).toMatchObject({ status: 'INVALID', reason: 'MISSING_BARCODE' });
    expect(byName('קצר מדי')).toMatchObject({ status: 'INVALID', reason: 'BAD_BARCODE' });
    expect(byName('מחיר שבור')).toMatchObject({ status: 'INVALID', reason: 'BAD_PRICE' });
    expect(byName('Same barcode again')).toMatchObject({ status: 'DUPLICATE_IN_FILE', duplicateOf: byName('שוקולד מריר')?.rowNumber });
    // a unit that is not "1/N" is left empty, the row still imports
    expect(byName('יחידה לא מוכרת')).toMatchObject({ status: 'NEW', unitLabel: null, priceAgorot: null });
    expect(res.body.counts).toEqual({ new: 2, exists: 1, invalid: 5, duplicate: 1 });
    expect(res.body.total).toBe(9);
    // a preview writes nothing
    expect(await t.prisma.catalogItem.count({ where: { barcode: fresh } })).toBe(0);
    expect(await auditOf('CATALOG_IMPORT')).toHaveLength(0);
  });

  it('reads Arabic headers from a CSV (semicolon-separated, UTF-8 with a BOM, quoted fields)', async () => {
    const a = nextBarcode();
    const b = nextBarcode();
    const text = `${String.fromCharCode(0xfeff)}الباركود;اسم المنتج;وحدة;سعر المستهلك\r\n${a};"حليب كامل الدسم, 1 لتر";1/6;7,90\r\n${b};لبنة;1/1;12.5\r\n`;
    const res = await upload(admin.agent, csv(text));
    expect(res.status).toBe(201);
    expect(res.body.rows).toMatchObject([
      { status: 'NEW', barcode: a, name: 'حليب كامل الدسم, 1 لتر', unitLabel: '1/6', priceAgorot: 790 },
      { status: 'NEW', barcode: b, name: 'لبنة', unitLabel: '1/1', priceAgorot: 1250 },
    ]);
  });

  it('reads an Excel "CSV" saved in the Hebrew Windows code page (Windows-1255)', async () => {
    const a = nextBarcode();
    const encode = (text: string): Buffer => Buffer.from([...text].map((ch) => (ch >= 'א' && ch <= 'ת' ? ch.charCodeAt(0) - 0x5d0 + 0xe0 : ch.charCodeAt(0))));
    const res = await upload(admin.agent, csv(encode(`ברקוד,שם,יח מדידה,מחיר\n${a},גבינה לבנה,1/6,9.90\n`)));
    expect(res.status).toBe(201);
    expect(res.body.rows[0]).toMatchObject({ status: 'NEW', name: 'גבינה לבנה', unitLabel: '1/6', priceAgorot: 990 });
  });

  it('keeps the leading zero Excel drops from a number barcode, and rejects text like 7.29E+12', async () => {
    const withZero = '0036000291452';
    const res = await upload(admin.agent, { buffer: await workbookBuffer([HE, [36000291452, 'Zero lost', null, null], ['7.29E+12', 'Scientific', null, null]]), name: 'z.xlsx' });
    expect(res.body.rows[0]).toMatchObject({ status: 'NEW', barcode: withZero });
    expect(res.body.rows[1]).toMatchObject({ status: 'INVALID', reason: 'BAD_BARCODE' });
  });

  it('refuses a file with no barcode or name column, an old .xls, an empty file, and a missing file', async () => {
    const noColumns = await upload(admin.agent, { buffer: await workbookBuffer([['Foo', 'Bar'], [1, 2]]), name: 'n.xlsx' });
    expect(noColumns.status).toBe(400);
    expect(['NO_HEADER', 'MISSING_COLUMNS']).toContain(noColumns.body.error.details.code);
    const onlyBarcode = await upload(admin.agent, csv('ברקוד,מחיר\n7290000000000,5\n'));
    expect(onlyBarcode.body.error.details).toMatchObject({ code: 'MISSING_COLUMNS', missing: ['name'] });
    const xls = await upload(admin.agent, { buffer: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]), name: 'old.xls' });
    expect(xls.status).toBe(400);
    expect((await upload(admin.agent, csv(''))).status).toBe(400);
    expect((await admin.agent.post('/api/catalog/import/preview')).status).toBe(400);
  });

  it('commits in batches into the catalog only: update or skip per row or in bulk, one audit summary, no count touched', async () => {
    const session = await createCountSession(t, admin.user.id);
    const productsBefore = await t.prisma.product.count();
    const existingA = nextBarcode();
    const existingB = nextBarcode();
    await add(admin.agent, { barcode: existingA, name: 'A old', unitLabel: '1/6', priceAgorot: 100 });
    await add(admin.agent, { barcode: existingB, name: 'B old', unitLabel: '1/6', priceAgorot: 100 });
    const many = Array.from({ length: 450 }, (_, i) => [barcode(900_000 + i + (n += 1) * 1000), `Bulk ${i}`, '1/6', 5 + i]);
    const rows = [HE, ...many, [existingA, 'A new', '1/24', 20], [existingB, 'B new', null, null], [nextBarcode(), null, null, null]];
    const preview = (await upload(admin.agent, { buffer: await workbookBuffer(rows), name: 'big.xlsx' })).body;
    expect(preview.counts).toMatchObject({ new: 450, exists: 2, invalid: 1 });
    const rowA = (preview.rows as Array<{ name: string; rowNumber: number }>).find((r) => r.name === 'A new')!.rowNumber;

    // default SKIP, but row A is chosen UPDATE
    const done = await commit(admin.agent, preview.id, { defaultExisting: 'SKIP', overrides: { [rowA]: 'UPDATE' } });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ added: 450, updated: 1, skipped: 1, invalid: 1 });
    expect(await t.prisma.catalogItem.count({ where: { source: 'IMPORT', name: { startsWith: 'Bulk ' } } })).toBe(450);
    expect(await t.prisma.catalogItem.findUniqueOrThrow({ where: { barcode: existingA } })).toMatchObject({ name: 'A new', unitLabel: '1/24', priceAgorot: 2000 });
    expect(await t.prisma.catalogItem.findUniqueOrThrow({ where: { barcode: existingB } })).toMatchObject({ name: 'B old', priceAgorot: 100 });

    // one audit summary event
    const events = await auditOf('CATALOG_IMPORT');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ userId: admin.user.id, countSessionId: null, id: done.body.eventId });
    expect(JSON.parse(events[0]!.meta ?? '{}')).toMatchObject({ fileName: 'big.xlsx', added: 450, updated: 1, skipped: 1, invalid: 1 });
    // never touches counts
    expect(await t.prisma.product.count()).toBe(productsBefore);
    expect(await t.prisma.productBarcode.count({ where: { countSessionId: session.id } })).toBe(0);
    // committing twice returns the first result and writes nothing more
    const again = await commit(admin.agent, preview.id, { defaultExisting: 'UPDATE' });
    expect(again.body).toMatchObject({ added: 450, updated: 1, replayed: true });
    expect(await auditOf('CATALOG_IMPORT')).toHaveLength(1);
  }, 60_000);

  it('an update from the file keeps the unit and price the file left empty', async () => {
    const code = nextBarcode();
    await add(admin.agent, { barcode: code, name: 'Keep', unitLabel: '1/12', priceAgorot: 777 });
    const preview = (await upload(admin.agent, csv(`ברקוד,שם\n${code},Renamed\n`))).body;
    expect((await commit(admin.agent, preview.id, { defaultExisting: 'UPDATE' })).body).toMatchObject({ updated: 1 });
    expect(await t.prisma.catalogItem.findUniqueOrThrow({ where: { barcode: code } })).toMatchObject({ name: 'Renamed', unitLabel: '1/12', priceAgorot: 777 });
  });

  it('imported items reach the reference data (LOCAL rows) and carry the importing admin', async () => {
    const code = nextBarcode();
    const preview = (await upload(admin.agent, csv(`barcode,name,unit,price\n${code},Imported milk,1/6,8.50\n`))).body;
    await commit(admin.agent, preview.id);
    await learningIdle();
    expect(await t.prisma.barcodeReference.findFirst({ where: { gtin: code, source: 'LOCAL' } })).toMatchObject({ nameEn: 'Imported milk', unitLabel: '1/6', retailPriceAgorot: 850 });
    expect(await t.prisma.catalogItem.findUniqueOrThrow({ where: { barcode: code } })).toMatchObject({ createdByName: 'Admin A', source: 'IMPORT' });
  });

  it("another admin cannot use somebody else's preview, and a cancelled preview is gone", async () => {
    const other = await createUserAndLogin(t, { displayName: 'Admin B' });
    const preview = (await upload(admin.agent, csv(`ברקוד,שם\n${nextBarcode()},Mine\n`))).body;
    expect((await commit(other.agent, preview.id)).status).toBe(404);
    expect((await admin.agent.delete(`/api/catalog/import/${preview.id}`)).status).toBe(204);
    expect((await commit(admin.agent, preview.id)).status).toBe(404);
  });

  it('the downloadable template has the headers (Hebrew and English), and a filled template imports back', async () => {
    for (const [lang, headers] of [['he', HE], ['en', ['Barcode', 'Name', 'Unit of measure', 'Price']]] as const) {
      const res = await asBinary(admin.agent.get('/api/catalog/import/template').query({ lang }));
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('spreadsheetml');
      const book = await readWorkbook(res.body as Buffer);
      expect(book.worksheets[0]!.getRow(1).values).toEqual([undefined, ...headers]);
      expect(book.worksheets[0]!.rowCount).toBe(1); // empty: header only
    }
    const he = await asBinary(admin.agent.get('/api/catalog/import/template').query({ lang: 'he' }));
    const book = await readWorkbook(he.body as Buffer);
    const code = nextBarcode();
    book.worksheets[0]!.addRow([code, 'From the template', '1/6', 4.5]);
    const filled = Buffer.from(await book.xlsx.writeBuffer());
    const preview = await upload(admin.agent, { buffer: filled, name: 'filled.xlsx' });
    expect(preview.body.rows).toMatchObject([{ status: 'NEW', barcode: code, name: 'From the template', unitLabel: '1/6', priceAgorot: 450 }]);
  });
});
