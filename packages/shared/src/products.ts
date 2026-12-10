import { z } from 'zod';
import {
  clientOpIdSchema,
  idSchema,
  paginationQuerySchema,
} from './common.js';
import type { Page } from './common.js';
import { agorotSchema } from './money.js';
import type { AuditEventDto, AuditAction } from './audit.js';
import type { WorkerCountsByProduct } from './double-count.js';

export const PRODUCT_KINDS = ['UNIT', 'PACK'] as const;
export type ProductKind = (typeof PRODUCT_KINDS)[number];

/** Server-assigned provenance. Clients may only send SCAN or MANUAL. */
export const PRODUCT_SOURCES = ['SCAN', 'MANUAL', 'IMPORT', 'COPY'] as const;
export type ProductSource = (typeof PRODUCT_SOURCES)[number];

/**
 * Ceiling for one operation's units AND for a product's stored quantity (±, with allowNegative).
 * Together with MAX_PRICE_AGOROT (1e8) one product is worth at most 1e14 agorot, so a session total
 * only approaches 2^53 (≈ 9e15) with ~90 products ALL at both maxima; the SQL int64 sum is safe far
 * beyond that, and `computeTotals` clamps its result to Number.MAX_SAFE_INTEGER.
 */
export const MAX_QUANTITY = 1_000_000;

/** Highest units-per-scan of a linked pack barcode (a pallet-sized pack is still < 1000). */
export const MAX_UNITS_PER_SCAN = 1000;

/** Printable ASCII, no spaces (EAN/UPC digits, Code 128 alphanumerics). */
export const barcodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\x21-\x7E]+$/, 'Barcode must be printable ASCII without spaces');

export const productNameSchema = z.string().trim().min(1).max(200);

/**
 * The unit of measure printed in the "יח מדידה" column of the owner's printable count notebook: a fraction "1/N" where N is
 * the number of pieces in one counted unit (1/1 = a single piece, 1/6 = one of a pack of six, ...). It is a LABEL only:
 * it never changes the quantity math (the quantity is what the worker counts).
 *
 * New writes must match `UNIT_LABEL_PATTERN`. Older products may still carry a previous value (יחידה / מארז / קרטון / free
 * text): those stay readable and exportable as stored (no migration), and get a 1/N when the product is edited.
 */
export const UNIT_LABEL_QUICK = ['1/1', '1/6', '1/24'] as const;
/** Highlighted by default (the worker still has to confirm it). */
export const DEFAULT_UNIT_LABEL = '1/1';
export const MAX_UNIT_DENOMINATOR = 999;
export const UNIT_LABEL_PATTERN = /^1\/[1-9][0-9]{0,2}$/;
export const unitLabelSchema = z.string().regex(UNIT_LABEL_PATTERN, 'unitLabel must be 1/N with N from 1 to 999');

/** True for a stored value in the current "1/N" format (false for null and for older labels). */
export function isUnitLabel(value: string | null | undefined): value is string {
  return typeof value === 'string' && UNIT_LABEL_PATTERN.test(value);
}

/** The label for the custom "1/__" button: digits only, an integer from 1 to 999. `null` = not valid (yet). */
export function unitLabelFromDigits(digits: string): string | null {
  if (!/^[0-9]+$/.test(digits)) return null;
  const n = Number(digits);
  return n >= 1 && n <= MAX_UNIT_DENOMINATOR && String(n) === digits ? `1/${n}` : null;
}

export interface ProductBarcodeDto {
  id: string;
  barcode: string;
  /** 1 = the product's own barcode, N>1 = a linked pack that adds N units per scan. */
  unitsPerScan: number;
  label: string | null;
}

export interface ProductDto {
  id: string;
  countSessionId: string;
  primaryBarcode: string;
  name: string;
  unitPriceAgorot: number;
  quantity: number;
  /** quantity × unitPriceAgorot, computed by the server. */
  valueAgorot: number;
  kind: ProductKind;
  /** Units in a standalone PACK product (informational), else null. */
  packSize: number | null;
  /** Unit of measure for the printable notebook: "1/N" (see `unitLabelSchema`), an older stored label, or null = not chosen yet. */
  unitLabel: string | null;
  /** Optimistic-concurrency counter, bumped by every mutation. */
  version: number;
  source: ProductSource;
  createdAt: string;
  createdById: string;
  updatedAt: string;
  updatedById: string;
  barcodes: ProductBarcodeDto[];
}

