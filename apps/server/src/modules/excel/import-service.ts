import { randomUUID } from 'node:crypto';
import { MAX_QUANTITY, IMPORT_PREVIEW_TTL_MS } from '@stockcounter/shared';
import type {
  CommitImportInput,
  CommitImportResponse,
  ImportBatchDto,
  ImportColumn,
  ImportCommitResult,
  ImportConflict,
  ImportCounts,
  ImportExistingAction,
  ImportExistingProduct,
  ImportPreviewResponse,
  ImportRowDto,
  ImportRowsQuery,
  ImportRowsResponse,
} from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { runIdempotent } from '../../db/idempotency.js';
import { toDbDateTime } from '../../db/time.js';
import { withTransaction } from '../../db/transaction.js';
import type { Db, Prisma } from '../../db/types.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';
import { getSessionDto, requireActiveSession } from '../count-sessions/service.js';
import { parseImportWorkbook } from './import-parse.js';
import { buildExistingIndex, computeImportCounts, validateImportRows } from './import-validate.js';
import type { ExistingBarcodeEntry } from './import-validate.js';

type BatchRow = Prisma.ImportBatchGetPayload<object>;

/** What `ImportBatch.summaryJson` holds. */
interface BatchMeta {
  counts: ImportCounts;
  columns: ImportColumn[];
  ignoredColumns: string[];
  sheetName: string;
  result?: ImportCommitResult;
}

export interface UploadedFile {
  buffer: Buffer;
  originalName: string;
}

function cleanFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex -- control characters have no place in a stored file name
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  return cleaned === '' ? 'import.xlsx' : cleaned;
}

function readMeta(batch: BatchRow): BatchMeta {
  const empty: BatchMeta = { counts: { total: 0, valid: 0, invalid: 0, duplicateInFile: 0, exists: 0, withPackLink: 0 }, columns: [], ignoredColumns: [], sheetName: '' };
  if (!batch.summaryJson) return empty;
  try {
    return { ...empty, ...(JSON.parse(batch.summaryJson) as Partial<BatchMeta>) };
  } catch {
    return empty;
  }
}

function toBatchDto(batch: BatchRow, sessionName: string): ImportBatchDto {
  const meta = readMeta(batch);
  return {
    id: batch.id,
    fileName: batch.fileName,
    countSessionId: batch.countSessionId,
    sessionName,
    status: batch.status as ImportBatchDto['status'],
    createdAt: batch.createdAt.toISOString(),
    expiresAt: new Date(batch.createdAt.getTime() + IMPORT_PREVIEW_TTL_MS).toISOString(),
    counts: meta.counts,
    columns: meta.columns,
    ignoredColumns: meta.ignoredColumns,
    sheetName: meta.sheetName,
    result: meta.result ?? null,
  };
}

/** Every barcode of a session (own barcodes and pack links) with the product behind it. */
async function loadExistingIndex(db: Db, countSessionId: string): Promise<Map<string, ExistingBarcodeEntry>> {
  const links = await db.productBarcode.findMany({
    where: { countSessionId },
    include: { product: { select: { id: true, primaryBarcode: true, name: true, unitPriceAgorot: true, quantity: true, version: true } } },
  });
  return buildExistingIndex(links);
}

// --- preview --------------------------------------------------------------------------------------------------

/**
 * Parse and validate an uploaded workbook against the ACTIVE session and store the result as an ImportBatch
 * (status PREVIEW, valid for IMPORT_PREVIEW_TTL_MS). Nothing in the inventory changes.
 */
