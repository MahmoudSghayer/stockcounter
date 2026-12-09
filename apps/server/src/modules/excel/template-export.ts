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
  /** The product's final quantity. */
  quantity: number;
  createdAt: Date;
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

/** One printed row: a worker's count of a product (or, in the fallback, the whole product). */
export interface NotebookRow {
  name: string;
  unit: string;
  quantity: number;
  unitPriceAgorot: number;
  scanner: string;
  firstCountedAt: Date;
}

interface WorkerNet {
  name: string;
  net: number;
  firstAt: Date;
  firstId: string;
}

const byTimeThenId = (a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number =>
  a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

/**
 * The notebook rows of a session: ONE ROW PER WORKER PER PRODUCT (the worker's quantity = the sum of their
 * `qtyDelta`), in the order each row was first counted, like a paper notebook.
 * - zero nets are dropped, and products whose final quantity is 0 are left out;
 * - when a worker's net is negative, or the nets do not add up to the product's final quantity, the product falls
 *   back to ONE row with the final quantity and every contributing name joined ("סופר 1, סופר 2").
 */
export function planNotebookRows(products: readonly NotebookProduct[], events: readonly NotebookEvent[]): NotebookRow[] {
  const eventsByProduct = new Map<string, NotebookEvent[]>();
  for (const event of events) {
    if (event.qtyDelta === 0) continue;
    const list = eventsByProduct.get(event.productId);
    if (list) list.push(event);
    else eventsByProduct.set(event.productId, [event]);
  }

  const planned: Array<NotebookRow & { productId: string; index: number }> = [];
  for (const product of products) {
    if (product.quantity === 0) continue;
    const own = [...(eventsByProduct.get(product.id) ?? [])].sort(byTimeThenId);

    const workers = new Map<string, WorkerNet>();
    for (const event of own) {
      const worker = workers.get(event.userId);
      if (worker) worker.net += event.qtyDelta;
      else workers.set(event.userId, { name: event.displayName, net: event.qtyDelta, firstAt: event.createdAt, firstId: event.id });
    }
    const nets = [...workers.values()];
    const total = nets.reduce((sum, worker) => sum + worker.net, 0);
    const consistent = nets.length > 0 && nets.every((worker) => worker.net >= 0) && total === product.quantity;

    const common = { name: product.name, unit: product.unitLabel ?? '', unitPriceAgorot: product.unitPriceAgorot, productId: product.id };
    if (consistent) {
      nets
        .filter((worker) => worker.net > 0)
        .sort((a, b) => a.firstAt.getTime() - b.firstAt.getTime() || a.firstId.localeCompare(b.firstId))
        .forEach((worker, index) => {
          planned.push({ ...common, quantity: worker.net, scanner: worker.name, firstCountedAt: worker.firstAt, index });
        });
    } else {
      const names = [...new Set(nets.map((worker) => worker.name))];
      planned.push({ ...common, quantity: product.quantity, scanner: names.join(', '), firstCountedAt: own[0]?.createdAt ?? product.createdAt, index: 0 });
    }
  }

  planned.sort(
    (a, b) =>
      a.firstCountedAt.getTime() - b.firstCountedAt.getTime() ||
      a.name.localeCompare(b.name) ||
      a.productId.localeCompare(b.productId) ||
      a.index - b.index,
  );
  return planned.map(({ name, unit, quantity, unitPriceAgorot, scanner, firstCountedAt }) => ({ name, unit, quantity, unitPriceAgorot, scanner, firstCountedAt }));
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

type CellContent = { kind: 'text'; value: string } | { kind: 'number'; value: number } | { kind: 'formula'; formula: string; cached: number };

/** Replace one cell of the template's sheet XML, keeping its reference and style (`s`); throws if the cell is not there. */
function setCell(xml: string, ref: string, content: CellContent): string {
  const pattern = new RegExp(`<c r="${ref}" s="(\\d+)"[^>]*?(?:/>|>[\\s\\S]*?</c>)`);
  if (!pattern.test(xml)) throw new Error(`The template has no cell ${ref}`);
  return xml.replace(pattern, (_match, style: string) => {
    switch (content.kind) {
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
function rowCells(row: NotebookRow, r: number): Array<[string, CellContent]> {
  return [
    [`B${r}`, { kind: 'text', value: row.name }],
    [`C${r}`, { kind: 'text', value: row.unit }],
    [`D${r}`, { kind: 'number', value: row.quantity }],
    [`E${r}`, { kind: 'number', value: row.unitPriceAgorot / 100 }],
    [`G${r}`, { kind: 'formula', formula: `F${r}*D${r}`, cached: 0 }],
    [`H${r}`, { kind: 'text', value: row.scanner }],
  ];
}

/** The sheet XML of page `page` of `pages`: the template's, with only the data cells replaced. */
function fillPage(templateSheet: string, pagePrefix: string, rows: readonly NotebookRow[], page: number, pages: number): string {
  // Row 2: " אקסטרא מארקט מג'ד אלכרום     מס' דף _     _" becomes "... מס' דף N מתוך T".
  let xml = setCell(templateSheet, 'A2', { kind: 'text', value: `${pagePrefix}${page} מתוך ${pages}` });

  for (let k = 0; k < ROWS_PER_PAGE; k += 1) {
    const r = FIRST_ROW + k;
    // Numbers are continuous across the pages. Every row is numbered, like a pre-printed notebook (page 1 = the template's 1..35).
    xml = setCell(xml, `A${r}`, { kind: 'number', value: (page - 1) * ROWS_PER_PAGE + k + 1 });
    const row = rows[k];
    if (!row) continue;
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
 * The notebook workbook: `max(1, ceil(rows / 35))` sheets, each an exact copy of the template ("גיליון1", "גיליון2", ...).
 * With no rows it is the blank template with "1 מתוך 1".
 */
export async function buildNotebookWorkbook(rows: readonly NotebookRow[], template: Buffer): Promise<NotebookWorkbook> {
  const zip = await JSZip.loadAsync(template);
  const pages = Math.max(1, Math.ceil(rows.length / ROWS_PER_PAGE));

  const templateSheet = await readPart(zip, 'xl/worksheets/sheet1.xml');
  const strings = await readPart(zip, 'xl/sharedStrings.xml');
  const prefixMatch = new RegExp(`<t xml:space="preserve">([^<]*?)${PAGE_PLACEHOLDER}</t>`).exec(strings);
  if (!prefixMatch?.[1]) throw new Error('The template page-number text was not found in the shared strings');
  const pagePrefix = xmlUnescape(prefixMatch[1]);

  zip.file('xl/worksheets/sheet1.xml', fillPage(templateSheet, pagePrefix, rows.slice(0, ROWS_PER_PAGE), 1, pages));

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
      zip.file(part, fillPage(templateSheet, pagePrefix, rows.slice((page - 1) * ROWS_PER_PAGE, page * ROWS_PER_PAGE), page, pages));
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
      where: { countSessionId: session.id, quantity: { not: 0 } },
      select: { id: true, name: true, unitLabel: true, unitPriceAgorot: true, quantity: true, createdAt: true },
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
