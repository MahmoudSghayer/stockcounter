import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import JSZip from 'jszip';
import type { ExportTemplateQuery } from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import { REPO_ROOT } from '../../config/env.js';
import type { AppContext } from '../../context.js';
import { getSetting } from '../../db/app-settings.js';
import { withTransaction } from '../../db/transaction.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';

/**
 * The owner's printable count notebook ("פנקס ספירת מלאי"): the count written INTO THEIR OWN Excel template.
 *
 * Fidelity is the top requirement, so the template (apps/server/templates/stock-count-template.xlsx, copied byte for
 * byte from the owner's file) is never loaded into a spreadsheet library and written back. It is edited at the XML
 * level: for each further page the template's sheet XML is cloned (plus its entries in workbook.xml, the workbook
 * relationships, [Content_Types].xml and docProps/app.xml), and only the data cells are replaced. Styles, fonts,
 * borders, row heights, column widths, merges, RTL, margins and the theme are the template's own bytes.
 */

export const TEMPLATE_PATH = join(REPO_ROOT, 'apps', 'server', 'templates', 'stock-count-template.xlsx');

/** Product rows on one printed page (rows 4 to 38 of the template). */
export const ROWS_PER_PAGE = 35;
const FIRST_ROW = 4;
const LAST_ROW = FIRST_ROW + ROWS_PER_PAGE - 1;
const SHEET_NAME_PREFIX = 'גיליון';
/** Row 2 of the template ends in this placeholder, which becomes "N מתוך T". */
const PAGE_PLACEHOLDER = '_     _';

/** Audit events whose `qtyDelta` is a count somebody made (what the paper notebook calls "counted"). */
export const COUNT_ACTIONS = ['QTY_ADD', 'QTY_REMOVE', 'QTY_SET', 'QTY_CORRECTION', 'IMPORT_PRODUCT_CREATE', 'IMPORT_PRODUCT_UPDATE'] as const;

// --- 1. which rows go on the notebook ---------------------------------------------------------------------------

export interface NotebookProduct {
  id: string;
  name: string;
  unitLabel: string | null;
  unitPriceAgorot: number;
}

export interface NotebookEvent {
  id: string;
  productId: string;
  userId: string;
  /** The worker's display name. An Excel import counts under the importing admin's name. */
  displayName: string;
  createdAt: Date;
  qtyDelta: number;
}

/** One printed line: ONE worker's own count of ONE product. */
export interface NotebookRow {
  name: string;
  unit: string;
  quantity: number;
  unitPriceAgorot: number;
  /** Exactly one worker's name. */
  scanner: string;
  /** Who counted it: a sheet never holds two workers. */
  workerId: string;
  firstCountedAt: Date;
}

/** A line placed on a sheet, with its running number across the whole file. */
export interface NotebookPageRow extends NotebookRow {
  number: number;
}

const byTimeThenId = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number =>
  a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

interface WorkerPlan {
  workerId: string;
  name: string;
  firstAt: Date;
  firstId: string;
  lines: Map<string, { quantity: number; firstAt: Date; firstId: string }>;
}

/**
 * The count-book lines of a session. Every worker's own scans are their own lines, never merged with anybody else's:
 * - a worker's quantity for a product is the sum of THEIR OWN count `qtyDelta` for it (a negative net, a worker
 *   correcting somebody else's count downward, is shown as that worker's own line with the negative quantity);
 * - a line whose net is 0 is skipped;
 * - the lines come worker by worker (in the order of each worker's first count in the session), and inside a worker
 *   in the order that worker first counted each product. Excel-import quantities belong to the importing admin.
 * `products` only supplies the name, unit and price; an event of a product that is not in the list is ignored.
 */
