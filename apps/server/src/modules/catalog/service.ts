import { barcodeVariants, catalogKey, generateInternalCode, isInternalCode, normalizeGtin, DEFAULT_TIMEZONE } from '@stockcounter/shared';
import type {
  CatalogCreateInput,
  CatalogCreateResponse,
  CatalogDuplicateDetails,
  CatalogItemDto,
  CatalogListQuery,
  CatalogListResponse,
  CatalogLookupResponse,
  CatalogSource,
  CatalogSummaryResponse,
  CatalogUpdateInput,
  ProductDto,
} from '@stockcounter/shared';
import type { z } from 'zod';
import type { catalogCreateSchema, catalogUpdateSchema } from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { getSetting } from '../../db/app-settings.js';
import { runIdempotent } from '../../db/idempotency.js';
import { withTransaction } from '../../db/transaction.js';
import type { Prisma, Tx } from '../../db/types.js';
import { AppError, Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';
import { requireActiveSession } from '../count-sessions/service.js';
import { toProductDto } from '../products/mappers.js';
import { productsService } from '../products/service.js';
import { bumpCatalogVersion } from './suggest.js';
import { localParts, resolveTimezone, startOfLocalDay } from '../analytics/time.js';
import { findHistorySuggestion } from '../scan/history.js';
import { lookupReference } from '../scan/service.js';

/**
 * The shop's own catalog (the `CatalogItem` table of the APP database, so every backup carries it). A catalog item never
 * touches a count: counts only read it (a new-product form opens prefilled from it). Every change is audited
 * (CATALOG_ADD / CATALOG_EDIT / CATALOG_DELETE / CATALOG_IMPORT, with no session) and mirrored to the reference data as
 * a LOCAL row (`ctx.reference.learn`) once it commits.
 */

type CatalogRow = Prisma.CatalogItemGetPayload<object>;
type CreateInput = z.output<typeof catalogCreateSchema>;

export function toCatalogItemDto(row: CatalogRow): CatalogItemDto {
  return {
    id: row.id,
    barcode: row.barcode,
    name: row.name,
    unitLabel: row.unitLabel,
    priceAgorot: row.priceAgorot,
    internal: row.internal,
    source: row.source as CatalogSource,
    createdAt: row.createdAt.toISOString(),
    createdByName: row.createdByName,
    updatedAt: row.updatedAt.toISOString(),
    updatedByName: row.updatedByName,
  };
}

/** Every form the same barcode may be stored in (the catalog key is the normalized GTIN). */
function variantsOf(raw: string): string[] {
  return barcodeVariants(raw, normalizeGtin);
}

export async function findCatalogItem(db: Pick<Tx, 'catalogItem'>, raw: string): Promise<CatalogRow | null> {
  return db.catalogItem.findFirst({ where: { barcode: { in: variantsOf(raw) } } });
}

function duplicate(barcode: string, existing: CatalogRow | null, product: ProductDto | null): AppError {
  const details: CatalogDuplicateDetails = { barcode, existing: existing ? toCatalogItemDto(existing) : null, product };
  return new AppError('DUPLICATE_BARCODE', `Barcode ${barcode} already exists`, details);
}

/** An internal code nobody uses yet (not as a catalog item, not as the barcode of any product in any count). */
async function freshInternalCode(tx: Tx): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const code = generateInternalCode();
    const clash = (await tx.catalogItem.findUnique({ where: { barcode: code }, select: { id: true } })) ?? (await tx.productBarcode.findFirst({ where: { barcode: code }, select: { id: true } }));
    if (!clash) return code;
  }
  throw Errors.internal('Could not make an internal code');
}

// --- reading -----------------------------------------------------------------------------------------------------------

/**
 * The scanner of Catalog mode asks about ONE barcode and never changes anything:
 *  KNOWN    the shop already has it: in the catalog, or in an earlier count (history), or as a LOCAL reference row.
 *  UNKNOWN  with the names the other sources suggest (price files, Open Food Facts, ...) for the quick-entry form.
 */
