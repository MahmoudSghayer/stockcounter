 
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ROWS_PER_PAGE,
  TEMPLATE_PATH,
  buildNotebookWorkbook,
  layoutNotebook,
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

/** `count` lines of ONE worker (so they fill sheets of 35); `worker` picks who, `from` the first product number. */
function makeRows(count: number, worker: { id: string; name: string } = { id: 'w1', name: 'סופר 1' }, from = 1): NotebookRow[] {
  return Array.from({ length: count }, (_unused, i) => ({
    name: `מוצר ${from + i}`,
    unit: i % 2 === 0 ? '1/1' : '1/6',
    quantity: from + i,
    unitPriceAgorot: 100 * (from + i) + 5,
    scanner: worker.name,
    workerId: worker.id,
    firstCountedAt: new Date(Date.UTC(2026, 11, 1, 8, 0, from + i)),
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
  ])('%i lines of one worker -> %i sheet(s), numbered 1..N, empty rows unnumbered, "N מתוך T", row formulas and G39', async (count, pages) => {
    const { built, workbook } = await load(makeRows(count));
    expect(built.pages).toBe(pages);
    expect(workbook.worksheets.map((s) => s.name)).toEqual(Array.from({ length: pages }, (_u, i) => `גיליון${i + 1}`));

    for (let page = 1; page <= pages; page += 1) {
      const sheet = workbook.worksheets[page - 1]!;
      expect(text(sheet, 'A2')).toBe(`${PAGE_PREFIX}${page} מתוך ${pages}`);
      for (let k = 0; k < ROWS_PER_PAGE; k += 1) {
        const r = 4 + k;
        const index = (page - 1) * ROWS_PER_PAGE + k; // 0-based position in the whole notebook
        if (index < count) {
          expect(text(sheet, `A${r}`)).toBe(index + 1);
          expect(text(sheet, `B${r}`)).toBe(`מוצר ${index + 1}`);
          expect(text(sheet, `D${r}`)).toBe(index + 1);
          expect(text(sheet, `E${r}`)).toBe((100 * (index + 1) + 5) / 100);
          expect(formula(sheet, `G${r}`)).toBe(`F${r}*D${r}`);
          expect(text(sheet, `H${r}`)).toBe('סופר 1');
        } else {
          // unused rows of the worker's last sheet stay EMPTY, and are not numbered
          for (const col of 'ABCDEFGHI') expect(text(sheet, `${col}${r}`)).toBeNull();
        }
        // F (מחיר ללא מע"מ) and I (הערות) are ALWAYS empty
        expect(text(sheet, `F${r}`)).toBeNull();
        expect(text(sheet, `I${r}`)).toBeNull();
      }
      expect(formula(sheet, 'G39')).toBe('SUM(G4:G38)');
    }
  });

  it('writes the unit, the price in shekels (not agorot) and the worker name', async () => {
    const { workbook } = await load([{ name: 'חלב 3% 1 ליטר', unit: 'ק"ג', quantity: 12, unitPriceAgorot: 690, scanner: 'סופר 1', workerId: 'w1', firstCountedAt: new Date() }]);
    const sheet = workbook.worksheets[0]!;
    expect(text(sheet, 'B4')).toBe('חלב 3% 1 ליטר');
    expect(text(sheet, 'C4')).toBe('ק"ג');
    expect(text(sheet, 'D4')).toBe(12);
    expect(text(sheet, 'E4')).toBe(6.9);
    expect(text(sheet, 'H4')).toBe('סופר 1');
  });

  it('escapes XML in names and drops control characters', async () => {
    const { workbook } = await load([{ name: 'A & B <שמן> "x"\u0001', unit: '1/1', quantity: 1, unitPriceAgorot: 100, scanner: 'a<b', workerId: 'w1', firstCountedAt: new Date() }]);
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

describe('notebook lines: each worker\'s own scans, never merged', () => {
  const t = (n: number) => new Date(Date.UTC(2026, 11, 1, 8, 0, n));
  const product = (id: string, over: Partial<NotebookProduct> = {}): NotebookProduct => ({ id, name: `P-${id}`, unitLabel: '1/1', unitPriceAgorot: 500, ...over });
  let n = 0;
  const ev = (productId: string, userId: string, qtyDelta: number, at: number): NotebookEvent => {
    n += 1;
    return { id: `e${String(n).padStart(4, '0')}`, productId, userId, displayName: userId === 'u1' ? 'סופר 1' : userId === 'u2' ? 'סופר 2' : 'סופר 4', createdAt: t(at), qtyDelta };
  };

  it("the same product counted by two workers is two lines with each worker's OWN quantity (100 and 300, never 400)", () => {
    const rows = planNotebookRows([product('xl', { name: 'XL' })], [ev('xl', 'u1', 100, 1), ev('xl', 'u2', 300, 2)]);
    expect(rows.map((r) => [r.name, r.scanner, r.quantity])).toEqual([
      ['XL', 'סופר 1', 100],
      ['XL', 'סופר 2', 300],
    ]);
  });

  it("a worker's quantity is the sum of their own deltas; the lines are worker by worker, products in the order THAT worker first counted them", () => {
    const rows = planNotebookRows(
      [product('a'), product('b'), product('c')],
      [
        ev('a', 'u2', 4, 1), // u2 is the first worker
        ev('b', 'u1', 2, 2),
        ev('c', 'u2', 7, 3),
        ev('a', 'u1', 5, 4),
        ev('a', 'u2', 1, 5),
        ev('a', 'u2', -2, 6),
        ev('b', 'u2', 9, 7),
      ],
    );
    expect(rows.map((r) => [r.scanner, r.name, r.quantity])).toEqual([
      ['סופר 2', 'P-a', 3], // 4 + 1 - 2
      ['סופר 2', 'P-c', 7],
      ['סופר 2', 'P-b', 9],
      ['סופר 1', 'P-b', 2],
      ['סופר 1', 'P-a', 5],
    ]);
    expect(new Set(rows.map((r) => r.scanner)).size).toBe(2);
    expect(rows.every((r) => !r.scanner.includes(','))).toBe(true);
  });

  it('skips a worker-product line whose net is 0 (and a worker who ends with no lines gets no sheet)', () => {
    const rows = planNotebookRows([product('a'), product('b')], [ev('a', 'u1', 6, 1), ev('a', 'u2', 3, 2), ev('a', 'u2', -3, 3), ev('b', 'u2', 2, 4), ev('b', 'u2', -2, 5)]);
    expect(rows.map((r) => [r.scanner, r.quantity])).toEqual([['סופר 1', 6]]);
    expect(layoutNotebook(rows)).toHaveLength(1);
  });

  it("a negative net (a worker who corrected somebody else's count downward) is still that worker's own line, with the negative quantity", () => {
    const rows = planNotebookRows([product('a')], [ev('a', 'u1', 10, 1), ev('a', 'u2', -2, 2)]);
    expect(rows.map((r) => [r.scanner, r.quantity])).toEqual([
      ['סופר 1', 10],
      ['סופר 2', -2],
    ]);
  });

  it('never merges or joins names, whatever the final product quantity is', () => {
    const rows = planNotebookRows([product('a')], [ev('a', 'u1', 5, 1), ev('a', 'u2', 4, 2), ev('a', 'u3', 1, 3)]);
    expect(rows.map((r) => r.scanner)).toEqual(['סופר 1', 'סופר 2', 'סופר 4']);
  });

  it('shows a missing unit as empty, ignores zero-delta events and events of unknown products', () => {
    const rows = planNotebookRows([product('b', { unitLabel: null })], [ev('b', 'u1', 2, 1), ev('b', 'u1', 0, 2), ev('zzz', 'u1', 4, 3)]);
    expect(rows.map((r) => [r.name, r.unit, r.quantity])).toEqual([['P-b', '', 2]]);
  });

  it('a product with no counting events is not in the book (there is no worker to put it under)', () => {
    expect(planNotebookRows([product('a')], [])).toEqual([]);
  });
});

describe('notebook layout: one worker per sheet', () => {
  const A = { id: 'wa', name: 'סופר 1' };
  const B = { id: 'wb', name: 'סופר 2' };

  it('2 workers with 10 and 40 lines -> 3 sheets: A 10 lines; B 35 + 5; numbers continue 1..50; empty rows unnumbered', async () => {
    const rows = [...makeRows(10, A, 1), ...makeRows(40, B, 11)];
    const layout = layoutNotebook(rows);
    expect(layout.map((page) => page.length)).toEqual([10, 35, 5]);
    expect(layout.map((page) => [...new Set(page.map((r) => r.scanner))])).toEqual([[A.name], [B.name], [B.name]]);

    const { built, workbook } = await load(rows);
    expect(built.pages).toBe(3);
    expect(built.rows).toBe(50);
    expect(workbook.worksheets.map((s) => s.name)).toEqual(['גיליון1', 'גיליון2', 'גיליון3']);

    const used = [10, 35, 5];
    let expectedNumber = 0;
    workbook.worksheets.forEach((sheet, i) => {
      expect(text(sheet, 'A2')).toBe(`${PAGE_PREFIX}${i + 1} מתוך 3`);
      for (let k = 0; k < ROWS_PER_PAGE; k += 1) {
        const r = 4 + k;
        if (k < used[i]!) {
          expectedNumber += 1;
          expect(text(sheet, `A${r}`)).toBe(expectedNumber);
          expect(text(sheet, `H${r}`)).toBe(i === 0 ? A.name : B.name);
          expect(text(sheet, `B${r}`)).toBe(`מוצר ${expectedNumber}`);
          expect(formula(sheet, `G${r}`)).toBe(`F${r}*D${r}`);
        } else {
          for (const col of 'ABCDEFGHI') expect(text(sheet, `${col}${r}`)).toBeNull();
        }
        expect(text(sheet, `F${r}`)).toBeNull();
      }
      expect(formula(sheet, 'G39')).toBe('SUM(G4:G38)');
    });
    expect(expectedNumber).toBe(50);
  });

  it('a worker with exactly 35 lines fills one sheet and the next worker starts a new one (no empty sheet in between)', () => {
    const layout = layoutNotebook([...makeRows(35, A, 1), ...makeRows(1, B, 36)]);
    expect(layout.map((page) => page.length)).toEqual([35, 1]);
  });

  it('three workers with uneven counts never share a sheet; the same product shows on both workers\' sheets', async () => {
    const C = { id: 'wc', name: 'סופר 4' };
    const rows = [...makeRows(3, A, 1), ...makeRows(36, B, 4), ...makeRows(2, C, 40)];
    rows[0] = { ...rows[0]!, name: 'XL', quantity: 100 };
    rows[3] = { ...rows[3]!, name: 'XL', quantity: 300 };
    const { built, workbook } = await load(rows);
    expect(built.pages).toBe(4); // A:1, B:2 (35+1), C:1
    const sheets = workbook.worksheets;
    expect(sheets.map((s) => text(s, 'A2'))).toEqual([1, 2, 3, 4].map((p) => `${PAGE_PREFIX}${p} מתוך 4`));
    const scannersOf = (sheet: ExcelJS.Worksheet) => new Set(Array.from({ length: ROWS_PER_PAGE }, (_u, k) => text(sheet, `H${4 + k}`)).values());
    expect([...scannersOf(sheets[0]!)].filter((v) => v !== null)).toEqual([A.name]);
    expect([...scannersOf(sheets[1]!)].filter((v) => v !== null)).toEqual([B.name]);
    expect([...scannersOf(sheets[2]!)].filter((v) => v !== null)).toEqual([B.name]);
    expect([...scannersOf(sheets[3]!)].filter((v) => v !== null)).toEqual([C.name]);
    expect([text(sheets[0]!, 'B4'), text(sheets[0]!, 'D4'), text(sheets[0]!, 'H4')]).toEqual(['XL', 100, A.name]);
    expect([text(sheets[1]!, 'B4'), text(sheets[1]!, 'D4'), text(sheets[1]!, 'H4')]).toEqual(['XL', 300, B.name]);
    // numbering: A 1-3, B 4-39, C 40-41
    expect(text(sheets[1]!, 'A4')).toBe(4);
    expect(text(sheets[2]!, 'A4')).toBe(39);
    expect(text(sheets[3]!, 'A4')).toBe(40);
    expect(text(sheets[3]!, 'A5')).toBe(41);
    expect(text(sheets[3]!, 'A6')).toBeNull();
  });

  it('a negative correction line is written with its negative quantity', async () => {
    const rows = planNotebookRows(
      [{ id: 'a', name: 'מוצר', unitLabel: '1/1', unitPriceAgorot: 500 }],
      [
        { id: 'e1', productId: 'a', userId: 'u1', displayName: A.name, createdAt: new Date(Date.UTC(2026, 11, 1, 8, 0, 1)), qtyDelta: 10 },
        { id: 'e2', productId: 'a', userId: 'u2', displayName: B.name, createdAt: new Date(Date.UTC(2026, 11, 1, 8, 0, 2)), qtyDelta: -2 },
      ],
    );
    const { workbook } = await load(rows);
    expect(workbook.worksheets).toHaveLength(2);
    expect([text(workbook.worksheets[0]!, 'D4'), text(workbook.worksheets[0]!, 'H4')]).toEqual([10, A.name]);
    expect([text(workbook.worksheets[1]!, 'A4'), text(workbook.worksheets[1]!, 'D4'), text(workbook.worksheets[1]!, 'H4')]).toEqual([2, -2, B.name]);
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
    await event(b.user, eggs, -2, 'QTY_REMOVE'); // eggs: a 10, b -2 (a correction)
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
    expect(JSON.parse(String(res.headers['x-export-rows']))).toEqual({ rows: 4, pages: 2 });

    const sheets = (await readWorkbook(res.body as Buffer)).worksheets;
    expect(sheets).toHaveLength(2);
    expect(text(sheets[0]!, 'A2')).toBe(`${PAGE_PREFIX}1 מתוך 2`);
    expect(text(sheets[1]!, 'A2')).toBe(`${PAGE_PREFIX}2 מתוך 2`);
    // Sheet 1 is worker a only: milk 8, eggs 10 ("ריק" nets to 0: skipped). Sheet 2 is worker b only: milk 4, eggs -2 (a correction).
    expect([text(sheets[0]!, 'A4'), text(sheets[0]!, 'B4'), text(sheets[0]!, 'C4'), text(sheets[0]!, 'D4'), text(sheets[0]!, 'E4'), text(sheets[0]!, 'H4')]).toEqual([1, 'חלב', '1/6', 8, 6.9, 'סופר 1']);
    expect([text(sheets[0]!, 'A5'), text(sheets[0]!, 'B5'), text(sheets[0]!, 'C5'), text(sheets[0]!, 'D5'), text(sheets[0]!, 'E5'), text(sheets[0]!, 'H5')]).toEqual([2, 'ביצים', null, 10, 19.9, 'סופר 1']);
    expect([text(sheets[0]!, 'A6'), text(sheets[0]!, 'B6'), text(sheets[0]!, 'H6')]).toEqual([null, null, null]);
    expect([text(sheets[1]!, 'A4'), text(sheets[1]!, 'B4'), text(sheets[1]!, 'D4'), text(sheets[1]!, 'H4')]).toEqual([3, 'חלב', 4, 'סופר 2']);
    expect([text(sheets[1]!, 'A5'), text(sheets[1]!, 'B5'), text(sheets[1]!, 'D5'), text(sheets[1]!, 'H5')]).toEqual([4, 'ביצים', -2, 'סופר 2']);
    expect(text(sheets[1]!, 'B6')).toBeNull();
    expect(formula(sheets[0]!, 'G5')).toBe('F5*D5');

    const events = await app.prisma.auditEvent.findMany({ where: { action: 'EXCEL_EXPORT', countSessionId: session.id } });
    expect(events).toHaveLength(1);
    expect(events[0]?.userId).toBe(a.user.id);
    expect(JSON.parse(events[0]?.newValue ?? '{}')).toMatchObject({ kind: 'COUNT_NOTEBOOK_TEMPLATE', rows: 4, pages: 2 });
  });

  it('a product that still carries an older unit label (יחידה / מארז / קרטון / free text) exports it exactly as stored', async () => {
    const { a, session, milk, eggs } = await scenario();
    await app.prisma.product.update({ where: { id: milk.id }, data: { unitLabel: 'קרטון' } });
    await app.prisma.product.update({ where: { id: eggs.id }, data: { unitLabel: 'ק"ג' } });
    const res = await asBinary(a.agent.get('/api/excel/export/template').query({ countSessionId: session.id }));
    expect(res.status).toBe(200);
    const sheet = (await readWorkbook(res.body as Buffer)).worksheets[0]!;
    // worker a's sheet: milk 8, eggs 10. The unit is NOT converted to 1/N and not translated.
    expect([text(sheet, 'B4'), text(sheet, 'C4'), text(sheet, 'D4')]).toEqual(['חלב', 'קרטון', 8]);
    expect([text(sheet, 'B5'), text(sheet, 'C5'), text(sheet, 'D5')]).toEqual(['ביצים', 'ק"ג', 10]);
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