export function planNotebookRows(products: readonly NotebookProduct[], events: readonly NotebookEvent[]): NotebookRow[] {
  const productById = new Map(products.map((product) => [product.id, product] as const));
  const workers = new Map<string, WorkerPlan>();

  for (const event of [...events].sort(byTimeThenId)) {
    if (event.qtyDelta === 0 || !productById.has(event.productId)) continue;
    let worker = workers.get(event.userId);
    if (!worker) {
      worker = { workerId: event.userId, name: event.displayName, firstAt: event.createdAt, firstId: event.id, lines: new Map() };
      workers.set(event.userId, worker);
    }
    const line = worker.lines.get(event.productId);
    if (line) line.quantity += event.qtyDelta;
    else worker.lines.set(event.productId, { quantity: event.qtyDelta, firstAt: event.createdAt, firstId: event.id });
  }

  const rows: NotebookRow[] = [];
  const ordered = [...workers.values()].sort((a, b) => a.firstAt.getTime() - b.firstAt.getTime() || a.firstId.localeCompare(b.firstId));
  for (const worker of ordered) {
    const lines = [...worker.lines.entries()]
      .filter(([, line]) => line.quantity !== 0)
      .sort(([, a], [, b]) => a.firstAt.getTime() - b.firstAt.getTime() || a.firstId.localeCompare(b.firstId));
    for (const [productId, line] of lines) {
      const product = productById.get(productId)!;
      rows.push({
        name: product.name,
        unit: product.unitLabel ?? '',
        quantity: line.quantity,
        unitPriceAgorot: product.unitPriceAgorot,
        scanner: worker.name,
        workerId: worker.workerId,
        firstCountedAt: line.firstAt,
      });
    }
  }
  return rows;
}

/**
 * Split the lines (already ordered worker by worker) into sheets of 35: a worker's lines fill their own sheets, the
 * unused rows of their last sheet stay empty, and the next worker starts on a NEW sheet. Lines are numbered 1, 2, 3...
 * through the whole file, so the empty rows are not numbered. No lines at all is one blank sheet.
 */
export function layoutNotebook(rows: readonly NotebookRow[]): NotebookPageRow[][] {
  const pages: NotebookPageRow[][] = [];
  let current: NotebookPageRow[] = [];
  let number = 0;
  for (const row of rows) {
    const previous = current[current.length - 1];
    if (current.length > 0 && (current.length === ROWS_PER_PAGE || previous?.workerId !== row.workerId)) {
      pages.push(current);
      current = [];
    }
    number += 1;
    current.push({ ...row, number });
  }
  if (current.length > 0) pages.push(current);
  return pages.length > 0 ? pages : [[]];
}

// --- 2. writing the rows into the template ---------------------------------------------------------------------------

/** XML 1.0 forbids most control characters, and a spreadsheet cell cannot hold them. */
/* eslint-disable no-control-regex -- removing control characters is the point of these two patterns */
function xmlText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/* eslint-enable no-control-regex */