export const createProductSchema = z
  .object({
    clientOpId: clientOpIdSchema,
    /** Defaults to the ACTIVE session. */
    countSessionId: idSchema.optional(),
    barcode: barcodeSchema,
    name: productNameSchema,
    unitPriceAgorot: agorotSchema,
    /** Product types are gone: every new product is a plain UNIT. The old fields are rejected cleanly, not silently dropped. */
    kind: z.never({ error: 'kind is no longer accepted: every product is created as a plain product' }).optional(),
    packSize: z.never({ error: 'packSize is no longer accepted: every product is created as a plain product' }).optional(),
    /** The unit of measure the worker confirmed, "1/N" (the apps always send it; older clients may leave it out). */
    unitLabel: unitLabelSchema.optional(),
    source: z.enum(['SCAN', 'MANUAL']).default('MANUAL'),
    method: z.enum(['CAMERA', 'MANUAL']).default('MANUAL'),
    /**
     * The AI_RECOGNITION event whose photo suggestion led to this product (returned by `POST /api/ai/recognize`).
     * The server checks it belongs to the caller and records the suggested and the accepted name in the
     * PRODUCT_CREATE event's meta, so the real acceptance rate can be measured.
     */
    aiEventId: idSchema.optional(),
  });
export type CreateProductInput = z.infer<typeof createProductSchema>;

