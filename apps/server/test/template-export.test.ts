 
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ROWS_PER_PAGE,
  TEMPLATE_PATH,
  buildNotebookWorkbook,
  planNotebookRows,
  safeFileNamePart,
} from '../src/modules/excel/template-export.js';
import type { NotebookEvent, NotebookProduct, NotebookRow } from '../src/modules/excel/template-export.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { asBinary, readWorkbook } from './helpers/excel.js';
import { createCountSession, createProduct, createUserAndLogin } from './helpers/fixtures.js';

/** The owner's file, as the owner sent it (11,333 bytes): it must never change. */
const TEMPLATE_SHA256 = '7241bba2400371ac5e0a3b5771ccce56c3e174cf7ce355e757dc344518ea8ac6';
const PAGE_PREFIX = " אקסטרא מארקט מג'ד אלכרום     מס' דף ";

const template = readFileSync(TEMPLATE_PATH);

function makeRows(count: number): NotebookRow[] {
  return Array.from({ length: count }, (_unused, i) => ({
    name: `מוצר ${i + 1}`,
    unit: i % 2 === 0 ? '1/1' : '1/6',
    quantity: i + 1,
    unitPriceAgorot: 100 * (i + 1) + 5,
    scanner: i % 3 === 0 ? 'סופר 1' : 'סופר 2',
    firstCountedAt: new Date(Date.UTC(2026, 11, 1, 8, 0, i)),
  }));
}

async function load(rows: NotebookRow[]) {
  const built = await buildNotebookWorkbook(rows, template);
  const workbook = await readWorkbook(built.buffer);
  return { built, workbook, zip: await JSZip.loadAsync(built.buffer) };
}

const text = (sheet: ExcelJS.Worksheet, ref: string): unknown => sheet.getCell(ref).value;
const formula = (sheet: ExcelJS.Worksheet, ref: string): string | undefined => (sheet.getCell(ref).value as { formula?: string } | null)?.formula;
const part = async (zip: JSZip, name: string): Promise<string> => zip.file(name)!.async('string');

describe('the template in the repository', () => {
  it("is the owner's file, byte for byte", () => {
    expect(template.length).toBe(9_464);
    expect(createHash('sha256').update(template).digest('hex')).toBe(TEMPLATE_SHA256);
  });
});

describe('notebook workbook: pages', () => {
  it.each([
    [0, 1],
    [1, 1],
    [35, 1],
    [36, 2],
    [71, 3],
  ])('%i rows -> %i sheet(s), continuous numbering, "N מתוך T", row formulas and G39', async (count, pages) => {
    const { built, workbook } = await load(makeRows(count));
    expect(built.pages).toBe(pages);
    expect(workbook.worksheets.map((s) => s.name)).toEqual(Array.from({ length: pages }, (_u, i) => `גיליון${i + 1}`));

    for (let page = 1; page <= pages; page += 1) {
      const sheet = workbook.worksheets[page - 1]!;
      expect(text(sheet, 'A2')).toBe(`${PAGE_PREFIX}${page} מתוך ${pages}`);
      for (let k = 0; k < ROWS_PER_PAGE; k += 1) {
        const r = 4 + k;
        const index = (page - 1) * ROWS_PER_PAGE + k; // 0-based position in the whole notebook
        expect(text(sheet, `A${r}`)).toBe(index + 1);
        if (index < count) {
          expect(text(sheet, `B${r}`)).toBe(`מוצר ${index + 1}`);
          expect(text(sheet, `D${r}`)).toBe(index + 1);
          expect(text(sheet, `E${r}`)).toBe((100 * (index + 1) + 5) / 100);
          expect(formula(sheet, `G${r}`)).toBe(`F${r}*D${r}`);
          expect(text(sheet, `H${r}`)).toBe(index % 3 === 0 ? 'סופר 1' : 'סופר 2');
        } else {
          // unused rows keep the template's empty cells
          for (const col of 'BCDEFGHI') expect(text(sheet, `${col}${r}`)).toBeNull();
        }
        // F (מחיר ללא מע"מ) and I (הערות) are ALWAYS empty
        expect(text(sheet, `F${r}`)).toBeNull();
        expect(text(sheet, `I${r}`)).toBeNull();
      }
      expect(formula(sheet, 'G39')).toBe('SUM(G4:G38)');
    }
  });

  it('writes the unit, the price in shekels (not agorot) and the worker name', async () => {
    const { workbook } = await load([{ name: 'חלב 3% 1 ליטר', unit: 'ק"ג', quantity: 12, unitPriceAgorot: 690, scanner: 'סופר 1, סופר 2', firstCountedAt: new Date() }]);
    const sheet = workbook.worksheets[0]!;
    expect(text(sheet, 'B4')).toBe('חלב 3% 1 ליטר');
    expect(text(sheet, 'C4')).toBe('ק"ג');
    expect(text(sheet, 'D4')).toBe(12);
    expect(text(sheet, 'E4')).toBe(6.9);
    expect(text(sheet, 'H4')).toBe('סופר 1, סופר 2');
  });

  it('escapes XML in names and drops control characters', async () => {
    const { workbook } = await load([{ name: 'A & B <שמן> "x"\u0001', unit: '1/1', quantity: 1, unitPriceAgorot: 100, scanner: 'a<b', firstCountedAt: new Date() }]);
    const sheet = workbook.worksheets[0]!;
    expect(text(sheet, 'B4')).toBe('A & B <שמן> "x"');
    expect(text(sheet, 'H4')).toBe('a<b');
  });
});