export async function createPreview(ctx: AppContext, actor: Actor, file: UploadedFile): Promise<ImportPreviewResponse> {
  const parsed = await parseImportWorkbook(file.buffer); // heavy work happens before the write lock is taken
  const now = ctx.now();
  return withTransaction(ctx.prisma, async (tx) => {
    // Expired previews are removed whenever a new one is made (first statement = a write: takes the write lock).
    await tx.importBatch.deleteMany({ where: { status: 'PREVIEW', createdAt: { lt: new Date(now.getTime() - IMPORT_PREVIEW_TTL_MS) } } });
    const session = await requireActiveSession(tx);
    const index = await loadExistingIndex(tx, session.id);
    const rows = validateImportRows(parsed.rows, index);
    const meta: BatchMeta = {
      counts: computeImportCounts(rows),
      columns: Object.keys(parsed.columns.positions) as ImportColumn[],
      ignoredColumns: parsed.columns.ignored,
      sheetName: parsed.sheetName,
    };
    const batch = await tx.importBatch.create({
      data: {
        countSessionId: session.id,
        userId: actor.userId,
        fileName: cleanFileName(file.originalName),
        status: 'PREVIEW',
        rowsJson: JSON.stringify(rows),
        summaryJson: JSON.stringify(meta),
        createdAt: now,
      },
    });
    return { batch: toBatchDto(batch, session.name) };
  });
}

/** The caller's own batch, or 404. An uncommitted preview past its TTL counts as gone. */
async function loadOwnBatch(db: Db, ctx: AppContext, actor: Actor, id: string): Promise<BatchRow> {
  const batch = await db.importBatch.findUnique({ where: { id } });
  if (!batch || batch.userId !== actor.userId) throw Errors.notFound('Import preview');
  const expired = ctx.now().getTime() - batch.createdAt.getTime() > IMPORT_PREVIEW_TTL_MS;
  if (batch.status === 'PREVIEW' && expired) throw Errors.notFound('Import preview');
  return batch;
}

export async function getBatch(ctx: AppContext, actor: Actor, id: string): Promise<ImportPreviewResponse> {
  const batch = await loadOwnBatch(ctx.prisma, ctx, actor, id);
  const session = await ctx.prisma.countSession.findUnique({ where: { id: batch.countSessionId }, select: { name: true } });
  return { batch: toBatchDto(batch, session?.name ?? '') };
}

export async function listRows(ctx: AppContext, actor: Actor, id: string, query: ImportRowsQuery): Promise<ImportRowsResponse> {
  const batch = await loadOwnBatch(ctx.prisma, ctx, actor, id);
  let rows = JSON.parse(batch.rowsJson) as ImportRowDto[];
  if (query.status) rows = rows.filter((row) => row.status === query.status);
  if (query.q) {
    const needle = query.q.toLowerCase();
    rows = rows.filter((row) => row.name.toLowerCase().includes(needle) || row.rawBarcode.includes(needle) || (row.barcode ?? '').includes(needle));
  }
  const start = (query.page - 1) * query.pageSize;
  return { items: rows.slice(start, start + query.pageSize), total: rows.length, page: query.page, pageSize: query.pageSize };
}

export async function cancelBatch(ctx: AppContext, actor: Actor, id: string): Promise<ImportPreviewResponse> {
  return withTransaction(ctx.prisma, async (tx) => {
    const batch = await loadOwnBatch(tx, ctx, actor, id);
    if (batch.status !== 'PREVIEW') throw Errors.conflict('Only an uncommitted preview can be cancelled');
    const updated = await tx.importBatch.update({ where: { id }, data: { status: 'CANCELLED' } });
    const session = await tx.countSession.findUnique({ where: { id: batch.countSessionId }, select: { name: true } });
    return { batch: toBatchDto(updated, session?.name ?? '') };
  });
}

// --- commit ---------------------------------------------------------------------------------------------------

const CHUNK = 150;