export async function lookup(ctx: AppContext, raw: string): Promise<CatalogLookupResponse> {
  const item = await findCatalogItem(ctx.prisma, raw);
  if (item) {
    return {
      status: 'KNOWN',
      where: 'CATALOG',
      barcode: item.barcode,
      name: item.name,
      unitLabel: item.unitLabel,
      priceAgorot: item.priceAgorot,
      item: toCatalogItemDto(item),
    };
  }
  const history = await findHistorySuggestion(ctx.prisma, variantsOf(raw), '');
  if (history) {
    return { status: 'KNOWN', where: 'HISTORY', barcode: raw, name: history.name, unitLabel: null, priceAgorot: history.unitPriceAgorot, item: null };
  }
  const gtin = normalizeGtin(raw);
  const reference = await lookupReference(ctx, gtin);
  const local = reference.hits.find((hit) => hit.source === 'LOCAL');
  if (local) {
    return {
      status: 'KNOWN',
      where: 'LOCAL',
      barcode: raw,
      name: local.name,
      unitLabel: local.unitLabel ?? null,
      priceAgorot: local.retailPriceAgorot ?? null,
      item: null,
    };
  }
  return { status: 'UNKNOWN', barcode: raw, gtin, suggestions: reference.hits, referenceStatus: reference.status };
}

export async function listItems(ctx: AppContext, query: CatalogListQuery): Promise<CatalogListResponse> {
  const and: Prisma.CatalogItemWhereInput[] = [];
  if (query.q) and.push({ OR: [{ name: { contains: query.q } }, { barcode: { startsWith: query.q } }] });
  if (query.incomplete) and.push({ OR: [{ unitLabel: null }, { priceAgorot: null }] });
  const where: Prisma.CatalogItemWhereInput = and.length > 0 ? { AND: and } : {};
  const [total, rows] = await Promise.all([
    ctx.prisma.catalogItem.count({ where }),
    ctx.prisma.catalogItem.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
  ]);
  return { items: rows.map(toCatalogItemDto), total, page: query.page, pageSize: query.pageSize };
}

/** The numbers on top of the Catalog page: how many items, how many were added today (the shop's day) and by whom. */
export async function summary(ctx: AppContext): Promise<CatalogSummaryResponse> {
  const timeZone = resolveTimezone(await getSetting(ctx.prisma, 'app.timezone').catch(() => DEFAULT_TIMEZONE));
  const startOfToday = startOfLocalDay(localParts(ctx.now(), timeZone).date, timeZone);
  const [total, groups] = await Promise.all([
    ctx.prisma.catalogItem.count(),
    ctx.prisma.catalogItem.groupBy({ by: ['createdById', 'createdByName'], where: { createdAt: { gte: startOfToday } }, _count: { _all: true } }),
  ]);
  const byUser = new Map<string, { userId: string; displayName: string; count: number }>();
  for (const group of groups) {
    const current = byUser.get(group.createdById);
    if (current) current.count += group._count._all;
    else byUser.set(group.createdById, { userId: group.createdById, displayName: group.createdByName, count: group._count._all });
  }
  const todayByUser = [...byUser.values()].sort((a, b) => b.count - a.count || a.displayName.localeCompare(b.displayName));
  return { total, addedToday: todayByUser.reduce((sum, row) => sum + row.count, 0), todayByUser };
}

// --- writing -----------------------------------------------------------------------------------------------------------

/**
 * Add a product to the catalog; with `addToCount` also to the ACTIVE count (quantity 0), so the quantity panel can open.
 *  - No barcode: an internal `SC-…` code is made (eggs, deli, bulk: found and counted by name).
 *  - The same barcode twice is 409 DUPLICATE_BARCODE with the existing item (and, for a count, the existing product).
 *    Into a COUNT the catalog's own entry is left as it is: the count may use today's price.
 * Required fields are enforced by the schema (name, unit "1/N", price >= 0). Idempotent per `clientOpId`.
 */