describe('notebook workbook: fidelity to the template', () => {
  const dataCell = (xml: string, ref: string): string =>
    xml.replace(new RegExp(`<c r="${ref}" s="(\\d+)"[^>]*?(?:/>|>[\\s\\S]*?</c>)`), (_m, style: string) => `<c r="${ref}" s="${style}"/>`);

  /** The sheet XML with every data cell emptied (A2, A4:I38, G39) and the two per-sheet attributes removed. */
  function withoutData(xml: string): string {
    let out = xml;
    for (const ref of ['A2', 'G39']) out = dataCell(out, ref);
    for (let r = 4; r <= 38; r += 1) for (const col of 'ABCDEFGHI') out = dataCell(out, `${col}${r}`);
    return out.replace(' tabSelected="1"', '').replace(/ xr:uid="\{[0-9A-F-]+\}"/, '');
  }

  const templateZipPromise = JSZip.loadAsync(template);

  it.each([1, 2, 3])('%i page(s): everything except the data cells equals the template', async (pages) => {
    const { built, zip } = await load(makeRows((pages - 1) * ROWS_PER_PAGE + 10));
    expect(built.pages).toBe(pages);
    const original = await templateZipPromise;
    const expected = withoutData(await part(original, 'xl/worksheets/sheet1.xml'));

    for (let page = 1; page <= pages; page += 1) {
      const actual = withoutData(await part(zip, `xl/worksheets/sheet${page}.xml`));
      expect(actual).toBe(expected);
    }

    // The shared parts are the template's own bytes.
    for (const name of ['xl/styles.xml', 'xl/theme/theme1.xml', 'xl/sharedStrings.xml', '_rels/.rels', 'docProps/core.xml']) {
      expect(await part(zip, name)).toBe(await part(original, name));
    }
    // The workbook parts differ only by the added sheets.
    const strip = (xml: string): string =>
      xml
        .replace(/<sheet name="גיליון[2-9]\d*"[^>]*\/>/g, '')
        .replace(/<Relationship Id="rId\d+" Type="[^"]*worksheet" Target="worksheets\/sheet[2-9]\d*\.xml"\/>/g, '')
        .replace(/<Override PartName="\/xl\/worksheets\/sheet[2-9]\d*\.xml"[^>]*\/>/g, '');
    for (const name of ['xl/workbook.xml', 'xl/_rels/workbook.xml.rels', '[Content_Types].xml']) {
      expect(strip(await part(zip, name))).toBe(await part(original, name));
    }
  });

  it('every cloned sheet keeps the layout: widths, merges, RTL, header and footer rows, and only one tab is selected', async () => {
    const { workbook, zip } = await load(makeRows(40));
    const widths = [3.625, 35.625, 8.125, 6.625, 8.5, 13.125, 10.125, 10.125, 13.25];
    for (const sheet of workbook.worksheets) {
      expect(sheet.columns.map((c) => c.width)).toEqual(widths);
      expect([...(sheet.model.merges)].sort()).toEqual(['A1:I1', 'A2:I2', 'A40:I40', 'A41:I41', 'C39:F39', 'G39:I39']);
      expect(sheet.views[0]?.rightToLeft).toBe(true);
      expect(text(sheet, 'A1')).toBe('פנקס ספירת מלאי לתאריך 31/12/26');
      expect(['A3', 'B3', 'C3', 'D3', 'E3', 'F3', 'G3', 'H3', 'I3'].map((ref) => text(sheet, ref))).toEqual([
        "מס'",
        'פריטים',
        'יח מדידה',
        'כמות',
        'מחיר לצרכן',
        'מחיר ללא מע"מ',
        'סה"כ',
        'שם סורק',
        'הערות',
      ]);
      expect(text(sheet, 'C39')).toBe('סה"כ לדף ללא מע"מ :');
      expect(text(sheet, 'A40')).toBe("אקסטרא מארקט  מס' ע.מ  XXXXXXXXX");
      expect(String(text(sheet, 'A41'))).toContain('שמות הסופרים : 1. סופר 1');
    }
    expect((await part(zip, 'xl/worksheets/sheet1.xml')).includes('tabSelected="1"')).toBe(true);
    expect((await part(zip, 'xl/worksheets/sheet2.xml')).includes('tabSelected')).toBe(false);
  });
});

