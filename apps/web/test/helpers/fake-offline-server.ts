import type { ProductDto, QuantityOperationResponse, ScanRequest, ScanResponse, WorkerCountsByProduct } from '@stockcounter/shared';
import { ApiError } from '../../src/api/client';
import type { QuantityRequest } from '../../src/api/products';
import type { EngineApi } from '../../src/offline/engine';

export function makeProduct(overrides: Partial<ProductDto> & { id: string }): ProductDto {
  const barcode = overrides.primaryBarcode ?? `729000000${overrides.id.padStart(4, '0')}`;
  return {
    countSessionId: 'sess-1',
    primaryBarcode: barcode,
    name: `Product ${overrides.id}`,
    unitPriceAgorot: 500,
    quantity: 0,
    valueAgorot: 0,
    kind: 'UNIT',
    packSize: null,
    unitLabel: '1/1',
    version: 0,
    source: 'MANUAL',
    createdAt: '2026-12-09T08:00:00.000Z',
    createdById: 'u1',
    updatedAt: '2026-12-09T08:00:00.000Z',
    updatedById: 'u1',
    barcodes: [{ id: `b-${overrides.id}`, barcode, unitsPerScan: 1, label: null }],
    ...overrides,
  };
}

export const apiError = (status: number, code: string): ApiError => new ApiError(status, code as never, code);

/**
 * A server in memory that follows the real rules the offline queue relies on: a `clientOpId` is applied once (a resend gets
 * the first answer back), ADD/REMOVE are relative updates, a session that is not active refuses everything.
 */
export class FakeServer {
  readonly products = new Map<string, ProductDto>();
  readonly processed = new Map<string, QuantityOperationResponse>();
  /** Every quantity request that arrived (even replays), in order. */
  readonly requests: Array<{ productId: string; body: QuantityRequest }> = [];
  readonly scans: ScanRequest[] = [];
  sessionActive = true;
  activeSessionId: string | null = 'sess-1';
  /** The network is down: every call fails like a dropped Wi-Fi. */
  down = false;
  /** The next quantity request is APPLIED but its answer is lost (the phone sees a network error). */
  loseNextResponse = false;
  /** Per clientOpId: answer with this error instead of applying. */
  failWith = new Map<string, ApiError>();
  /** Answer 401 to everything. */
  unauthenticated = false;
  /** What the snapshot says about who counted what (the double-count note). */
  workerCounts: WorkerCountsByProduct = {};

  constructor(products: ProductDto[] = []) {
    for (const product of products) this.products.set(product.id, product);
  }

  quantity(id: string): number {
    return this.products.get(id)!.quantity;
  }

  /** The error every call fails with right now (network down, signed out), or null. */
  private blocked(): ApiError | null {
    if (this.down) return new ApiError(0, 'NETWORK', 'Network error');
    if (this.unauthenticated) return apiError(401, 'UNAUTHENTICATED');
    return null;
  }

  readonly api: EngineApi = {
    health: () => {
      const blocked = this.blocked();
      if (blocked) return Promise.reject(blocked);
      return Promise.resolve({ ok: true });
    },
    snapshot: () => {
      const blocked = this.blocked();
      if (blocked) return Promise.reject(blocked);
      return Promise.resolve({
        countSessionId: this.activeSessionId,
        products: [...this.products.values()].map((p) => structuredClone(p)),
        generatedAt: '2026-12-09T09:00:00.000Z',
        workerCounts: structuredClone(this.workerCounts),
      });
    },
    scan: (body: ScanRequest) => {
      const blocked = this.blocked();
      if (blocked) return Promise.reject(blocked);
      this.scans.push(body);
      return Promise.resolve({ status: 'UNKNOWN' } as unknown as ScanResponse);
    },
    applyQuantity: (productId: string, body: QuantityRequest) => {
      const blocked = this.blocked();
      if (blocked) return Promise.reject(blocked);
      this.requests.push({ productId, body: structuredClone(body) });
      const done = this.processed.get(body.clientOpId);
      if (done) return Promise.resolve({ ...structuredClone(done), replayed: true });
      const failure = this.failWith.get(body.clientOpId);
      if (failure) return Promise.reject(failure);
      if (!this.sessionActive) return Promise.reject(apiError(409, 'SESSION_NOT_ACTIVE'));
      const product = this.products.get(productId);
      if (!product) return Promise.reject(apiError(404, 'NOT_FOUND'));
      if (body.op === 'SET' && body.quantity !== undefined) {
        const target = body.quantity;
        const set: ProductDto = { ...product, quantity: target, valueAgorot: target * product.unitPriceAgorot, version: product.version + 1 };
        this.products.set(productId, set);
        const setResponse = { product: structuredClone(set), event: {} as never, qtyDelta: target - product.quantity } satisfies QuantityOperationResponse;
        this.processed.set(body.clientOpId, setResponse);
        return Promise.resolve(structuredClone(setResponse));
      }
      if (body.op !== 'ADD' && body.op !== 'REMOVE') return Promise.reject(apiError(400, 'VALIDATION_ERROR'));
      const per = product.barcodes.find((b) => b.barcode === body.barcodeUsed)?.unitsPerScan ?? 1;
      const units = body.amount ?? (body.packs ?? 0) * per + (body.singles ?? 0);
      const delta = body.op === 'ADD' ? units : -units;
      if (product.quantity + delta < 0) return Promise.reject(apiError(422, 'NEGATIVE_QUANTITY'));
      const updated: ProductDto = {
        ...product,
        quantity: product.quantity + delta,
        valueAgorot: (product.quantity + delta) * product.unitPriceAgorot,
        version: product.version + 1,
      };
      this.products.set(productId, updated);
      const response = { product: structuredClone(updated), event: {} as never, qtyDelta: delta } satisfies QuantityOperationResponse;
      this.processed.set(body.clientOpId, response);
      if (this.loseNextResponse) {
        this.loseNextResponse = false;
        return Promise.reject(new ApiError(0, 'NETWORK', 'Network error'));
      }
      return Promise.resolve(structuredClone(response));
    },
  };
}

/** `ADD` body the way the scanner builds it at tap time. */
export function addBody(clientOpId: string, amount: number, countedAt = '2026-12-09T09:30:00.000Z'): QuantityRequest {
  return { clientOpId, op: 'ADD', amount, method: 'CAMERA', countedAt };
}
