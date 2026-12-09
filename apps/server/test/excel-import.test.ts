/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-explicit-any -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { IMPORT_MAX_FILE_BYTES, IMPORT_MAX_ROWS, normalizeGtin } from '@stockcounter/shared';
import { auditService } from '../src/modules/audit/service.js';
import { assertSafeXlsx } from '../src/modules/excel/zip-guard.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { EN_HEADER, HE_HEADER, asBinary, barcode, commitImportRequest, readWorkbook, uploadPreview, workbookBuffer } from './helpers/excel.js';
import { createProduct, createUserAndLogin, postQuantity, setupInventory } from './helpers/fixtures.js';

describe('excel import', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const rowsOf = async (agent: Awaited<ReturnType<typeof setupInventory>>['agent'], batchId: string) => {
    const res = await agent.get(`/api/excel/import/${batchId}/rows`).query({ pageSize: 200 });
    expect(res.status).toBe(200);
    return res.body.items as any[];
  };
  const eventCounts = async (operationId?: string) => {
    const events = await t.prisma.auditEvent.findMany({ where: operationId ? { operationId } : {} });
    const counts: Record<string, number> = {};
    for (const e of events) counts[e.action] = (counts[e.action] ?? 0) + 1;
    return counts;
  };

  describe('preview', () => {
    it('reads English headers, normalises price to agorot and stores the preview as an ImportBatch', async () => {
      const { agent, session } = await setupInventory(t);
      const file = await workbookBuffer([EN_HEADER, [barcode(1), 'Milk 3%', 6.9, 24], [barcode(2), 'Bread', '12.50', '5'], [barcode(3), 'Olive oil', 35.9, 0]]);
      const res = await uploadPreview(agent, file, 'count.xlsx');
      expect(res.status).toBe(201);
      const { batch } = res.body;
      expect(batch).toMatchObject({
        fileName: 'count.xlsx',
        countSessionId: session.id,
        status: 'PREVIEW',
        sheetName: 'Products',
        counts: { total: 3, valid: 3, invalid: 0, duplicateInFile: 0, exists: 0, withPackLink: 0 },
        ignoredColumns: [],
      });
      expect(batch.columns).toEqual(['barcode', 'name', 'unitPrice', 'quantity']);
      expect(new Date(batch.expiresAt).getTime() - new Date(batch.createdAt).getTime()).toBe(30 * 60_000);
      const stored = await t.prisma.importBatch.findUniqueOrThrow({ where: { id: batch.id } });
      expect(stored).toMatchObject({ status: 'PREVIEW', countSessionId: session.id, fileName: 'count.xlsx' });
      expect(JSON.parse(stored.rowsJson)).toHaveLength(3);

      const rows = await rowsOf(agent, batch.id);
      expect(rows.map((r) => [r.rowNumber, r.status, r.barcode, r.name, r.unitPriceAgorot, r.quantity])).toEqual([
        [2, 'VALID', barcode(1), 'Milk 3%', 690, 24],
        [3, 'VALID', barcode(2), 'Bread', 1250, 5],
        [4, 'VALID', barcode(3), 'Olive oil', 3590, 0],
      ]);
      // a preview changes nothing in the inventory
      expect(await t.prisma.product.count({ where: { countSessionId: session.id } })).toBe(1);
      expect(await t.prisma.auditEvent.count({ where: { action: { in: ['EXCEL_IMPORT', 'IMPORT_PRODUCT_CREATE'] } } })).toBe(0);
    });

    it('reads Hebrew headers below a title row, ignores unknown columns and skips blank rows', async () => {
      const { agent } = await setupInventory(t);
      const file = await workbookBuffer([['ספירת מלאי דצמבר'], [], [...HE_HEADER, 'הערות'], [barcode(4), 'חלב', 7.5, 3, 'הערה'], [], [barcode(5), 'לחם', 12, 1, '']]);
      const res = await uploadPreview(agent, file);
      expect(res.status).toBe(201);
      expect(res.body.batch.ignoredColumns).toEqual(['הערות']);
      expect(res.body.batch.counts.total).toBe(2);
      const rows = await rowsOf(agent, res.body.batch.id);
      expect(rows.map((r) => [r.rowNumber, r.name])).toEqual([
        [4, 'חלב'],
        [6, 'לחם'],
      ]);
    });

    it('uses the first visible sheet that has the header', async () => {
      const { agent } = await setupInventory(t);
      const file = await workbookBuffer([EN_HEADER, [barcode(6), 'X', 1, 1]], { extraSheetFirst: true });
      const res = await uploadPreview(agent, file);
      expect(res.status).toBe(201);
      expect(res.body.batch.sheetName).toBe('Products');
    });

    it('marks every kind of bad row INVALID with a reason code and a message', async () => {
      const { agent } = await setupInventory(t);
      const badCheck = `${barcode(7).slice(0, 12)}${(Number(barcode(7).slice(12)) + 1) % 10}`;
      const file = await workbookBuffer([
        EN_HEADER,
        [badCheck, 'bad check digit', 1, 1], // 2
        ['', 'no barcode', 1, 1], // 3
        [barcode(8), '', 1, 1], // 4
        [barcode(9), 'abc price', 'abc', 1], // 5
        [barcode(10), 'three decimals', 1.234, 1], // 6
        [barcode(11), 'negative price', -1, 1], // 7
        [barcode(12), 'decimal qty', 1, 2.5], // 8
        [barcode(13), 'negative qty', 1, -3], // 9
        [barcode(14), 'huge qty', 1, 1_000_001], // 10
        ['12345', 'short barcode', 1, 1], // 11
        ['ABC123', 'letters', 1, 1], // 12
        [barcode(15), 'no qty', 1, null], // 13
        [barcode(16), 'x'.repeat(201), 1, 1], // 14
        [barcode(17), 'fine', 1, 1], // 15
      ]);
      const res = await uploadPreview(agent, file);
      expect(res.body.batch.counts).toMatchObject({ total: 14, valid: 1, invalid: 13 });
      const rows = await rowsOf(agent, res.body.batch.id);
      const reasons = Object.fromEntries(rows.map((r) => [r.rowNumber, r.reasons.map((x: { code: string }) => x.code)]));
      expect(reasons).toEqual({
        2: ['INVALID_BARCODE'],
        3: ['MISSING_BARCODE'],
        4: ['MISSING_NAME'],
        5: ['INVALID_PRICE'],
        6: ['INVALID_PRICE'],
        7: ['INVALID_PRICE'],
        8: ['INVALID_QUANTITY'],
        9: ['INVALID_QUANTITY'],
        10: ['QUANTITY_TOO_LARGE'],
        11: ['INVALID_BARCODE'],
        12: ['INVALID_BARCODE'],
        13: ['MISSING_QUANTITY'],
        14: ['NAME_TOO_LONG'],
        15: [],
      });
      expect(rows[0].reasons[0].message).toMatch(/check digit/);
      expect(rows[0].status).toBe('INVALID');
      expect(rows.find((r) => r.rowNumber === 11)!.reasons[0].message).toMatch(/5 digits/);
      expect(rows.find((r) => r.rowNumber === 15)!.status).toBe('VALID');
    });

    it('restores a leading zero that Excel dropped from a numeric barcode, and says so', async () => {
      const { agent } = await setupInventory(t);
      // UPC-A 012345678905 typed as a number loses its first zero
      const file = await workbookBuffer([EN_HEADER, [12345678905, 'Typed as number', 5, 1], ['012345678905', 'Typed as text', 5, 1]]);
      const res = await uploadPreview(agent, file);
      const rows = await rowsOf(agent, res.body.batch.id);
      expect(rows[0]).toMatchObject({ status: 'VALID', barcode: '0012345678905' });
      expect(rows[0].warnings.map((w: { code: string }) => w.code)).toEqual(['LEADING_ZEROS_RESTORED']);
      // the same product typed as text in the next row is a duplicate of the first
      expect(rows[1]).toMatchObject({ status: 'DUPLICATE_IN_FILE', duplicateOfRow: 2, barcode: '0012345678905' });
    });

    it('finds duplicates inside the file, even when the barcode is written in another GTIN form', async () => {
      const { agent } = await setupInventory(t);
      const file = await workbookBuffer([EN_HEADER, [barcode(20), 'A', 1, 1], [barcode(21), 'B', 1, 1], [barcode(20), 'A again', 2, 2]]);
      const res = await uploadPreview(agent, file);
      expect(res.body.batch.counts).toMatchObject({ valid: 2, duplicateInFile: 1 });
      const rows = await rowsOf(agent, res.body.batch.id);
      expect(rows[2]).toMatchObject({ status: 'DUPLICATE_IN_FILE', duplicateOfRow: 2 });
      expect(rows[2].reasons[0]).toMatchObject({ code: 'DUPLICATE_IN_FILE', params: { row: 2 } });
    });

    it('validates the pack columns: both or neither, 2..1000, and no clashes between rows', async () => {
      const { agent } = await setupInventory(t);
      const file = await workbookBuffer([
        [...EN_HEADER, 'Pack Barcode', 'Units per Pack'],
        [barcode(30), 'Beer', 5.5, 48, barcode(31), 6], // 2 ok
        [barcode(32), 'no units', 1, 1, barcode(33), null], // 3
        [barcode(34), 'one unit', 1, 1, barcode(35), 1], // 4
        [barcode(36), 'same', 1, 1, barcode(36), 6], // 5
        [barcode(37), 'bad pack check', 1, 1, '7290000000000', 6], // 6
        [barcode(38), 'units only', 1, 1, null, 6], // 7
        [barcode(31), 'uses an earlier pack barcode', 1, 1], // 8
        [barcode(39), 'pack of an earlier product', 1, 1, barcode(30), 6], // 9
        [barcode(40), 'huge pack', 1, 1, barcode(41), 5000], // 10
      ]);
      const res = await uploadPreview(agent, file);
      expect(res.body.batch.counts).toMatchObject({ valid: 1, invalid: 8, withPackLink: 1 });
      const rows = await rowsOf(agent, res.body.batch.id);
      const codes = Object.fromEntries(rows.map((r) => [r.rowNumber, r.reasons.map((x: { code: string }) => x.code)]));
      expect(codes).toEqual({
        2: [],
        3: ['PACK_INCOMPLETE'],
        4: ['INVALID_UNITS_PER_PACK'],
        5: ['PACK_SAME_AS_BARCODE'],
        6: ['INVALID_PACK_BARCODE'],
        7: ['PACK_INCOMPLETE'],
        8: ['BARCODE_CONFLICT_IN_FILE'],
        9: ['BARCODE_CONFLICT_IN_FILE'],
        10: ['INVALID_UNITS_PER_PACK'],
      });
      expect(rows[0]).toMatchObject({ packBarcode: barcode(31), unitsPerPack: 6 });
    });

    it('recognises products that already exist in the ACTIVE session, whatever the spelling of the barcode', async () => {
      const { agent, user, session } = await setupInventory(t);
      const milk = await createProduct(t, { countSessionId: session.id, userId: user.id, barcode: barcode(50), name: 'Milk', unitPriceAgorot: 690, quantity: 10 });
      const sixPack = await createProduct(t, {
        countSessionId: session.id,
        userId: user.id,
        barcode: barcode(51),
        name: 'Beer',
        unitPriceAgorot: 550,
        quantity: 4,
        packLinks: [{ barcode: barcode(52), unitsPerScan: 6, label: '6-pack' }],
      });
      // an EAN-8 stored the way a scanner without normalisation would have stored it
      await createProduct(t, { countSessionId: session.id, userId: user.id, barcode: '12345670', name: 'Gum', unitPriceAgorot: 300, quantity: 2 });
      const file = await workbookBuffer([
        [...EN_HEADER, 'Pack Barcode', 'Units per Pack'],
        [barcode(50), 'Milk NEW', 7.5, 4], // 2: exists
        ['0000012345670', 'Gum new', 3.5, 9], // 3: the EAN-8 product, other spelling
        [barcode(53), 'new, pack taken', 1, 1, barcode(51), 6], // 4: its pack barcode is another product's own barcode
        [barcode(51), 'Beer', 5.5, 1, barcode(52), 6], // 5: exists, the pack link is already there
        [barcode(51), 'Beer', 5.5, 1, barcode(52), 12], // 6: DUPLICATE_IN_FILE of row 5
        [barcode(52), 'a pack as a product', 1, 1], // 7: this barcode is a 6-pack link of Beer
      ]);
      const res = await uploadPreview(agent, file);
      const rows = await rowsOf(agent, res.body.batch.id);
      expect(rows[0]).toMatchObject({ status: 'EXISTS', existing: { productId: milk.id, name: 'Milk', unitPriceAgorot: 690, quantity: 10, version: 0 } });
      expect(rows[1]).toMatchObject({ status: 'EXISTS', barcode: '0000012345670' });
      expect(rows[1].existing.name).toBe('Gum');
      expect(rows[2].reasons[0].code).toBe('PACK_BARCODE_TAKEN');
      expect(rows[3]).toMatchObject({ status: 'EXISTS', existing: { productId: sixPack.id } });
      expect(rows[3].warnings.map((w: { code: string }) => w.code)).toEqual(['PACK_LINK_ALREADY_EXISTS']);
      expect(rows[4].status).toBe('DUPLICATE_IN_FILE');
      expect(rows[5]).toMatchObject({ status: 'INVALID' });
      expect(rows[5].reasons[0].code).toBe('BARCODE_IS_PACK_LINK');
      expect(res.body.batch.counts).toMatchObject({ exists: 3, invalid: 2, duplicateInFile: 1 });
    });

    it('needs an ACTIVE session', async () => {
      const { agent } = await setupInventory(t);
      await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED', endedAt: new Date() } });
      const res = await uploadPreview(agent, await workbookBuffer([EN_HEADER, [barcode(60), 'X', 1, 1]]));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SESSION_NOT_ACTIVE');
    });

    it('rejects bad uploads with typed errors', async () => {
      const { agent } = await setupInventory(t);
      const noFile = await agent.post('/api/excel/import/preview');
      expect(noFile.status).toBe(400);
      expect(noFile.body.error.details.code).toBe('NO_FILE');

      const text = await uploadPreview(agent, Buffer.from('barcode,name,price,qty\n1,2,3,4'), 'data.xlsx');
      expect(text.status).toBe(400);
      expect(text.body.error.details.code).toBe('INVALID_FILE');

      const missing = await uploadPreview(agent, await workbookBuffer([['Barcode', 'Product Name'], [barcode(61), 'X']]));
      expect(missing.status).toBe(400);
      expect(missing.body.error.details).toMatchObject({ code: 'MISSING_COLUMNS', missing: ['unitPrice', 'quantity'] });

      const noHeader = await uploadPreview(agent, await workbookBuffer([['foo', 'bar'], [1, 2]]));
      expect(noHeader.body.error.details.code).toBe('NO_HEADER');

      const headerOnly = await uploadPreview(agent, await workbookBuffer([EN_HEADER]));
      expect(headerOnly.body.error.details.code).toBe('NO_ROWS');

      const big = await uploadPreview(agent, Buffer.alloc(IMPORT_MAX_FILE_BYTES + 1024, 1));
      expect(big.status).toBe(413);
      expect(big.body.error.code).toBe('PAYLOAD_TOO_LARGE');

      const manyRows = [EN_HEADER as readonly string[], ...Array.from({ length: IMPORT_MAX_ROWS + 1 }, (_, i) => [barcode(i + 100), `P${i}`, 1, 1])];
      const many = await uploadPreview(agent, await workbookBuffer(manyRows));
      expect(many.status).toBe(400);
      expect(many.body.error.details.code).toBe('TOO_MANY_ROWS');
    });

    it('refuses a zip that declares an absurd uncompressed size', async () => {
      const real = await workbookBuffer([EN_HEADER, [barcode(62), 'X', 1, 1]]);
      expect(() => assertSafeXlsx(real)).not.toThrow();
      const forged = Buffer.from(real);
      // set the uncompressed size of the first central-directory entry to 4 GB - 1
      const central = forged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      forged.writeUInt32LE(0xfffffffe, central + 24);
      expect(() => assertSafeXlsx(forged)).toThrow(/valid .xlsx/);
      expect(() => assertSafeXlsx(Buffer.from('plain text, not a zip at all'))).toThrow(/valid .xlsx/);
    });

    it('is private to the user who uploaded it, and expires after 30 minutes', async () => {
      const { agent } = await setupInventory(t);
      const other = await createUserAndLogin(t);
      const res = await uploadPreview(agent, await workbookBuffer([EN_HEADER, [barcode(63), 'X', 1, 1]]));
      const id = res.body.batch.id as string;
      expect((await other.agent.get(`/api/excel/import/${id}`)).status).toBe(404);
      expect((await other.agent.get(`/api/excel/import/${id}/rows`)).status).toBe(404);
      expect((await commitImportRequest(other.agent, id)).status).toBe(404);

      expect((await agent.get(`/api/excel/import/${id}`)).status).toBe(200);
      t.clock.advance(31 * 60_000);
      expect((await agent.get(`/api/excel/import/${id}`)).status).toBe(404);
      expect((await commitImportRequest(agent, id)).status).toBe(404);
      // the next upload removes expired previews
      await uploadPreview(agent, await workbookBuffer([EN_HEADER, [barcode(64), 'Y', 1, 1]]));
      expect(await t.prisma.importBatch.count({ where: { id } })).toBe(0);
    });

    it('can be cancelled', async () => {
      const { agent } = await setupInventory(t);
      const res = await uploadPreview(agent, await workbookBuffer([EN_HEADER, [barcode(65), 'X', 1, 1]]));
      const cancelled = await agent.delete(`/api/excel/import/${res.body.batch.id}`);
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.batch.status).toBe('CANCELLED');
      expect((await commitImportRequest(agent, res.body.batch.id)).status).toBe(404);
    });
  });

  describe('commit', () => {
    it('creates products in one transaction with IMPORT_* events (never PRODUCT_CREATE) sharing one operationId', async () => {
      const { agent, user, session } = await setupInventory(t, { quantity: 1 });
      const file = await workbookBuffer([
        [...EN_HEADER, 'Pack Barcode', 'Units per Pack'],
        [barcode(70), 'Milk 3%', 6.9, 24],
        [barcode(71), 'Beer', 5.5, 48, barcode(72), 6],
        [barcode(73), 'Bread', 12, 0],
        [barcode(74), '', 1, 1], // invalid
        [barcode(70), 'Milk again', 6.9, 1], // duplicate in file
      ]);
      const preview = await uploadPreview(agent, file);
      t.clearEvents();
      const res = await commitImportRequest(agent, preview.body.batch.id);
      expect(res.status).toBe(200);
      const { result } = res.body;
      expect(result).toMatchObject({
        created: 3,
        updated: 0,
        skippedInvalid: 1,
        skippedDuplicates: 1,
        skippedExisting: 0,
        packLinksCreated: 1,
        totalRows: 5,
        conflicts: [],
        countSessionId: session.id,
      });

      // the products
      const products = await t.prisma.product.findMany({ where: { countSessionId: session.id, source: 'IMPORT' }, include: { barcodes: true }, orderBy: { name: 'asc' } });
      expect(products.map((p) => [p.name, p.primaryBarcode, p.unitPriceAgorot, p.quantity, p.kind, p.version, p.createdById])).toEqual([
        ['Beer', barcode(71), 550, 48, 'UNIT', 0, user.id],
        ['Bread', barcode(73), 1200, 0, 'UNIT', 0, user.id],
        ['Milk 3%', barcode(70), 690, 24, 'UNIT', 0, user.id],
      ]);
      const beer = products[0]!;
      expect(beer.barcodes.map((b) => [b.barcode, b.unitsPerScan]).sort()).toEqual([[barcode(71), 1], [barcode(72), 6]].sort());
      // the pack barcode now scans as 6 units of the single product
      const scanned = await agent.get(`/api/products/by-barcode/${barcode(72)}`);
      expect(scanned.body).toMatchObject({ unitsPerScan: 6, matchedBarcode: barcode(72) });
      expect(scanned.body.product.id).toBe(beer.id);

      // the audit trail: ONE summary + one event per product, all under one operationId, no PRODUCT_CREATE
      const summary = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'EXCEL_IMPORT' } });
      const events = await t.prisma.auditEvent.findMany({ where: { operationId: summary.operationId }, orderBy: { action: 'asc' } });
      expect(result.operationId).toBe(summary.operationId);
      expect(events.map((e) => e.action).sort()).toEqual(['EXCEL_IMPORT', 'IMPORT_PRODUCT_CREATE', 'IMPORT_PRODUCT_CREATE', 'IMPORT_PRODUCT_CREATE']);
      expect(await t.prisma.auditEvent.count({ where: { action: 'PRODUCT_CREATE', countSessionId: session.id } })).toBe(0);
      expect(await t.prisma.auditEvent.count({ where: { action: { startsWith: 'QTY_' }, countSessionId: session.id } })).toBe(0);
      for (const event of events) expect(event).toMatchObject({ userId: user.id, countSessionId: session.id, method: 'IMPORT' });
      const created = events.filter((e) => e.action === 'IMPORT_PRODUCT_CREATE');
      const beerEvent = created.find((e) => e.productId === beer.id)!;
      expect(beerEvent).toMatchObject({ barcode: barcode(71), qtyBefore: 0, qtyDelta: 48, qtyAfter: 48, priceAfterAgorot: 550 });
      expect(JSON.parse(beerEvent.newValue!)).toMatchObject({ name: 'Beer', unitPriceAgorot: 550, quantity: 48, packLink: { barcode: barcode(72), unitsPerScan: 6 } });
      expect(JSON.parse(summary.newValue!)).toMatchObject({ created: 3, skippedInvalid: 1, skippedDuplicates: 1 });

      // the batch is committed, and the session totals include the import
      const batch = await t.prisma.importBatch.findUniqueOrThrow({ where: { id: preview.body.batch.id } });
      expect(batch.status).toBe('COMMITTED');
      expect(batch.committedAt).not.toBeNull();
      const totals = await agent.get(`/api/count-sessions/${session.id}`);
      expect(totals.body.session.totals).toMatchObject({ productCount: 4, unitCount: 1 + 24 + 48 + 0 });

      // other devices get ONE activity event and ONE session refresh, not one message per row
      expect(t.events.filter((e) => e.type === 'activity:new')).toHaveLength(1);
      expect(t.events.filter((e) => e.type === 'session:status')).toHaveLength(1);
      expect(t.events.filter((e) => e.type === 'product:created')).toHaveLength(0);
    });

    it('applies the action chosen per row, with a default that does nothing (never overwrites silently)', async () => {
      const { agent, user, session } = await setupInventory(t);
      const mk = (n: number, name: string, price: number, quantity: number) =>
        createProduct(t, { countSessionId: session.id, userId: user.id, barcode: barcode(n), name, unitPriceAgorot: price, quantity });
      const p1 = await mk(80, 'One', 100, 10);
      const p2 = await mk(81, 'Two', 200, 20);
      const p3 = await mk(82, 'Three', 300, 30);
      const p4 = await mk(83, 'Four', 400, 40);
      const file = await workbookBuffer([
        EN_HEADER,
        [barcode(80), 'One renamed', 1.5, 7], // row 2
        [barcode(81), 'Two renamed', 2.5, 7], // row 3
        [barcode(82), 'Three renamed', 3.5, 7], // row 4
        [barcode(83), 'Four renamed', 4.5, 7], // row 5
        [barcode(84), 'Brand new', 9, 2], // row 6
      ]);

      // 1) no choice made: the default SKIP leaves every existing product alone, new rows are still created
      const first = await uploadPreview(agent, file);
      expect(first.body.batch.counts).toMatchObject({ exists: 4, valid: 1 });
      const skipped = await commitImportRequest(agent, first.body.batch.id);
      expect(skipped.body.result).toMatchObject({ created: 1, updated: 0, skippedExisting: 4 });
      const unchanged = await t.prisma.product.findMany({ where: { id: { in: [p1.id, p2.id, p3.id, p4.id] } }, orderBy: { name: 'asc' } });
      expect(unchanged.map((p) => [p.name, p.unitPriceAgorot, p.quantity, p.version])).toEqual([
        ['Four', 400, 40, 0],
        ['One', 100, 10, 0],
        ['Three', 300, 30, 0],
        ['Two', 200, 20, 0],
      ]);

      // 2) now choose per row (barcode(84) exists now, from step 1, so it is an EXISTS row too)
      const second = await uploadPreview(agent, file);
      expect(second.body.batch.counts).toMatchObject({ exists: 5, valid: 0 });
      const res = await commitImportRequest(agent, second.body.batch.id, {
        defaultExistingAction: 'SKIP',
        overrides: { '2': 'UPDATE_NAME_PRICE', '3': 'REPLACE_QUANTITY', '4': 'ADD_QUANTITY', '5': 'SKIP' },
      });
      expect(res.body.result).toMatchObject({ created: 0, updated: 3, updatedNameAndPrice: 1, replacedQuantity: 1, addedQuantity: 1, skippedExisting: 2 });
      const after = Object.fromEntries((await t.prisma.product.findMany({ where: { countSessionId: session.id } })).map((p) => [p.primaryBarcode, p]));
      expect(after[barcode(80)]).toMatchObject({ name: 'One renamed', unitPriceAgorot: 150, quantity: 10, version: 1, updatedById: user.id });
      expect(after[barcode(81)]).toMatchObject({ name: 'Two', unitPriceAgorot: 200, quantity: 7, version: 1 });
      expect(after[barcode(82)]).toMatchObject({ name: 'Three', unitPriceAgorot: 300, quantity: 37, version: 1 });
      expect(after[barcode(83)]).toMatchObject({ name: 'Four', unitPriceAgorot: 400, quantity: 40, version: 0 });

      // the events: one IMPORT_PRODUCT_UPDATE per changed product with exact before/after
      const operationId = res.body.result.operationId as string;
      expect(await eventCounts(operationId)).toEqual({ EXCEL_IMPORT: 1, IMPORT_PRODUCT_UPDATE: 3 });
      const updates = await t.prisma.auditEvent.findMany({ where: { operationId, action: 'IMPORT_PRODUCT_UPDATE' }, orderBy: { barcode: 'asc' } });
      expect(updates[0]).toMatchObject({ barcode: barcode(80), priceBeforeAgorot: 100, priceAfterAgorot: 150, qtyDelta: null });
      expect(JSON.parse(updates[0]!.prevValue!)).toMatchObject({ name: 'One', unitPriceAgorot: 100, quantity: 10 });
      expect(JSON.parse(updates[0]!.newValue!)).toMatchObject({ name: 'One renamed', unitPriceAgorot: 150, quantity: 10 });
      expect(updates[1]).toMatchObject({ barcode: barcode(81), qtyBefore: 20, qtyDelta: -13, qtyAfter: 7 });
      expect(updates[2]).toMatchObject({ barcode: barcode(82), qtyBefore: 30, qtyDelta: 7, qtyAfter: 37 });

      // 3) one default for all rows: add the file's numbers to every existing quantity
      const third = await uploadPreview(agent, await workbookBuffer([EN_HEADER, [barcode(83), 'Four', 4, 5]]));
      const added = await commitImportRequest(agent, third.body.batch.id, { defaultExistingAction: 'ADD_QUANTITY' });
      expect(added.body.result).toMatchObject({ addedQuantity: 1 });
      expect((await t.prisma.product.findFirstOrThrow({ where: { countSessionId: session.id, primaryBarcode: barcode(83) } })).quantity).toBe(45);
    });

    it('skips an existing row whose chosen action would change nothing, and adds a pack link to an existing product', async () => {
      const { agent, user, session } = await setupInventory(t);
      const milk = await createProduct(t, { countSessionId: session.id, userId: user.id, barcode: barcode(90), name: 'Milk', unitPriceAgorot: 690, quantity: 4 });
      const file = await workbookBuffer([
        [...EN_HEADER, 'Pack Barcode', 'Units per Pack'],
        [barcode(90), 'Milk', 6.9, 4], // identical
        [barcode(91), 'Other', 1, 1],
      ]);
      const same = await uploadPreview(agent, file);
      const res = await commitImportRequest(agent, same.body.batch.id, { defaultExistingAction: 'UPDATE_NAME_PRICE' });
      expect(res.body.result).toMatchObject({ created: 1, updated: 0, skippedExisting: 1 });
      expect((await t.prisma.product.findUniqueOrThrow({ where: { id: milk.id } })).version).toBe(0);

      const withPack = await workbookBuffer([[...EN_HEADER, 'Pack Barcode', 'Units per Pack'], [barcode(90), 'Milk', 6.9, 2, barcode(92), 12]]);
      const preview = await uploadPreview(agent, withPack);
      const added = await commitImportRequest(agent, preview.body.batch.id, { defaultExistingAction: 'ADD_QUANTITY' });
      expect(added.body.result).toMatchObject({ updated: 1, addedQuantity: 1, packLinksCreated: 1 });
      const product = await t.prisma.product.findUniqueOrThrow({ where: { id: milk.id }, include: { barcodes: true } });
      expect(product.quantity).toBe(6);
      expect(product.barcodes.map((b) => [b.barcode, b.unitsPerScan]).sort()).toEqual([[barcode(90), 1], [barcode(92), 12]].sort());
      const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { operationId: added.body.result.operationId, action: 'IMPORT_PRODUCT_UPDATE' } });
      expect(JSON.parse(event.newValue!).packLink).toEqual({ barcode: barcode(92), unitsPerScan: 12 });
    });

    it('does not overwrite what changed after the preview: stale rows are reported, adds still apply, no duplicate is created', async () => {
      const { agent, user, session } = await setupInventory(t);
      const stale = await createProduct(t, { countSessionId: session.id, userId: user.id, barcode: barcode(100), name: 'Stale', unitPriceAgorot: 100, quantity: 10 });
      const fresh = await createProduct(t, { countSessionId: session.id, userId: user.id, barcode: barcode(101), name: 'Fresh', unitPriceAgorot: 100, quantity: 10 });
      const file = await workbookBuffer([EN_HEADER, [barcode(100), 'Stale', 1, 99], [barcode(101), 'Fresh', 1, 99], [barcode(102), 'Appears meanwhile', 5, 3]]);
      const preview = await uploadPreview(agent, file);
      expect(preview.body.batch.counts).toMatchObject({ exists: 2, valid: 1 });

      // meanwhile a counter scans "Stale" and someone creates the barcode the import wants to create
      expect((await postQuantity(agent, stale.id, { op: 'ADD', amount: 1 })).status).toBe(200);
      await createProduct(t, { countSessionId: session.id, userId: user.id, barcode: barcode(102), name: 'Created by hand', unitPriceAgorot: 777, quantity: 1 });

      const res = await commitImportRequest(agent, preview.body.batch.id, {
        defaultExistingAction: 'REPLACE_QUANTITY',
        overrides: { '3': 'ADD_QUANTITY' },
      });
      expect(res.status).toBe(200);
      expect(res.body.result.conflicts).toEqual([
        { rowNumber: 2, barcode: barcode(100), action: 'REPLACE_QUANTITY', reason: 'CHANGED_SINCE_PREVIEW' },
        { rowNumber: 4, barcode: barcode(102), action: 'CREATE', reason: 'EXISTS_NOW' },
      ]);
      expect(res.body.result).toMatchObject({ created: 0, updated: 1, addedQuantity: 1 });
      expect((await t.prisma.product.findUniqueOrThrow({ where: { id: stale.id } })).quantity).toBe(11); // the counter's +1 survived
      expect((await t.prisma.product.findUniqueOrThrow({ where: { id: fresh.id } })).quantity).toBe(109); // 10 + 99, atomic add
      const same = await t.prisma.product.findMany({ where: { countSessionId: session.id, primaryBarcode: barcode(102) } });
      expect(same).toHaveLength(1);
      expect(same[0]).toMatchObject({ name: 'Created by hand', unitPriceAgorot: 777 });
    });

    it('rolls EVERYTHING back when anything fails, and the same clientOpId can be retried', async () => {
      const { agent, session } = await setupInventory(t);
      const file = await workbookBuffer([EN_HEADER, [barcode(110), 'A', 1, 1], [barcode(111), 'B', 2, 2], [barcode(112), 'C', 3, 3]]);
      const preview = await uploadPreview(agent, file);
      const before = await t.prisma.auditEvent.count();
      const clientOpId = 'import-rollback-test-1';

      // the summary event is written last: failing there proves the products and per-row events roll back too
      vi.spyOn(auditService, 'record').mockRejectedValueOnce(new Error('disk on fire'));
      const failed = await agent.post(`/api/excel/import/${preview.body.batch.id}/commit`).send({ clientOpId });
      expect(failed.status).toBe(500);
      expect(await t.prisma.product.count({ where: { countSessionId: session.id } })).toBe(1);
      expect(await t.prisma.productBarcode.count({ where: { countSessionId: session.id } })).toBe(1);
      expect(await t.prisma.auditEvent.count()).toBe(before);
      expect((await t.prisma.importBatch.findUniqueOrThrow({ where: { id: preview.body.batch.id } })).status).toBe('PREVIEW');
      expect(await t.prisma.processedOperation.count({ where: { clientOpId } })).toBe(0);

      // the retry with the SAME key now works
      vi.restoreAllMocks();
      const retry = await agent.post(`/api/excel/import/${preview.body.batch.id}/commit`).send({ clientOpId });
      expect(retry.status).toBe(200);
      expect(retry.body.result).toMatchObject({ created: 3 });
      expect(await t.prisma.product.count({ where: { countSessionId: session.id } })).toBe(4);
    });

    it('is idempotent: the same clientOpId replays the first result, another key cannot import twice', async () => {
      const { agent, session } = await setupInventory(t);
      const preview = await uploadPreview(agent, await workbookBuffer([EN_HEADER, [barcode(120), 'A', 1, 1]]));
      const body = { clientOpId: 'import-idempotent-1', defaultExistingAction: 'SKIP', overrides: {} };
      const first = await agent.post(`/api/excel/import/${preview.body.batch.id}/commit`).send(body);
      expect(first.status).toBe(200);
      expect(first.body.result.replayed).toBe(false);
      const second = await agent.post(`/api/excel/import/${preview.body.batch.id}/commit`).send(body);
      expect(second.status).toBe(200);
      expect(second.body.result).toMatchObject({ replayed: true, operationId: first.body.result.operationId, created: 1 });
      expect(await t.prisma.auditEvent.count({ where: { action: 'IMPORT_PRODUCT_CREATE', countSessionId: session.id } })).toBe(1);

      const other = await commitImportRequest(agent, preview.body.batch.id);
      expect(other.status).toBe(409);
      expect(await t.prisma.product.count({ where: { countSessionId: session.id, primaryBarcode: barcode(120) } })).toBe(1);
    });

    it('refuses to commit into a session that is no longer ACTIVE', async () => {
      const { agent, session } = await setupInventory(t);
      const preview = await uploadPreview(agent, await workbookBuffer([EN_HEADER, [barcode(130), 'A', 1, 1]]));
      await t.prisma.countSession.update({ where: { id: session.id }, data: { status: 'COMPLETED', endedAt: new Date() } });
      const res = await commitImportRequest(agent, preview.body.batch.id);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SESSION_NOT_ACTIVE');
      expect(await t.prisma.product.count({ where: { countSessionId: session.id, primaryBarcode: barcode(130) } })).toBe(0);
    });

    it('rejects a malformed commit body', async () => {
      const { agent } = await setupInventory(t);
      const preview = await uploadPreview(agent, await workbookBuffer([EN_HEADER, [barcode(140), 'A', 1, 1]]));
      const id = preview.body.batch.id as string;
      expect((await agent.post(`/api/excel/import/${id}/commit`).send({})).status).toBe(400);
      expect((await commitImportRequest(agent, id, { defaultExistingAction: 'DELETE_EVERYTHING' })).status).toBe(400);
      expect((await commitImportRequest(agent, id, { overrides: { abc: 'SKIP' } })).status).toBe(400);
    });

    it('commits a 3,000-row import quickly in one transaction', async () => {
      const { agent, session } = await setupInventory(t);
      const rows = [EN_HEADER as readonly string[], ...Array.from({ length: 3000 }, (_, i) => [barcode(1000 + i), `Bulk ${i}`, 1 + (i % 50), i % 20])];
      const preview = await uploadPreview(agent, await workbookBuffer(rows));
      expect(preview.body.batch.counts).toMatchObject({ valid: 3000 });
      const started = Date.now();
      const res = await commitImportRequest(agent, preview.body.batch.id);
      expect(res.status).toBe(200);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await t.prisma.product.count({ where: { countSessionId: session.id } })).toBe(3001);
      expect(await t.prisma.auditEvent.count({ where: { operationId: res.body.result.operationId } })).toBe(3001);
    });
  });

  describe('template', () => {
    it('serves the template in English and Hebrew with valid example barcodes', async () => {
      const { agent } = await setupInventory(t);
      for (const [lang, header] of [['en', ['Barcode', 'Product Name', 'Unit Price', 'Quantity', 'Pack Barcode', 'Units per Pack']], ['he', ['ברקוד', 'שם מוצר', 'מחיר יחידה', 'כמות', 'ברקוד מארז', 'יחידות במארז']]] as const) {
        const res = await asBinary(agent.get('/api/excel/import/template').query({ lang }));
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('spreadsheetml');
        expect(res.headers['content-disposition']).toContain('stockcounter-import-template');
        const workbook = await readWorkbook(res.body as Buffer);
        const sheet = workbook.worksheets[0]!;
        expect((sheet.getRow(1).values as string[]).slice(1)).toEqual(header);
        expect(sheet.rowCount).toBe(1); // headers only: nothing to import by accident
        expect(sheet.views[0]).toMatchObject({ state: 'frozen', ySplit: 1, rightToLeft: lang === 'he' });
        const guide = workbook.worksheets[1]!;
        const examples = [guide.getRow(guide.rowCount - 1).getCell(1).text, guide.getRow(guide.rowCount).getCell(1).text, guide.getRow(guide.rowCount).getCell(5).text];
        for (const example of examples) expect(normalizeGtin(example)).not.toBeNull();
        // headers-only import is refused with a clear reason
        const upload = await uploadPreview(agent, res.body as Buffer);
        expect(upload.status).toBe(400);
        expect(upload.body.error.details.code).toBe('NO_ROWS');
      }
    });
  });
});