describe('notebook rows: one per worker per product', () => {
  const t = (n: number) => new Date(Date.UTC(2026, 11, 1, 8, 0, n));
  const product = (id: string, quantity: number, over: Partial<NotebookProduct> = {}): NotebookProduct => ({
    id,
    name: `P-${id}`,
    unitLabel: '1/1',
    unitPriceAgorot: 500,
    quantity,
    createdAt: t(0),
    ...over,
  });
  let n = 0;
  const ev = (productId: string, userId: string, qtyDelta: number, at: number): NotebookEvent => {
    n += 1;
    return { id: `e${String(n).padStart(4, '0')}`, productId, userId, displayName: userId === 'u1' ? 'סופר 1' : userId === 'u2' ? 'סופר 2' : 'סופר 4', createdAt: t(at), qtyDelta };
  };

  it("splits a product into one row per worker (sum of each worker's deltas), in the order first counted", () => {
    const rows = planNotebookRows(
      [product('a', 12)],
      [ev('a', 'u2', 4, 1), ev('a', 'u1', 5, 2), ev('a', 'u1', 3, 3), ev('a', 'u1', -1, 4), ev('a', 'u2', 1, 5)],
    );
    // u2: 4+1 = 5 (first at 1), u1: 5+3-1 = 7 (first at 2)
    expect(rows.map((r) => [r.scanner, r.quantity])).toEqual([
      ['סופר 2', 5],
      ['סופר 1', 7],
    ]);
    expect(rows.every((r) => r.name === 'P-a' && r.unit === '1/1' && r.unitPriceAgorot === 500)).toBe(true);
  });

  it('drops zero nets', () => {
    const rows = planNotebookRows([product('a', 6)], [ev('a', 'u1', 6, 1), ev('a', 'u2', 3, 2), ev('a', 'u2', -3, 3)]);
    expect(rows.map((r) => [r.scanner, r.quantity])).toEqual([['סופר 1', 6]]);
  });

  it('falls back to ONE row with the final quantity and all names when a worker net is negative', () => {
    const rows = planNotebookRows([product('a', 8)], [ev('a', 'u1', 10, 1), ev('a', 'u2', -2, 2)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quantity: 8, scanner: 'סופר 1, סופר 2' });
  });

  it("falls back when the nets do not add up to the product's final quantity", () => {
    const rows = planNotebookRows([product('a', 20)], [ev('a', 'u1', 5, 1), ev('a', 'u2', 4, 2)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quantity: 20, scanner: 'סופר 1, סופר 2' });
  });

  it('a product with a quantity and no counting events is one row with no scanner name', () => {
    const rows = planNotebookRows([product('a', 3)], []);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quantity: 3, scanner: '' });
  });

  it('excludes products whose final quantity is 0, and shows a missing unit as empty', () => {
    const rows = planNotebookRows([product('a', 0), product('b', 2, { unitLabel: null })], [ev('a', 'u1', 5, 1), ev('a', 'u1', -5, 2), ev('b', 'u1', 2, 3)]);
    expect(rows.map((r) => [r.name, r.unit])).toEqual([['P-b', '']]);
  });

  it('orders ALL rows by the time each was first counted, not by product', () => {
    const rows = planNotebookRows(
      [product('a', 3), product('b', 2)],
      [ev('a', 'u1', 1, 5), ev('b', 'u1', 2, 1), ev('a', 'u2', 2, 3)],
    );
    expect(rows.map((r) => `${r.name}/${r.scanner}`)).toEqual(['P-b/סופר 1', 'P-a/סופר 2', 'P-a/סופר 1']);
  });
});