export const updateProductSchema = z
  .object({
    clientOpId: clientOpIdSchema,
    name: productNameSchema.optional(),
    unitPriceAgorot: agorotSchema.optional(),
    /** The unit of measure, "1/N" (audited as PRODUCT_EDIT with before and after). */
    unitLabel: unitLabelSchema.optional(),
    /** REQUIRED: the version the client edited. A stale one is rejected with 409 VERSION_CONFLICT. */
    expectedVersion: z.number().int().min(0),
    reason: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.name !== undefined || v.unitPriceAgorot !== undefined || v.unitLabel !== undefined, {
    message: 'Provide name, unitPriceAgorot and/or unitLabel',
  });
export type UpdateProductInput = z.infer<typeof updateProductSchema>;

export const productListQuerySchema = paginationQuerySchema.extend({
  /** Defaults to the ACTIVE session. */
  countSessionId: idSchema.optional(),
  /** Matches the name (substring) or any barcode (prefix) of the product. */
  q: z.string().trim().min(1).max(100).optional(),
  sort: z.enum(['name', 'barcode', 'quantity', 'value', 'price', 'updatedAt']).default('name'),
  order: z.enum(['asc', 'desc']).default('asc'),
});
export type ProductListQuery = z.infer<typeof productListQuerySchema>;
export type ProductListResponse = Page<ProductDto>;

export const productByBarcodeQuerySchema = z.object({
  countSessionId: idSchema.optional(),
});

export interface ProductLookupResponse {
  product: ProductDto;
  /** The multiplier of the matched barcode (1, or N for a linked pack). */
  unitsPerScan: number;
  matchedBarcode: string;
}

// --- Quantity operations --------------------------------------------------

export const QUANTITY_OPS = ['ADD', 'REMOVE', 'SET', 'CORRECT'] as const;
export type QuantityOp = (typeof QUANTITY_OPS)[number];

const qtyInt = z.number().int().min(0).max(MAX_QUANTITY);

/**
 * When the worker actually counted (the phone's clock, ISO 8601). Sent by the scanner for every ADD/REMOVE so a count that
 * waited offline keeps its real time: the server stores it in the audit event's `meta.countedAt` (the event's own `createdAt`
 * stays the moment the server applied it, so no existing metric changes). Part of the request fingerprint, so a retried
 * request must carry the same value (the scanner builds the body once, at tap time).
 */
export const countedAtSchema = z.iso.datetime({ offset: true });

/**
 * How the unit count is expressed. Either `amount` (units), or `packs` and/or
 * `singles` with the pack `barcodeUsed` (server computes packs × unitsPerScan + singles).
 * CONTRACT: when `barcodeUsed` is a linked PACK barcode (unitsPerScan > 1) `amount`/`quantity`
 * is rejected with 400 VALIDATION_ERROR: send `packs`/`singles`. With the product's own (unit)
 * barcode, `amount` works as usual. Units per operation and the resulting quantity are capped at
 * MAX_QUANTITY (422 UNPROCESSABLE).
 */
const unitsFields = {
  amount: z.number().int().min(1).max(MAX_QUANTITY).optional(),
  packs: qtyInt.optional(),
  singles: qtyInt.optional(),
  barcodeUsed: barcodeSchema.optional(),
  method: z.enum(['CAMERA', 'MANUAL']).default('MANUAL'),
  reason: z.string().trim().max(500).optional(),
};

function validateUnitsExpression(
  v: { amount?: number | undefined; packs?: number | undefined; singles?: number | undefined; barcodeUsed?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  const hasPackInput = v.packs !== undefined || v.singles !== undefined;
  if (v.amount !== undefined && hasPackInput) {
    ctx.addIssue({ code: 'custom', message: 'Use either amount or packs/singles, not both' });
    return;
  }
  if (v.amount === undefined && !hasPackInput) {
    ctx.addIssue({ code: 'custom', message: 'Provide amount, or packs and/or singles' });
    return;
  }
  if ((v.packs ?? 0) > 0 && v.barcodeUsed === undefined) {
    ctx.addIssue({ code: 'custom', path: ['barcodeUsed'], message: 'barcodeUsed is required when packs > 0' });
  }
}

export const addRemoveQuantitySchema = z
  .object({
    clientOpId: clientOpIdSchema,
    op: z.enum(['ADD', 'REMOVE']),
    ...unitsFields,
    countedAt: countedAtSchema.optional(),
    /**
     * UNDO: the `clientOpId` of the worker's own earlier ADD/REMOVE that this operation reverses. The server checks that it
     * was this worker's, on this product, the exact opposite amount and not undone yet; the audit event gets `meta.undoOf`
     * (the original event's id). Absent = an ordinary count.
     */
    undoOf: clientOpIdSchema.optional(),
  })
  .superRefine(validateUnitsExpression);

export const setQuantitySchema = z
  .object({
    clientOpId: clientOpIdSchema,
    op: z.literal('SET'),
    /** Absolute counted total (units). Alternatively use packs/singles + barcodeUsed. */
    quantity: z.number().int().min(-MAX_QUANTITY).max(MAX_QUANTITY).optional(),
    packs: qtyInt.optional(),
    singles: qtyInt.optional(),
    barcodeUsed: barcodeSchema.optional(),
    expectedVersion: z.number().int().min(0),
    method: z.enum(['CAMERA', 'MANUAL']).default('MANUAL'),
    reason: z.string().trim().max(500).optional(),
  })
  .superRefine(validateSetExpression);

export const correctQuantitySchema = z
  .object({
    clientOpId: clientOpIdSchema,
    op: z.literal('CORRECT'),
    quantity: z.number().int().min(-MAX_QUANTITY).max(MAX_QUANTITY).optional(),
    packs: qtyInt.optional(),
    singles: qtyInt.optional(),
    barcodeUsed: barcodeSchema.optional(),
    expectedVersion: z.number().int().min(0),
    method: z.enum(['CAMERA', 'MANUAL']).default('MANUAL'),
    /** A correction must say why. */
    reason: z.string().trim().min(1).max(500),
  })
  .superRefine(validateSetExpression);

function validateSetExpression(
  v: { quantity?: number | undefined; packs?: number | undefined; singles?: number | undefined; barcodeUsed?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  const hasPackInput = v.packs !== undefined || v.singles !== undefined;
  if (v.quantity !== undefined && hasPackInput) {
    ctx.addIssue({ code: 'custom', message: 'Use either quantity or packs/singles, not both' });
    return;
  }
  if (v.quantity === undefined && !hasPackInput) {
    ctx.addIssue({ code: 'custom', message: 'Provide quantity, or packs and/or singles' });
    return;
  }
  if ((v.packs ?? 0) > 0 && v.barcodeUsed === undefined) {
    ctx.addIssue({ code: 'custom', path: ['barcodeUsed'], message: 'barcodeUsed is required when packs > 0' });
  }
}

/** POST /api/products/:id/quantity body. */
export const quantityOperationSchema = z.discriminatedUnion('op', [
  addRemoveQuantitySchema.refine(() => true),
  setQuantitySchema,
  correctQuantitySchema,
]);
export type QuantityOperationInput = z.infer<typeof quantityOperationSchema>;

/** `GET /api/products/snapshot`: every product of the ACTIVE session in one answer (the phone's offline copy). */
export interface ProductSnapshotResponse {
  /** The active session the products belong to, or null when none is active (then `products` is empty). */
  countSessionId: string | null;
  products: ProductDto[];
  /** Server time of the snapshot (ISO). */
  generatedAt: string;
  /** Per-worker counts of the products somebody counted (the offline double-count note). Absent from an older server. */
  workerCounts?: WorkerCountsByProduct;
}

export interface QuantityOperationResponse {
  product: ProductDto;
  event: AuditEventDto;
  /** Net unit change applied to the product (negative for REMOVE). */
  qtyDelta: number;
  replayed?: boolean;
}

/** Details of a 409 VERSION_CONFLICT on SET/CORRECT (and name/price edits with expectedVersion). */
export interface VersionConflictDetails {
  current: ProductDto;
  lastChange: {
    userId: string;
    username: string;
    displayName: string;
    at: string;
    action: AuditAction;
  } | null;
}

/** Details of a 422 NEGATIVE_QUANTITY. */
export interface NegativeQuantityDetails {
  current: ProductDto;
  attemptedQuantity: number;
}

// --- Pack links -----------------------------------------------------------

export const addPackLinkSchema = z.object({
  clientOpId: clientOpIdSchema,
  barcode: barcodeSchema,
  /** Units added per scan of this barcode (a 6-pack = 6). */
  unitsPerScan: z.number().int().min(2).max(MAX_UNITS_PER_SCAN),
  label: z.string().trim().min(1).max(40).optional(),
});
export type AddPackLinkInput = z.infer<typeof addPackLinkSchema>;

export const removePackLinkSchema = z.object({ clientOpId: clientOpIdSchema });
export type RemovePackLinkInput = z.infer<typeof removePackLinkSchema>;

export interface ProductResponse {
  product: ProductDto;
  replayed?: boolean;
}