function xmlUnescape(text: string): string {
  return text.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

type CellContent = { kind: 'empty' } | { kind: 'text'; value: string } | { kind: 'number'; value: number } | { kind: 'formula'; formula: string; cached: number };

/** Replace one cell of the template's sheet XML, keeping its reference and style (`s`); throws if the cell is not there. */
function setCell(xml: string, ref: string, content: CellContent): string {
  const pattern = new RegExp(`<c r="${ref}" s="(\\d+)"[^>]*?(?:/>|>[\\s\\S]*?</c>)`);
  if (!pattern.test(xml)) throw new Error(`The template has no cell ${ref}`);
  return xml.replace(pattern, (_match, style: string) => {
    switch (content.kind) {
      case 'empty':
        return `<c r="${ref}" s="${style}"/>`;
      case 'text':
        return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlText(content.value)}</t></is></c>`;
      case 'number':
        return `<c r="${ref}" s="${style}"><v>${content.value}</v></c>`;
      case 'formula':
        return `<c r="${ref}" s="${style}"><f>${content.formula}</f><v>${content.cached}</v></c>`;
    }
  });
}

/** The cells of one filled row. F (מחיר ללא מע"מ) and I (הערות) are not written: they stay as in the template. */
function rowCells(row: NotebookPageRow, r: number): Array<[string, CellContent]> {
  return [
    [`A${r}`, { kind: 'number', value: row.number }],
    [`B${r}`, { kind: 'text', value: row.name }],
    [`C${r}`, { kind: 'text', value: row.unit }],
    [`D${r}`, { kind: 'number', value: row.quantity }],
    [`E${r}`, { kind: 'number', value: row.unitPriceAgorot / 100 }],
    [`G${r}`, { kind: 'formula', formula: `F${r}*D${r}`, cached: 0 }],
    [`H${r}`, { kind: 'text', value: row.scanner }],
  ];
}

/** The sheet XML of page `page` of `pages`: the template's, with only the data cells replaced. */
function fillPage(templateSheet: string, pagePrefix: string, rows: readonly NotebookPageRow[], page: number, pages: number): string {
  // Row 2: " אקסטרא מארקט מג'ד אלכרום     מס' דף _     _" becomes "... מס' דף N מתוך T".
  let xml = setCell(templateSheet, 'A2', { kind: 'text', value: `${pagePrefix}${page} מתוך ${pages}` });

  for (let k = 0; k < ROWS_PER_PAGE; k += 1) {
    const r = FIRST_ROW + k;
    const row = rows[k];
    if (!row) {
      // An unused row of a worker's last sheet stays EMPTY. The template pre-prints 1..35 in column A, but the numbers
      // continue through the whole file (one worker per sheet), so a printed 1..35 here would repeat numbers: it is cleared.
      xml = setCell(xml, `A${r}`, { kind: 'empty' });
      continue;
    }
    for (const [ref, content] of rowCells(row, r)) xml = setCell(xml, ref, content);
  }
  xml = setCell(xml, 'G39', { kind: 'formula', formula: `SUM(G${FIRST_ROW}:G${LAST_ROW})`, cached: 0 });

  if (page > 1) {
    // Only the first sheet is the selected tab (several would open grouped), and a part's revision uid is unique.
    xml = xml.replace(' tabSelected="1"', '');
    const uid = /xr:uid="\{([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-)[0-9A-F]{12}\}"/;
    xml = xml.replace(uid, (_m, head: string) => `xr:uid="{${head}A5A5A5${page.toString(16).toUpperCase().padStart(6, '0')}}"`);
  }
  return xml;
}

export interface NotebookWorkbook {
  buffer: Buffer;
  pages: number;
  rows: number;
}

/** The owner's template: the file in the repository, or the bytes given (tests). */
export async function loadTemplate(source: string | Buffer = TEMPLATE_PATH): Promise<Buffer> {
  return typeof source === 'string' ? readFile(source) : source;
}

async function readPart(zip: JSZip, name: string): Promise<string> {
  const part = zip.file(name);
  if (!part) throw new Error(`The template has no ${name}`);
  return part.async('string');
}

/**
 * The notebook workbook: one sheet per `layoutNotebook` page ("גיליון1", "גיליון2", ...), each an exact copy of the template
 * with "N מתוך T" counting the sheets of the whole file. With no rows it is one blank sheet "1 מתוך 1".
 */
export async function buildNotebookWorkbook(rows: readonly NotebookRow[], template: Buffer): Promise<NotebookWorkbook> {
  const zip = await JSZip.loadAsync(template);
  const layout = layoutNotebook(rows);
  const pages = layout.length;

  const templateSheet = await readPart(zip, 'xl/worksheets/sheet1.xml');
  const strings = await readPart(zip, 'xl/sharedStrings.xml');
  const prefixMatch = new RegExp(`<t xml:space="preserve">([^<]*?)${PAGE_PLACEHOLDER}</t>`).exec(strings);
  if (!prefixMatch?.[1]) throw new Error('The template page-number text was not found in the shared strings');
  const pagePrefix = xmlUnescape(prefixMatch[1]);

  zip.file('xl/worksheets/sheet1.xml', fillPage(templateSheet, pagePrefix, layout[0] ?? [], 1, pages));

  if (pages > 1) {
    let workbook = await readPart(zip, 'xl/workbook.xml');
    let relationships = await readPart(zip, 'xl/_rels/workbook.xml.rels');
    let contentTypes = await readPart(zip, '[Content_Types].xml');
    let app = await readPart(zip, 'docProps/app.xml');

    const usedIds = [...relationships.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
    let nextId = Math.max(0, ...usedIds) + 1;
    const sheetIds = [...workbook.matchAll(/sheetId="(\d+)"/g)].map((m) => Number(m[1]));
    const firstNewSheetId = Math.max(1, ...sheetIds) + 1;

    let sheetEntries = '';
    let relEntries = '';
    let typeEntries = '';
    for (let page = 2; page <= pages; page += 1) {
      const part = `xl/worksheets/sheet${page}.xml`;
      zip.file(part, fillPage(templateSheet, pagePrefix, layout[page - 1] ?? [], page, pages));
      const rid = `rId${nextId}`;
      nextId += 1;
      sheetEntries += `<sheet name="${SHEET_NAME_PREFIX}${page}" sheetId="${firstNewSheetId + page - 2}" r:id="${rid}"/>`;
      relEntries += `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${page}.xml"/>`;
      typeEntries += `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
    }
    workbook = workbook.replace('</sheets>', `${sheetEntries}</sheets>`);
    relationships = relationships.replace('</Relationships>', `${relEntries}</Relationships>`);
    contentTypes = contentTypes.replace('</Types>', `${typeEntries}</Types>`);

    const titles = Array.from({ length: pages }, (_unused, i) => `<vt:lpstr>${SHEET_NAME_PREFIX}${i + 1}</vt:lpstr>`).join('');
    app = app
      .replace('<vt:i4>1</vt:i4>', `<vt:i4>${pages}</vt:i4>`)
      .replace(/<vt:vector size="1" baseType="lpstr">[\s\S]*?<\/vt:vector>/, `<vt:vector size="${pages}" baseType="lpstr">${titles}</vt:vector>`);

    zip.file('xl/workbook.xml', workbook);
    zip.file('xl/_rels/workbook.xml.rels', relationships);
    zip.file('[Content_Types].xml', contentTypes);
    zip.file('docProps/app.xml', app);
  }

  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return { buffer, pages, rows: rows.length };
}

// --- 3. the service ----------------------------------------------------------------------------------------------------

export interface NotebookExportResult extends NotebookWorkbook {
  fileName: string;
  countSessionId: string;
  sessionName: string;
}

/** A name that is safe in a file name on every platform (and in a header). */
export function safeFileNamePart(text: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what must go
  const illegal = /[\\/:*?"<>|\u0000-\u001f]+/g;
  const cleaned = text
    .replace(illegal, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.-]+|[\s.-]+$/g, '')
    .slice(0, 80)
    .trim();
  return cleaned || 'session';
}

/** `YYYY-MM-DD` of `now` on the wall clock of `timeZone`. */
function dateStamp(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Build the notebook of one session (the default is the ACTIVE one). A session in the trash is 404. */
export async function buildSessionNotebook(ctx: AppContext, query: ExportTemplateQuery): Promise<NotebookExportResult> {
  const session = await ctx.prisma.countSession.findFirst({
    where: { deletedAt: null, ...(query.countSessionId === undefined ? { status: 'ACTIVE' } : { id: query.countSessionId }) },
    select: { id: true, name: true },
  });
  if (!session) throw Errors.notFound('Inventory session');

  // One batch = one read snapshot: the products and the events they are measured against agree.
  const [products, events] = await ctx.prisma.$transaction([
    ctx.prisma.product.findMany({
      where: { countSessionId: session.id },
      select: { id: true, name: true, unitLabel: true, unitPriceAgorot: true },
    }),
    ctx.prisma.auditEvent.findMany({
      where: { countSessionId: session.id, action: { in: [...COUNT_ACTIONS] }, qtyDelta: { not: null }, productId: { not: null } },
      select: { id: true, productId: true, userId: true, displayName: true, createdAt: true, qtyDelta: true, user: { select: { displayName: true } } },
    }),
  ]);

  const rows = planNotebookRows(
    products,
    events.map((event) => ({
      id: event.id,
      productId: event.productId ?? '',
      userId: event.userId,
      displayName: event.user.displayName || event.displayName,
      createdAt: event.createdAt,
      qtyDelta: event.qtyDelta ?? 0,
    })),
  );
  const workbook = await buildNotebookWorkbook(rows, await loadTemplate());
  const timeZone = await getSetting(ctx.prisma, 'app.timezone');
  return {
    ...workbook,
    countSessionId: session.id,
    sessionName: session.name,
    fileName: `ספירת מלאי 2026 - ${safeFileNamePart(session.name)} - ${dateStamp(ctx.now(), timeZone)}.xlsx`,
  };
}

/** Record the export in the audit trail (EXCEL_EXPORT), BEFORE the file is sent. */
export async function recordNotebookExport(ctx: AppContext, actor: Actor, result: NotebookExportResult): Promise<void> {
  await withTransaction(ctx.prisma, async (tx, after) => {
    await auditService.record(
      tx,
      {
        operationId: newOperationId(),
        actor,
        action: 'EXCEL_EXPORT',
        countSessionId: result.countSessionId,
        method: 'MANUAL',
        newValue: { kind: 'COUNT_NOTEBOOK_TEMPLATE', fileName: result.fileName, rows: result.rows, pages: result.pages },
      },
      { after, realtime: ctx.realtime },
    );
  });
}
