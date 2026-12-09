import ExcelJS from 'exceljs';
import type { Test } from 'supertest';
import { XLSX_MIME } from '@stockcounter/shared';
import { withCheckDigit } from '../../src/modules/excel/template.js';
import type { TestApp } from './create-test-app.js';

type Agent = ReturnType<TestApp['agent']>;

/** A valid EAN-13 for a small number: `barcode(1)` = 729000000001 + its check digit. */
export function barcode(n: number): string {
  return withCheckDigit(`729${String(n).padStart(9, '0')}`);
}

/** Build an .xlsx in memory. `rows[0]` is the header row. */
export async function workbookBuffer(
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>,
  options: { sheetName?: string; extraSheetFirst?: boolean } = {},
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  if (options.extraSheetFirst) workbook.addWorksheet('Notes').addRow(['nothing to import here']);
  const sheet = workbook.addWorksheet(options.sheetName ?? 'Products');
  for (const row of rows) sheet.addRow([...row].map((v) => v ?? null));
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export const EN_HEADER = ['Barcode', 'Product Name', 'Unit Price', 'Quantity'] as const;
export const HE_HEADER = ['ברקוד', 'שם מוצר', 'מחיר יחידה', 'כמות'] as const;

/** Make a supertest request keep a binary body (an .xlsx download) as a Buffer in `res.body`. */
export function asBinary(request: Test): Test {
  return request.buffer(true).parse((res, callback) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => callback(null, Buffer.concat(chunks)));
  });
}

export async function readWorkbook(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  return workbook;
}

export function uploadPreview(agent: Agent, buffer: Buffer, fileName = 'products.xlsx') {
  return agent.post('/api/excel/import/preview').attach('file', buffer, { filename: fileName, contentType: XLSX_MIME });
}

let commitCounter = 0;
export function commitImportRequest(agent: Agent, batchId: string, body: Record<string, unknown> = {}) {
  commitCounter += 1;
  return agent.post(`/api/excel/import/${batchId}/commit`).send({ clientOpId: `import-commit-${Date.now()}-${commitCounter}`, ...body });
}

export async function downloadExport(agent: Agent, query: Record<string, string> = {}) {
  const res = await asBinary(agent.get('/api/excel/export').query(query));
  return { res, buffer: res.body as Buffer };
}
