import type { ProductDto, ScanFormat, ScanMethod, WorkerCountsByProduct } from '@stockcounter/shared';
import type { QuantityRequest } from '../api/products';

/**
 * One count (or one scan to identify) saved on the phone while there is no connection. The whole queue lives in IndexedDB,
 * so it survives a reload, a killed tab and a sleeping phone, and it is sent in the order it was made.
 *
 *   pending  waiting to be sent
 *   sending  a request is in flight (or was, when the tab died: after `STALE_SENDING_MS` it is simply sent again; the
 *            server's `clientOpId` bookkeeping makes that safe)
 *   error    the server refused it for a reason that will not go away by itself. It is KEPT (never dropped) and shown to
 *            the worker and the admin.
 */
export type OpState = 'pending' | 'sending' | 'error';

export interface OpError {
  /** The server's error code (SESSION_NOT_ACTIVE, FORBIDDEN, NOT_FOUND, NEGATIVE_QUANTITY, ...) or UNKNOWN. */
  code: string;
  status: number;
  message: string;
  at: string;
}

interface OpBase {
  /** Auto-increment key (the order). Assigned by the store. */
  seq: number;
  /** Created at tap time: the server's idempotency key. Never changes, so a resend can never count twice. */
  clientOpId: string;
  userId: string;
  countSessionId: string;
  /** When the worker tapped (the phone's clock, ISO). Sent as `countedAt`. */
  countedAt: string;
  state: OpState;
  attempts: number;
  /** `Date.now()` when the last send started. */
  sendingAt?: number;
  error?: OpError;
}

/** +N / -N on a product that was found in the local copy. */
export interface QuantityOp extends OpBase {
  kind: 'QTY';
  productId: string;
  productName: string;
  /** The barcode that was scanned (a linked pack barcode counts packs). */
  barcode: string;
  /** Signed units this op changes the product by (for the optimistic total). */
  delta: number;
  /** Exactly what is sent to `POST /api/products/:id/quantity` (built once, at tap time). */
  body: QuantityRequest;
  /**
   * Queued because a request failed on the network: that request may still have reached the server. Undo therefore never just
   * drops such an op from the queue; it queues the opposite op behind it instead.
   */
  maybeSent?: boolean;
  /**
   * The scan itself was made offline, so it has not been logged yet: it is sent first, best effort (a failure here never
   * blocks the count), so the "scans" numbers stay comparable.
   */
  scan?: { clientOpId: string; barcode: string; method: ScanMethod; format?: ScanFormat; countedAt: string };
}

/** A barcode nobody had counted when the phone was offline: saved WITH its count, to be identified once online ("לזיהוי"). */
export interface IdentifyOp extends OpBase {
  kind: 'IDENTIFY';
  barcode: string;
  method: ScanMethod;
  format?: ScanFormat;
  /** Units (or packs, if the barcode turns out to be a linked pack) the worker counted. */
  amount: number;
}

export type OfflineOp = QuantityOp | IdentifyOp;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A new op before the store gives it its `seq`. */
export type NewOp = DistributiveOmit<OfflineOp, 'seq'>;

export interface CacheMeta {
  /** The ACTIVE session the copy belongs to (null: none was active). */
  countSessionId: string | null;
  /** When the copy was taken (server time, ISO). */
  savedAt: string;
}

export interface CachedCatalog {
  meta: CacheMeta;
  products: ProductDto[];
  /** Per-worker counts at the time of the copy (the double-count note offline). Absent in a copy made by an older version. */
  workerCounts?: WorkerCountsByProduct | undefined;
}

/**
 * Persistence of the local copy and the queue. `createIdbStore` is the real one (IndexedDB); `createMemoryStore` is the
 * fallback where IndexedDB is unavailable (some private modes): the queue then lives only as long as the page.
 */
export interface OfflineStore {
  readonly persistent: boolean;
  loadCache(): Promise<CachedCatalog | null>;
  replaceCache(meta: CacheMeta, products: ProductDto[], workerCounts?: WorkerCountsByProduct): Promise<void>;
  /** Never replaces a copy with an OLDER version. */
  putProduct(product: ProductDto): Promise<void>;
  listOps(): Promise<OfflineOp[]>;
  /** Adds the op (a `clientOpId` that is already queued returns the queued one instead: adding twice never counts twice). */
  addOp(op: NewOp): Promise<OfflineOp>;
  getOp(clientOpId: string): Promise<OfflineOp | undefined>;
  /** Replaces the queued op with the same `clientOpId` (keeping its `seq`); a confirmed (removed) op is not brought back. */
  saveOp(op: OfflineOp): Promise<void>;
  /** Removes a confirmed op and, in the same transaction, stores the product the server answered with. */
  confirmOp(clientOpId: string, product: ProductDto | null): Promise<void>;
  removeOp(clientOpId: string): Promise<void>;
  /** A lease lock for browsers without Web Locks: true when `owner` now holds it. */
  tryAcquireLease(owner: string, ttlMs: number, now: number): Promise<boolean>;
  releaseLease(owner: string): Promise<void>;
  close(): void;
}