export async function createItem(ctx: AppContext, actor: Actor, input: CreateInput): Promise<{ status: number; body: CatalogCreateResponse }> {
  const outcome = await runIdempotent<{ itemId: string }>(
    ctx.prisma,
    { clientOpId: input.clientOpId, userId: actor.userId, scope: 'catalog.create', body: input },
    async (tx, after) => {
      const given = input.barcode === undefined ? null : catalogKey(input.barcode);
      const key = given ?? (await freshInternalCode(tx));
      const existing = await findCatalogItem(tx, key);

      if (input.addToCount) {
        const session = await requireActiveSession(tx);
        const taken = await tx.productBarcode.findFirst({
          where: { countSessionId: session.id, barcode: { in: variantsOf(key) } },
          include: { product: { include: { barcodes: true } } },
        });
        if (taken) throw duplicate(key, existing, toProductDto(taken.product));
      } else if (existing) {
        throw duplicate(key, existing, null);
      }
      if (existing) return { status: 200, body: { itemId: existing.id } };

      const now = ctx.now();
      const row = await tx.catalogItem.create({
        data: {
          barcode: key,
          name: input.name,
          unitLabel: input.unitLabel,
          priceAgorot: input.priceAgorot,
          internal: isInternalCode(key),
          source: input.source,
          createdAt: now,
          createdById: actor.userId,
          createdByName: actor.displayName,
          updatedAt: now,
          updatedByName: actor.displayName,
        },
      });
      await auditService.record(tx, {
        operationId: newOperationId(),
        actor,
        action: 'CATALOG_ADD',
        barcode: row.barcode,
        productName: row.name,
        method: input.method,
        newValue: { name: row.name, unitLabel: row.unitLabel, priceAgorot: row.priceAgorot, internal: row.internal, source: row.source, addedToCount: input.addToCount },
      });
      after.defer(() => {
        bumpCatalogVersion(ctx);
        ctx.reference.learn?.([row.barcode]);
      });
      return { status: 201, body: { itemId: row.id } };
    },
  );

  const row = await ctx.prisma.catalogItem.findUniqueOrThrow({ where: { id: outcome.body.itemId } });
  const body: CatalogCreateResponse = { item: toCatalogItemDto(row) };
  if (input.addToCount) {
    // The product goes in through the normal product path (audit PRODUCT_CREATE, live updates, its own idempotency key).
    const created = await productsService.createProduct(ctx, actor, {
      clientOpId: `${input.clientOpId}:count`,
      barcode: row.barcode,
      name: input.name,
      unitPriceAgorot: input.priceAgorot,
      unitLabel: input.unitLabel,
      source: input.source,
      method: input.method,
    });
    body.product = created.body.product;
  }
  if (outcome.replayed) body.replayed = true;
  // 201 when this request created something (the catalog item and/or the count's product).
  return { status: outcome.replayed ? 200 : input.addToCount ? 201 : outcome.status, body };
}

/** Change name, unit and/or price of one item (audited with before and after; nothing changed = nothing written). */
export async function updateItem(ctx: AppContext, actor: Actor, id: string, input: z.output<typeof catalogUpdateSchema>): Promise<CatalogItemDto> {
  return withTransaction(ctx.prisma, async (tx, after) => {
    const row = await tx.catalogItem.findUnique({ where: { id } });
    if (!row) throw Errors.notFound('Catalog item');
    const prev: Record<string, unknown> = {};
    const next: Record<string, unknown> = {};
    if (input.name !== undefined && input.name !== row.name) {
      prev.name = row.name;
      next.name = input.name;
    }
    if (input.unitLabel !== undefined && input.unitLabel !== row.unitLabel) {
      prev.unitLabel = row.unitLabel;
      next.unitLabel = input.unitLabel;
    }
    if (input.priceAgorot !== undefined && input.priceAgorot !== row.priceAgorot) {
      prev.priceAgorot = row.priceAgorot;
      next.priceAgorot = input.priceAgorot;
    }
    if (Object.keys(next).length === 0) return toCatalogItemDto(row);
    const updated = await tx.catalogItem.update({
      where: { id },
      data: {
        ...(next.name === undefined ? {} : { name: input.name }),
        ...(next.unitLabel === undefined ? {} : { unitLabel: input.unitLabel }),
        ...(next.priceAgorot === undefined ? {} : { priceAgorot: input.priceAgorot }),
        updatedAt: ctx.now(),
        updatedByName: actor.displayName,
      },
    });
    await auditService.record(tx, {
      operationId: newOperationId(),
      actor,
      action: 'CATALOG_EDIT',
      barcode: updated.barcode,
      productName: updated.name,
      method: 'MANUAL',
      prevValue: prev,
      newValue: { name: updated.name, ...next },
    });
    after.defer(() => {
      bumpCatalogVersion(ctx);
      ctx.reference.learn?.([updated.barcode]);
    });
    return toCatalogItemDto(updated);
  });
}

/** Admin only (the router checks): remove an item from the catalog. Counts keep their own products. */
export async function deleteItem(ctx: AppContext, actor: Actor, id: string): Promise<void> {
  await withTransaction(ctx.prisma, async (tx, after) => {
    const row = await tx.catalogItem.findUnique({ where: { id } });
    if (!row) throw Errors.notFound('Catalog item');
    await tx.catalogItem.delete({ where: { id } });
    await auditService.record(tx, {
      operationId: newOperationId(),
      actor,
      action: 'CATALOG_DELETE',
      barcode: row.barcode,
      method: 'MANUAL',
      prevValue: { name: row.name, unitLabel: row.unitLabel, priceAgorot: row.priceAgorot, internal: row.internal },
    });
    after.defer(() => {
      bumpCatalogVersion(ctx);
      ctx.reference.learn?.([row.barcode]);
    });
  });
}

export const catalogService = { lookup, listItems, summary, createItem, updateItem, deleteItem, toCatalogItemDto, findCatalogItem };

export type { CatalogCreateInput, CatalogUpdateInput };