describe('safeFileNamePart', () => {
  it('removes characters that are illegal in file names', () => {
    expect(safeFileNamePart('ספירה: 31/12 "סוף"?')).toBe('ספירה- 31-12 -סוף');
    expect(safeFileNamePart('///')).toBe('session');
  });
});

describe('GET /api/excel/export/template', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await createTestApp();
  });
  afterAll(async () => {
    await app.close();
  });

  async function scenario() {
    const a = await createUserAndLogin(app, { displayName: 'סופר 1' });
    const b = await createUserAndLogin(app, { displayName: 'סופר 2' });
    const session = await createCountSession(app, a.user.id, { name: 'ספירת סוף שנה' });
    const milk = await createProduct(app, { countSessionId: session.id, userId: a.user.id, name: 'חלב', unitPriceAgorot: 690, quantity: 12 });
    const eggs = await createProduct(app, { countSessionId: session.id, userId: a.user.id, name: 'ביצים', unitPriceAgorot: 1990, quantity: 8 });
    const empty = await createProduct(app, { countSessionId: session.id, userId: a.user.id, name: 'ריק', quantity: 0 });
    await app.prisma.product.update({ where: { id: milk.id }, data: { unitLabel: '1/6' } });
    let n = 0;
    const event = (user: typeof a.user, product: { id: string; primaryBarcode: string }, qtyDelta: number, action = 'QTY_ADD') => {
      n += 1;
      return app.prisma.auditEvent.create({
        data: {
          operationId: `op-${session.id}-${n}`,
          createdAt: new Date(Date.UTC(2026, 11, 1, 8, 0, n)),
          userId: user.id,
          username: user.username,
          displayName: user.displayName,
          countSessionId: session.id,
          productId: product.id,
          barcode: product.primaryBarcode,
          action,
          method: 'MANUAL',
          qtyDelta,
        },
      });
    };
    await event(a.user, milk, 5);
    await event(b.user, milk, 4);
    await event(a.user, milk, 3); // milk: a 8, b 4
    await event(a.user, eggs, 10);
    await event(b.user, eggs, -2, 'QTY_REMOVE'); // eggs: b is negative -> one row, both names
    await event(a.user, empty, 1);
    await event(a.user, empty, -1, 'QTY_REMOVE');
    return { a, b, session, milk, eggs };
  }

  it('an admin downloads the filled template, and the export is audited as EXCEL_EXPORT', async () => {
    const { a, session } = await scenario();
    const res = await asBinary(a.agent.get('/api/excel/export/template').query({ countSessionId: session.id }));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
    const disposition = decodeURIComponent(String(res.headers['content-disposition']));
    expect(disposition).toContain('ספירת מלאי 2026 - ספירת סוף שנה - ');
    expect(disposition).toMatch(/\d{4}-\d{2}-\d{2}\.xlsx/);
    expect(JSON.parse(String(res.headers['x-export-rows']))).toEqual({ rows: 3, pages: 1 });

    const sheet = (await readWorkbook(res.body as Buffer)).worksheets[0]!;
    expect(text(sheet, 'A2')).toBe(`${PAGE_PREFIX}1 מתוך 1`);
    // milk first counted earliest: a 8, b 4; then eggs as ONE row (fallback) with both names; "ריק" has quantity 0: excluded
    expect([text(sheet, 'B4'), text(sheet, 'C4'), text(sheet, 'D4'), text(sheet, 'E4'), text(sheet, 'H4')]).toEqual(['חלב', '1/6', 8, 6.9, 'סופר 1']);
    expect([text(sheet, 'B5'), text(sheet, 'D5'), text(sheet, 'H5')]).toEqual(['חלב', 4, 'סופר 2']);
    expect([text(sheet, 'B6'), text(sheet, 'C6'), text(sheet, 'D6'), text(sheet, 'E6'), text(sheet, 'H6')]).toEqual(['ביצים', null, 8, 19.9, 'סופר 1, סופר 2']);
    expect(text(sheet, 'B7')).toBeNull();
    expect(formula(sheet, 'G6')).toBe('F6*D6');

    const events = await app.prisma.auditEvent.findMany({ where: { action: 'EXCEL_EXPORT', countSessionId: session.id } });
    expect(events).toHaveLength(1);
    expect(events[0]?.userId).toBe(a.user.id);
    expect(JSON.parse(events[0]?.newValue ?? '{}')).toMatchObject({ kind: 'COUNT_NOTEBOOK_TEMPLATE', rows: 3, pages: 1 });
  });

  it('a product that still carries an older unit label (יחידה / מארז / קרטון / free text) exports it exactly as stored', async () => {
    const { a, session, milk, eggs } = await scenario();
    await app.prisma.product.update({ where: { id: milk.id }, data: { unitLabel: 'קרטון' } });
    await app.prisma.product.update({ where: { id: eggs.id }, data: { unitLabel: 'ק"ג' } });
    const res = await asBinary(a.agent.get('/api/excel/export/template').query({ countSessionId: session.id }));
    expect(res.status).toBe(200);
    const sheet = (await readWorkbook(res.body as Buffer)).worksheets[0]!;
    // milk: two rows (a 8, b 4); eggs: one row. The unit is NOT converted to 1/N and not translated.
    expect([text(sheet, 'B4'), text(sheet, 'C4'), text(sheet, 'D4')]).toEqual(['חלב', 'קרטון', 8]);
    expect([text(sheet, 'B5'), text(sheet, 'C5'), text(sheet, 'D5')]).toEqual(['חלב', 'קרטון', 4]);
    expect([text(sheet, 'B6'), text(sheet, 'C6'), text(sheet, 'D6')]).toEqual(['ביצים', 'ק"ג', 8]);
  });

  it('works for a session that is not the active one, and for an empty session (the blank template)', async () => {
    const { a, session } = await scenario();
    const newer = await createCountSession(app, a.user.id, { name: 'חדשה' }); // makes `session` COMPLETED
    expect(newer.id).not.toBe(session.id);
    const old = await asBinary(a.agent.get('/api/excel/export/template').query({ countSessionId: session.id }));
    expect(old.status).toBe(200);
    const blank = await asBinary(a.agent.get('/api/excel/export/template').query({ countSessionId: newer.id }));
    expect(blank.status).toBe(200);
    const sheet = (await readWorkbook(blank.body as Buffer)).worksheets[0]!;
    expect(text(sheet, 'A2')).toBe(`${PAGE_PREFIX}1 מתוך 1`);
    expect(text(sheet, 'B4')).toBeNull();
  });

  it('is admin-only (a counter gets 403 and nothing is audited)', async () => {
    const { session } = await scenario();
    const counter = await createUserAndLogin(app, { role: 'COUNTER' });
    const before = await app.prisma.auditEvent.count({ where: { action: 'EXCEL_EXPORT' } });
    const res = await counter.agent.get('/api/excel/export/template').query({ countSessionId: session.id });
    expect(res.status).toBe(403);
    expect(await app.prisma.auditEvent.count({ where: { action: 'EXCEL_EXPORT' } })).toBe(before);
  });

  it('a session in the trash cannot be exported (404)', async () => {
    const { a, session } = await scenario();
    await app.prisma.countSession.update({ where: { id: session.id }, data: { deletedAt: new Date(), deletedById: a.user.id } });
    const res = await a.agent.get('/api/excel/export/template').query({ countSessionId: session.id });
    expect(res.status).toBe(404);
  });
});