function chunks<T>(items: readonly T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

interface PlannedCreate {
  row: ImportRowDto;
  id: string;
}

interface PlannedUpdate {
  row: ImportRowDto;
  action: Exclude<ImportExistingAction, 'SKIP'>;
  /** The product as it was in the preview (the version it was judged at). */
  before: ImportExistingProduct;
  /** The product as it is right now, inside the transaction. */
  current: ImportExistingProduct;
  linkToAdd: { barcode: string; unitsPerScan: number } | null;
}

function json(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

/**
 * Apply a reviewed import in ONE transaction.
 *
 * - New products (rows that were VALID): created with their quantity, source IMPORT, a ProductBarcode for the
 *   barcode and one for the pack barcode (unitsPerScan = Units per Pack). Event: IMPORT_PRODUCT_CREATE - never PRODUCT_CREATE.
 * - Rows that already existed (EXISTS) get the action the user chose per row (or the default; the default is SKIP).
 *   Event: IMPORT_PRODUCT_UPDATE with the before/after values.
 * - One EXCEL_IMPORT summary event; every event of the import shares one operationId.
 * - Nothing is overwritten silently: a product that CHANGED after the preview (version differs) is not replaced and
 *   not name/price-updated - it is reported in `conflicts`. Adding to a quantity is atomic and always applies.
 * - Quantity changes use single atomic statements; a failure anywhere rolls the whole import back.
 */
export async function commitImport(ctx: AppContext, actor: Actor, batchId: string, input: CommitImportInput) {
  const outcome = await runIdempotent<CommitImportResponse>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: 'excel.import.commit', target: batchId, body: input },
    async (tx, after) => {
      const batch = await loadOwnBatch(tx, ctx, actor, batchId);
      if (batch.status === 'COMMITTED') throw Errors.conflict('This import was already committed');
      if (batch.status !== 'PREVIEW') throw Errors.notFound('Import preview');
      const session = await requireActiveSession(tx, batch.countSessionId);
      const rows = JSON.parse(batch.rowsJson) as ImportRowDto[];
      const meta = readMeta(batch);
      const index = await loadExistingIndex(tx, session.id);
      const operationId = newOperationId();
      const now = ctx.now();
      const nowDb = toDbDateTime(now);

      const conflicts: ImportConflict[] = [];
      const creates: PlannedCreate[] = [];
      const updates: PlannedUpdate[] = [];
      let skippedExisting = 0;
      let skippedInvalid = 0;
      let skippedDuplicates = 0;

      // --- decide, with the CURRENT state of the session (the preview may be minutes old)
      for (const row of rows) {
        if (row.status === 'INVALID') {
          skippedInvalid += 1;
          continue;
        }
        if (row.status === 'DUPLICATE_IN_FILE') {
          skippedDuplicates += 1;
          continue;
        }
        const barcode = row.barcode;
        if (barcode === null || row.name === '' || row.unitPriceAgorot === null || row.quantity === null) {
          skippedInvalid += 1; // cannot happen for a VALID/EXISTS row; refuse to guess
          continue;
        }
        const current = index.get(barcode);
        if (row.status === 'VALID') {
          if (current) {
            conflicts.push({ rowNumber: row.rowNumber, barcode, action: 'CREATE', reason: 'EXISTS_NOW' });
          } else if (row.packBarcode !== null && index.has(row.packBarcode)) {
            conflicts.push({ rowNumber: row.rowNumber, barcode, action: 'CREATE', reason: 'PACK_BARCODE_TAKEN_NOW' });
          } else {
            creates.push({ row, id: randomUUID() });
          }
          continue;
        }
        // EXISTS
        const action = input.overrides[String(row.rowNumber)] ?? input.defaultExistingAction;
        if (action === 'SKIP') {
          skippedExisting += 1;
          continue;
        }
        const before = row.existing;
        if (!before || !current || current.unitsPerScan !== 1 || current.product.productId !== before.productId) {
          conflicts.push({ rowNumber: row.rowNumber, barcode, action, reason: 'CHANGED_SINCE_PREVIEW' });
          continue;
        }
        let linkToAdd: PlannedUpdate['linkToAdd'] = null;
        if (row.packBarcode !== null && row.unitsPerPack !== null) {
          const taken = index.get(row.packBarcode);
          if (!taken) linkToAdd = { barcode: row.packBarcode, unitsPerScan: row.unitsPerPack };
          else if (taken.product.productId !== before.productId || taken.unitsPerScan !== row.unitsPerPack) {
            conflicts.push({ rowNumber: row.rowNumber, barcode, action, reason: 'PACK_BARCODE_TAKEN_NOW' });
            continue;
          }
        }
        updates.push({ row, action, before, current: current.product, linkToAdd });
      }

      const auditRows: Prisma.AuditEventCreateManyInput[] = [];
      const base = {
        operationId,
        createdAt: now,
        userId: actor.userId,
        username: actor.username,
        displayName: actor.displayName,
        countSessionId: session.id,
        method: 'IMPORT',
        authSessionId: actor.authSessionId,
        deviceId: actor.deviceId,
        ip: actor.ip,
      } as const;

      // --- new products (createMany: one statement per chunk, not one per row)
      for (const part of chunks(creates)) {
        await tx.product.createMany({
          data: part.map(({ row, id }) => ({
            id,
            countSessionId: session.id,
            primaryBarcode: row.barcode!,
            name: row.name,
            unitPriceAgorot: row.unitPriceAgorot!,
            quantity: row.quantity!,
            kind: 'UNIT',
            packSize: null,
            version: 0,
            source: 'IMPORT',
            createdAt: now,
            createdById: actor.userId,
            updatedAt: now,
            updatedById: actor.userId,
          })),
        });
      }
      const newBarcodes: Prisma.ProductBarcodeCreateManyInput[] = [];
      let packLinksCreated = 0;
      for (const { row, id } of creates) {
        newBarcodes.push({ countSessionId: session.id, productId: id, barcode: row.barcode!, unitsPerScan: 1 });
        if (row.packBarcode !== null && row.unitsPerPack !== null) {
          newBarcodes.push({ countSessionId: session.id, productId: id, barcode: row.packBarcode, unitsPerScan: row.unitsPerPack });
          packLinksCreated += 1;
        }
        auditRows.push({
          ...base,
          action: 'IMPORT_PRODUCT_CREATE',
          productId: id,
          barcode: row.barcode,
          newValue: json({
            name: row.name,
            unitPriceAgorot: row.unitPriceAgorot,
            quantity: row.quantity,
            ...(row.packBarcode !== null ? { packLink: { barcode: row.packBarcode, unitsPerScan: row.unitsPerPack } } : {}),
          }),
          qtyBefore: 0,
          qtyDelta: row.quantity,
          qtyAfter: row.quantity,
          priceAfterAgorot: row.unitPriceAgorot,
          meta: json({ batchId, row: row.rowNumber }),
        });
      }
      for (const part of chunks(newBarcodes)) await tx.productBarcode.createMany({ data: part });

      // --- existing products: single atomic statements, guarded by the version the user saw
      let updatedNameAndPrice = 0;
      let replacedQuantity = 0;
      let addedQuantity = 0;
      const touched: string[] = creates.map((c) => c.id);
      for (const update of updates) {
        const { row, action, before, current, linkToAdd } = update;
        const barcode = row.barcode!;
        const name = row.name;
        const price = row.unitPriceAgorot!;
        const quantity = row.quantity!;
        if (action !== 'ADD_QUANTITY' && current.version !== before.version) {
          conflicts.push({ rowNumber: row.rowNumber, barcode, action, reason: 'CHANGED_SINCE_PREVIEW' });
          continue;
        }

        let priceChanged = false;
        let qtyAfter = current.quantity;
        let affected: number;
        if (action === 'UPDATE_NAME_PRICE') {
          const nameChanged = name !== current.name;
          priceChanged = price !== current.unitPriceAgorot;
          if (!nameChanged && !priceChanged && !linkToAdd) {
            skippedExisting += 1;
            continue;
          }
          affected = await tx.$executeRaw`
            UPDATE "Product" SET "name" = ${name}, "unitPriceAgorot" = ${price}, "version" = "version" + 1,
              "updatedAt" = ${nowDb}, "updatedById" = ${actor.userId}
            WHERE "id" = ${current.productId} AND "version" = ${before.version}`;
        } else if (action === 'REPLACE_QUANTITY') {
          if (quantity === current.quantity && !linkToAdd) {
            skippedExisting += 1;
            continue;
          }
          qtyAfter = quantity;
          affected = await tx.$executeRaw`
            UPDATE "Product" SET "quantity" = ${quantity}, "version" = "version" + 1,
              "updatedAt" = ${nowDb}, "updatedById" = ${actor.userId}
            WHERE "id" = ${current.productId} AND "version" = ${before.version}`;
        } else {
          if (quantity === 0 && !linkToAdd) {
            skippedExisting += 1;
            continue;
          }
          qtyAfter = current.quantity + quantity;
          affected = await tx.$executeRaw`
            UPDATE "Product" SET "quantity" = "quantity" + ${quantity}, "version" = "version" + 1,
              "updatedAt" = ${nowDb}, "updatedById" = ${actor.userId}
            WHERE "id" = ${current.productId} AND "quantity" + ${quantity} <= ${MAX_QUANTITY}`;
        }
        if (affected === 0) {
          conflicts.push({
            rowNumber: row.rowNumber,
            barcode,
            action,
            reason: action === 'ADD_QUANTITY' ? 'QUANTITY_LIMIT' : 'CHANGED_SINCE_PREVIEW',
          });
          continue;
        }

        if (linkToAdd) {
          await tx.productBarcode.create({
            data: { countSessionId: session.id, productId: current.productId, barcode: linkToAdd.barcode, unitsPerScan: linkToAdd.unitsPerScan },
          });
          packLinksCreated += 1;
        }
        if (action === 'UPDATE_NAME_PRICE') updatedNameAndPrice += 1;
        else if (action === 'REPLACE_QUANTITY') replacedQuantity += 1;
        else addedQuantity += 1;
        touched.push(current.productId);

        const quantityChanged = qtyAfter !== current.quantity;
        auditRows.push({
          ...base,
          action: 'IMPORT_PRODUCT_UPDATE',
          productId: current.productId,
          barcode,
          prevValue: json({ name: current.name, unitPriceAgorot: current.unitPriceAgorot, quantity: current.quantity }),
          newValue: json({
            name: action === 'UPDATE_NAME_PRICE' ? name : current.name,
            unitPriceAgorot: action === 'UPDATE_NAME_PRICE' ? price : current.unitPriceAgorot,
            quantity: qtyAfter,
            ...(linkToAdd ? { packLink: linkToAdd } : {}),
          }),
          qtyBefore: quantityChanged ? current.quantity : null,
          qtyDelta: quantityChanged ? qtyAfter - current.quantity : null,
          qtyAfter: quantityChanged ? qtyAfter : null,
          priceBeforeAgorot: priceChanged ? current.unitPriceAgorot : null,
          priceAfterAgorot: priceChanged ? price : null,
          meta: json({ batchId, row: row.rowNumber, action, ...(linkToAdd ? { packLink: linkToAdd } : {}) }),
        });
      }
      const updated = updatedNameAndPrice + replacedQuantity + addedQuantity;
      conflicts.sort((a, b) => a.rowNumber - b.rowNumber);

      const result: ImportCommitResult = {
        batchId,
        operationId,
        countSessionId: session.id,
        created: creates.length,
        updated,
        updatedNameAndPrice,
        replacedQuantity,
        addedQuantity,
        skippedExisting,
        skippedInvalid,
        skippedDuplicates,
        conflicts,
        packLinksCreated,
        totalRows: rows.length,
        committedAt: now.toISOString(),
      };

      // --- audit: the per-row events in bulk, then the summary (which also tells the other devices)
      for (const part of chunks(auditRows, 200)) await tx.auditEvent.createMany({ data: part });
      await auditService.record(
        tx,
        {
          operationId,
          actor,
          action: 'EXCEL_IMPORT',
          countSessionId: session.id,
          method: 'IMPORT',
          newValue: { ...result, conflicts: conflicts.length },
          meta: {
            batchId,
            fileName: batch.fileName,
            sheetName: meta.sheetName,
            defaultExistingAction: input.defaultExistingAction,
            overrides: Object.keys(input.overrides).length,
          },
        },
        { after, realtime: ctx.realtime },
      );

      await tx.importBatch.update({
        where: { id: batchId },
        data: { status: 'COMMITTED', committedAt: now, summaryJson: JSON.stringify({ ...meta, result } satisfies BatchMeta) },
      });

      // One `session:status` makes every connected client refetch the product lists and totals.
      if (touched.length > 0) {
        const dto = await getSessionDto(tx, session.id);
        after.defer(() => ctx.realtime.emitSessionStatus({ session: dto }));
      }
      return { status: 200, body: { result } };
    },
  );
  return { status: outcome.status, body: { ...outcome.body, result: { ...outcome.body.result, replayed: outcome.replayed } } };
}
