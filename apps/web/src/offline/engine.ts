import type {
  ProductDto,
  ProductLookupResponse,
  ProductSnapshotResponse,
  QuantityOperationResponse,
  ScanFormat,
  ScanMethod,
  ScanRequest,
  ScanResponse,
  WorkerCountDto,
  WorkerCountsByProduct,
} from '@stockcounter/shared';
import { ApiError } from '../api/client';
import { newClientOpId, randomId } from '../api/deviceId';
import type { QuantityRequest } from '../api/products';
import { Catalog } from './catalog';
import { createQueueLock } from './lock';
import type { QueueLock } from './lock';
import type { IdentifyOp, NewOp, OfflineOp, OfflineStore, OpError, QuantityOp } from './types';

/** The calls the engine makes (the real ones live in `api/`; tests pass stubs). */
export interface EngineApi {
  snapshot(): Promise<ProductSnapshotResponse>;
  applyQuantity(productId: string, body: QuantityRequest, timeoutMs?: number): Promise<QuantityOperationResponse>;
  scan(body: ScanRequest): Promise<ScanResponse>;
  /** Any cheap call: it only has to reach the server. */
  health(): Promise<unknown>;
}

export interface EngineState {
  /** The local copy and the queue are loaded. */
  ready: boolean;
  /** false: IndexedDB is unavailable, the queue lives only while this page stays open. */
  persistent: boolean;
  browserOnline: boolean;
  /** The last request reached the server. */
  reachable: boolean;
  /** `browserOnline && reachable`. */
  online: boolean;
  syncing: boolean;
  /** This user's queue, in the order it was made. */
  ops: readonly OfflineOp[];
  /** Counts waiting to be sent (pending or being sent). */
  sendingCount: number;
  /** Unknown barcodes saved with a count, waiting to be identified (לזיהוי). */
  identifyCount: number;
  /** Items the server refused: kept for the worker and the admin. */
  errorCount: number;
  /** Counts + unknown barcodes still waiting: the number on the badge. */
  waitingCount: number;
  /** Units counted on this phone that the server has not confirmed yet, per product (the optimistic part of a total). */
  pendingByProduct: Readonly<Record<string, number>>;
  cache: { countSessionId: string | null; productCount: number; savedAt: string | null };
  lastSyncAt: number | null;
}

export type SubmitResult =
  | { queued: false; response: QuantityOperationResponse }
  | { queued: true; product: ProductDto; qtyDelta: number };

/** What an undo did: `removed` = the count never left the phone (dropped from the queue); `reversed` = the opposite count was made. */
export type UndoResult = { kind: 'removed'; qtyDelta: number } | { kind: 'reversed'; result: SubmitResult };

/** The exact opposite of an ADD/REMOVE body: same product units (amount, or packs/singles with the same pack barcode), a NEW `clientOpId`. */
export function oppositeBody(original: QuantityRequest, now: Date): QuantityRequest {
  if (original.op !== 'ADD' && original.op !== 'REMOVE') throw new Error('only ADD and REMOVE can be undone');
  const { clientOpId, countedAt: _countedAt, undoOf: _undoOf, reason: _reason, ...units } = original;
  return { ...units, op: original.op === 'ADD' ? 'REMOVE' : 'ADD', clientOpId: newClientOpId(), countedAt: now.toISOString(), undoOf: clientOpId };
}

export interface SubmitOptions {
  /** The barcode that was scanned or typed. */
  barcode: string;
  /** Present when the scan itself was made offline and still has to be logged. */
  scan?: { clientOpId: string; barcode: string; method: ScanMethod; format?: ScanFormat; countedAt: string };
}

export interface EngineOptions {
  store: OfflineStore;
  api: EngineApi;
  userId: string;
  now?: () => number;
  lock?: QueueLock;
  /** Called after a send made progress (the page refreshes what it shows). */
  onSynced?: () => void;
}

/** Wait between retries while offline or while the server keeps answering "try later". */
export const RETRY_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const;
/** A "sending" op older than this was left behind by a tab that died: it is sent again (safe: same `clientOpId`). */
export const STALE_SENDING_MS = 60_000;
/** A 500 that keeps coming back for the same op is given up on (kept as an error) after this many tries. */
const MAX_SERVER_ERROR_ATTEMPTS = 5;
const REQUEST_TIMEOUT_MS = 15_000;
const CHANNEL = 'stockcounter-offline';

type Failure = 'transient' | 'auth' | 'server' | 'permanent';

function classify(error: unknown): Failure {
  if (!(error instanceof ApiError)) return 'permanent';
  if (error.code === 'NETWORK' || error.status === 0) return 'transient';
  if (error.code === 'UNAUTHENTICATED' || error.status === 401) return 'auth';
  if ([408, 429, 502, 503, 504].includes(error.status) || error.code === 'MAINTENANCE' || error.code === 'RATE_LIMITED') return 'transient';
  if (error.status >= 500) return 'server';
  return 'permanent';
}

export function isNetworkError(error: unknown): boolean {
  return error instanceof ApiError && (error.code === 'NETWORK' || error.status === 0);
}

/** Units one ADD/REMOVE body means for `product` (packs × unitsPerScan + singles, or the plain amount). */
export function unitsOf(product: ProductDto, body: QuantityRequest): number {
  if (body.op !== 'ADD' && body.op !== 'REMOVE') throw new Error('only ADD and REMOVE can be counted offline');
  if (body.amount !== undefined) return body.amount;
  const perPack = product.barcodes.find((b) => b.barcode === body.barcodeUsed)?.unitsPerScan ?? 1;
  return (body.packs ?? 0) * perPack + (body.singles ?? 0);
}

function describeError(error: unknown, now: number): OpError {
  if (error instanceof ApiError) return { code: error.code, status: error.status, message: error.message, at: new Date(now).toISOString() };
  return { code: 'UNKNOWN', status: 0, message: error instanceof Error ? error.message : 'Unknown error', at: new Date(now).toISOString() };
}

/**
 * Offline scanning, in one place.
 *
 *  - LOCAL COPY: the ACTIVE session's products, kept in IndexedDB and in memory (`Catalog`), refreshed on load, on reconnect,
 *    and by every product event. Offline, a scanned barcode resolves from it.
 *  - QUEUE: counts (+N / -N) made offline, and unknown barcodes saved with a count, persisted in IndexedDB.
 *  - SYNC: sent in order as soon as the server is reachable, under a lock (one sender at a time, across tabs). Idempotent
 *    by `clientOpId`, so a retry or a second tab can never count twice. A refusal is kept per item, never dropped.
 *
 * Totals shown while counts wait are OPTIMISTIC: the last known quantity + this phone's unconfirmed units (`pendingByProduct`).
 * The local copy itself only ever holds what the server said, so confirming an op can never double it.
 */
export class OfflineEngine {
  private readonly store: OfflineStore;
  private readonly api: EngineApi;
  /** The signed-in user the queue and the copy belong to. */
  readonly userId: string;
  private readonly now: () => number;
  private readonly lock: QueueLock;
  private readonly onSynced: (() => void) | undefined;
  private readonly id = randomId();

  private catalog = new Catalog();
  /** Every worker's own count per product at the time of the copy (+ this phone's confirmed counts since): the offline double-count note. */
  private workerCounts: WorkerCountsByProduct = {};
  private snapshot: EngineState;
  private readonly listeners = new Set<() => void>();
  private flushing: Promise<void> | null = null;
  private refreshing: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private backoff = 0;
  private disposed = false;
  private channel: BroadcastChannel | null = null;

  constructor(options: EngineOptions) {
    this.store = options.store;
    this.api = options.api;
    this.userId = options.userId;
    this.now = options.now ?? Date.now;
    this.lock = options.lock ?? createQueueLock(options.store);
    this.onSynced = options.onSynced;
    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    this.snapshot = this.derive({
      ready: false,
      persistent: options.store.persistent,
      browserOnline,
      reachable: true,
      syncing: false,
      ops: [],
      cache: { countSessionId: null, productCount: 0, savedAt: null },
      lastSyncAt: null,
    });
  }

  // --- state for React (`useSyncExternalStore`) ---------------------------------------------------------------------

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): EngineState => this.snapshot;

  private derive(base: Pick<EngineState, 'ready' | 'persistent' | 'browserOnline' | 'reachable' | 'syncing' | 'ops' | 'cache' | 'lastSyncAt'>): EngineState {
    const pendingByProduct: Record<string, number> = {};
    let sendingCount = 0;
    let identifyCount = 0;
    let errorCount = 0;
    for (const op of base.ops) {
      if (op.state === 'error') errorCount += 1;
      else if (op.kind === 'IDENTIFY') identifyCount += 1;
      else {
        sendingCount += 1;
        pendingByProduct[op.productId] = (pendingByProduct[op.productId] ?? 0) + op.delta;
      }
    }
    return {
      ...base,
      online: base.browserOnline && base.reachable,
      sendingCount,
      identifyCount,
      errorCount,
      waitingCount: sendingCount + identifyCount,
      pendingByProduct,
    };
  }

  private update(patch: Partial<Pick<EngineState, 'ready' | 'browserOnline' | 'reachable' | 'syncing' | 'ops' | 'cache' | 'lastSyncAt'>>): void {
    this.snapshot = this.derive({ ...this.snapshot, ...patch });
    for (const listener of [...this.listeners]) listener();
  }

  // --- life cycle ----------------------------------------------------------------------------------------------------

  /** Loads the local copy and the queue from the store, then watches the other tabs. */
  async start(): Promise<void> {
    const cached = await this.store.loadCache();
    if (cached) {
      this.catalog = new Catalog(cached.products);
      this.workerCounts = cached.workerCounts ?? {};
      this.update({ cache: { countSessionId: cached.meta.countSessionId, productCount: this.catalog.size, savedAt: cached.meta.savedAt } });
    }
    await this.reloadOps();
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(CHANNEL);
      this.channel.onmessage = (event: MessageEvent<{ from?: string }>) => {
        if (event.data?.from !== this.id) void this.reloadOps();
      };
    }
    this.update({ ready: true });
    this.maybeSchedule();
  }

  /** Resolves when the send and the refresh that are running (if any) are done: close the store only after this. */
  async idle(): Promise<void> {
    await Promise.allSettled([this.flushing, this.refreshing]);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.channel?.close();
    this.channel = null;
    this.listeners.clear();
  }

  // --- connectivity --------------------------------------------------------------------------------------------------

  setBrowserOnline(online: boolean): void {
    if (online === this.snapshot.browserOnline) return;
    this.update({ browserOnline: online });
    if (online) void this.checkNow();
    else this.maybeSchedule();
  }

  /** What every API call tells us: the server answered (true) or could not be reached (false). */
  reportReachable(reachable: boolean): void {
    if (this.disposed || reachable === this.snapshot.reachable) return;
    this.update({ reachable });
    if (reachable) {
      this.backoff = 0;
      void this.flush();
      void this.refreshCache();
    } else {
      this.maybeSchedule();
    }
  }

  /** Asks the server "are you there?": the answer (through `call`) updates the state and starts the sync when it is. */
  async checkNow(): Promise<void> {
    try {
      await this.call(() => this.api.health());
    } catch {
      // still offline: `call` already recorded it
    }
    if (this.snapshot.online) {
      void this.flush();
      void this.refreshCache();
    }
  }

  isOffline(): boolean {
    return !this.snapshot.online;
  }

  /** Every request goes through here so reachability is learned from real answers. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const result = await fn();
      this.reportReachable(true);
      return result;
    } catch (error) {
      if (isNetworkError(error)) this.reportReachable(false);
      else if (error instanceof ApiError) this.reportReachable(true); // an HTTP answer: the server is there
      throw error;
    }
  }

  // --- the local copy ------------------------------------------------------------------------------------------------

  lookup(barcode: string): ProductLookupResponse | null {
    return this.catalog.lookup(barcode);
  }

  /** Who counted the product so far, from the phone's copy (empty when nobody did or the copy has no such data). */
  workerCountsOf(productId: string): readonly WorkerCountDto[] {
    return this.workerCounts[productId] ?? [];
  }

  /** This user's own confirmed count changes the copy at once, so the next offline note shows it. */
  private bumpOwnCount(productId: string, qtyDelta: number): void {
    if (qtyDelta === 0) return;
    const list = [...(this.workerCounts[productId] ?? [])];
    const index = list.findIndex((entry) => entry.userId === this.userId);
    const lastAt = new Date(this.now()).toISOString();
    if (index >= 0) list[index] = { ...list[index]!, quantity: list[index]!.quantity + qtyDelta, lastAt };
    else list.push({ userId: this.userId, name: '', quantity: qtyDelta, lastAt });
    this.workerCounts = { ...this.workerCounts, [productId]: list };
  }

  hasCache(): boolean {
    return this.snapshot.cache.countSessionId !== null && this.catalog.size > 0;
  }

  /** `product` with this phone's unconfirmed units added to its quantity (what the screen shows as the total). */
  withPending(product: ProductDto): ProductDto {
    const delta = this.snapshot.pendingByProduct[product.id] ?? 0;
    if (delta === 0) return product;
    const quantity = product.quantity + delta;
    return { ...product, quantity, valueAgorot: quantity * product.unitPriceAgorot };
  }

  /** A product event from the socket (or a server answer): keeps the copy current. Never replaces a newer version. */
  patchProduct(product: ProductDto): void {
    if (this.snapshot.cache.countSessionId !== product.countSessionId) return;
    const isNew = this.catalog.get(product.id) === undefined;
    this.catalog.put(product);
    void this.store.putProduct(product).catch(() => undefined);
    if (isNew) this.update({ cache: { ...this.snapshot.cache, productCount: this.catalog.size } });
  }

  /** Takes a fresh copy of the ACTIVE session. Skipped while offline; a failure keeps the old copy. */
  refreshCache(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      if (this.disposed || !this.snapshot.browserOnline) return;
      try {
        const snap = await this.call(() => this.api.snapshot());
        const meta = { countSessionId: snap.countSessionId, savedAt: snap.generatedAt };
        await this.store.replaceCache(meta, snap.products, snap.workerCounts);
        this.catalog = new Catalog(snap.products);
        this.workerCounts = snap.workerCounts ?? {};
        this.update({ cache: { countSessionId: meta.countSessionId, productCount: this.catalog.size, savedAt: meta.savedAt } });
        await this.autoResolveIdentify();
      } catch {
        // offline or the server hiccuped: the copy we have stays
      }
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  // --- the queue -----------------------------------------------------------------------------------------------------

  private async reloadOps(): Promise<void> {
    const all = await this.store.listOps();
    this.update({ ops: all.filter((op) => op.userId === this.userId) });
  }

  private broadcast(): void {
    this.channel?.postMessage({ from: this.id });
  }

  private isSendable(op: OfflineOp): op is QuantityOp {
    if (op.kind !== 'QTY') return false;
    if (op.state === 'pending') return true;
    return op.state === 'sending' && this.now() - (op.sendingAt ?? 0) > STALE_SENDING_MS;
  }

  /** New counts go through the queue (not straight to the server) while offline or while older counts still wait: order is kept. */
  shouldQueue(): boolean {
    return !this.snapshot.online || this.snapshot.ops.some((op) => op.kind === 'QTY' && op.state !== 'error');
  }

  /**
   * ADD / REMOVE for a product. Online and nothing waiting: straight to the server, exactly as before. Otherwise (or when the
   * request fails because the connection is gone) the count is queued with the SAME body and `clientOpId`, so a request that
   * did reach the server before the connection died is recognised on the resend and counted once.
   */
  async submitQuantity(product: ProductDto, body: QuantityRequest, options: SubmitOptions): Promise<SubmitResult> {
    if (!this.shouldQueue()) {
      try {
        const response = await this.call(() => this.api.applyQuantity(product.id, body, REQUEST_TIMEOUT_MS));
        this.patchProduct(response.product);
        this.bumpOwnCount(product.id, response.qtyDelta);
        return { queued: false, response };
      } catch (error) {
        if (!isNetworkError(error)) throw error;
        return this.enqueueQuantity(product, body, options, true); // the request may have reached the server before the connection died
      }
    }
    return this.enqueueQuantity(product, body, options, false);
  }

  /**
   * UNDO of this worker's last ADD/REMOVE (`original` is the body that was sent for it, `product` the product as last known).
   *  - the count is still on the phone and was never sent: it is simply removed from the queue (nothing reaches the server);
   *  - otherwise (already sent, in flight, or maybe sent): the exact OPPOSITE op, with a new `clientOpId` and `undoOf`, goes
   *    through the normal path: straight to the server when online, queued behind the older counts when not.
   * A refusal (e.g. NEGATIVE_QUANTITY because somebody else changed the quantity meanwhile) is thrown as the server said it.
   */
  async undoQuantity(product: ProductDto, original: QuantityRequest, options: SubmitOptions): Promise<UndoResult> {
    const queued = await this.store.getOp(original.clientOpId);
    if (queued && queued.kind === 'QTY' && queued.userId === this.userId && queued.maybeSent !== true && (queued.state === 'error' || (queued.state === 'pending' && queued.attempts === 0))) {
      await this.store.removeOp(queued.clientOpId);
      await this.reloadOps();
      this.broadcast();
      return { kind: 'removed', qtyDelta: -queued.delta };
    }
    return { kind: 'reversed', result: await this.submitQuantity(product, oppositeBody(original, new Date(this.now())), options) };
  }

  /** Products of the ACTIVE count whose name matches the typed text (any script), from the phone's own copy: works offline. As last confirmed (add `pendingByProduct` for the optimistic total). */
  searchActive(text: string, limit?: number): ProductDto[] {
    return this.catalog.search(text, limit);
  }

  private async enqueueQuantity(product: ProductDto, body: QuantityRequest, options: SubmitOptions, maybeSent: boolean): Promise<SubmitResult> {
    const units = unitsOf(product, body);
    const delta = body.op === 'REMOVE' ? -units : units;
    const op: NewOp = {
      kind: 'QTY',
      clientOpId: body.clientOpId,
      userId: this.userId,
      countSessionId: product.countSessionId,
      countedAt: 'countedAt' in body && body.countedAt ? body.countedAt : new Date(this.now()).toISOString(),
      state: 'pending',
      attempts: 0,
      productId: product.id,
      productName: product.name,
      barcode: options.barcode,
      delta,
      body,
      ...(maybeSent ? { maybeSent: true } : {}),
      ...(options.scan ? { scan: options.scan } : {}),
    };
    await this.store.addOp(op);
    await this.reloadOps();
    this.broadcast();
    if (this.snapshot.online) void this.flush();
    else this.maybeSchedule();
    return { queued: true, product: this.withPending(product), qtyDelta: delta };
  }

  /** An unknown barcode scanned offline: saved WITH its count so nothing is lost, to be identified when the connection is back. */
  async enqueueUnknown(input: { barcode: string; method: ScanMethod; format?: ScanFormat; amount: number }): Promise<IdentifyOp> {
    const countSessionId = this.snapshot.cache.countSessionId;
    if (countSessionId === null) throw new Error('no local copy of the active session');
    const op: NewOp = {
      kind: 'IDENTIFY',
      clientOpId: newClientOpId(),
      userId: this.userId,
      countSessionId,
      countedAt: new Date(this.now()).toISOString(),
      state: 'pending',
      attempts: 0,
      barcode: input.barcode,
      method: input.method,
      ...(input.format ? { format: input.format } : {}),
      amount: input.amount,
    };
    const stored = (await this.store.addOp(op)) as IdentifyOp;
    await this.reloadOps();
    this.broadcast();
    return stored;
  }

  /**
   * The barcode is now a known product (it was created, or somebody else created it): each saved scan of it becomes a normal
   * queued count (same `clientOpId`, same time) and is sent. Returns how many were turned into counts.
   */
  async resolveIdentify(barcode: string, hit: ProductLookupResponse): Promise<number> {
    const identify = (await this.store.listOps()).filter(
      (op): op is IdentifyOp => op.kind === 'IDENTIFY' && op.barcode === barcode && op.userId === this.userId && op.state !== 'error',
    );
    await this.store.putProduct(hit.product);
    this.catalog.put(hit.product);
    for (const op of identify) {
      const common = { method: op.method, countedAt: op.countedAt, clientOpId: op.clientOpId } as const;
      const body: QuantityRequest =
        hit.unitsPerScan > 1
          ? { op: 'ADD', packs: op.amount, barcodeUsed: hit.matchedBarcode, ...common }
          : { op: 'ADD', amount: op.amount, ...common };
      const next: QuantityOp = {
        kind: 'QTY',
        seq: op.seq,
        clientOpId: op.clientOpId,
        userId: op.userId,
        countSessionId: hit.product.countSessionId,
        countedAt: op.countedAt,
        state: 'pending',
        attempts: 0,
        productId: hit.product.id,
        productName: hit.product.name,
        barcode: hit.matchedBarcode,
        delta: op.amount * hit.unitsPerScan,
        body,
      };
      await this.store.saveOp(next);
    }
    await this.reloadOps();
    this.broadcast();
    if (identify.length > 0 && this.snapshot.online) void this.flush();
    return identify.length;
  }

  /** A barcode that was unknown offline but is in the fresh copy (another phone created it): its saved counts go through at once. */
  private async autoResolveIdentify(): Promise<void> {
    const barcodes = new Set(this.snapshot.ops.filter((op) => op.kind === 'IDENTIFY' && op.state !== 'error').map((op) => (op as IdentifyOp).barcode));
    for (const barcode of barcodes) {
      const hit = this.catalog.lookup(barcode);
      if (hit && hit.product.countSessionId === this.snapshot.cache.countSessionId) await this.resolveIdentify(barcode, hit);
    }
  }

  /** Puts a refused item back in line (the same `clientOpId`: a refusal rolled the server's record back, so this is safe). */
  async retry(clientOpId: string): Promise<void> {
    const op = await this.store.getOp(clientOpId);
    if (!op || op.state !== 'error') return;
    const { error: _dropped, ...rest } = op;
    await this.store.saveOp({ ...rest, state: 'pending', attempts: 0 });
    await this.reloadOps();
    this.broadcast();
    void this.flush();
  }

  async retryAllErrors(): Promise<void> {
    for (const op of this.snapshot.ops.filter((o) => o.state === 'error')) await this.retry(op.clientOpId);
  }

  /** The ONLY way an item leaves the queue without the server confirming it: an explicit decision in the UI. */
  async discard(clientOpId: string): Promise<void> {
    await this.store.removeOp(clientOpId);
    await this.reloadOps();
    this.broadcast();
  }

  // --- sending -------------------------------------------------------------------------------------------------------

  private hasSendable(): boolean {
    return this.snapshot.ops.some((op) => this.isSendable(op));
  }

  /** Sends what waits, in order, under the lock. One run at a time in this tab; one tab at a time (the lock). */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.runFlush()
      .catch((error: unknown) => {
        // A storage hiccup (or a store closed on logout) must not become an unhandled rejection: the items are still
        // queued, and the retry timer comes back for them.
        if (!this.disposed) console.error('offline sync failed', error);
      })
      .finally(() => {
        this.flushing = null;
        this.maybeSchedule();
      });
    return this.flushing;
  }

  private async runFlush(): Promise<void> {
    if (this.disposed || !this.snapshot.browserOnline) return;
    await this.reloadOps();
    if (!this.hasSendable()) return;
    const lease = await this.lock.acquire();
    if (!lease) return; // another tab is sending: it will do the work (and the retry timer comes back if it dies)
    this.update({ syncing: true });
    let progressed = false;
    try {
      for (;;) {
        const queue = (await this.store.listOps()).filter((op) => op.userId === this.userId && this.isSendable(op));
        if (queue.length === 0) break;
        let stop = false;
        for (const op of queue as QuantityOp[]) {
          if (this.disposed) {
            stop = true;
            break;
          }
          const outcome = await this.sendOne(op);
          if (outcome === 'stop') {
            stop = true;
            break;
          }
          if (outcome === 'sent') progressed = true;
        }
        await this.reloadOps();
        if (stop) break;
      }
    } finally {
      await lease.release();
      await this.reloadOps();
      this.broadcast();
      this.update({ syncing: false, ...(progressed ? { lastSyncAt: this.now() } : {}) });
    }
    if (progressed) {
      this.backoff = 0;
      this.onSynced?.();
      void this.refreshCache();
    }
  }

  private async sendOne(op: QuantityOp): Promise<'sent' | 'failed' | 'stop'> {
    await this.store.saveOp({ ...op, state: 'sending', sendingAt: this.now(), attempts: op.attempts + 1 });
    try {
      if (op.scan) {
        try {
          await this.call(() =>
            this.api.scan({
              clientOpId: op.scan!.clientOpId,
              barcode: op.scan!.barcode,
              method: op.scan!.method,
              countedAt: op.scan!.countedAt,
              ...(op.scan!.format ? { format: op.scan!.format } : {}),
            }),
          );
        } catch (error) {
          // The scan log is best effort: only a lost connection stops the count (it is sent again with the scan).
          if (isNetworkError(error) || classify(error) === 'auth') throw error;
        }
      }
      const response = await this.call(() => this.api.applyQuantity(op.productId, op.body, REQUEST_TIMEOUT_MS));
      await this.store.confirmOp(op.clientOpId, response.product);
      this.catalog.put(response.product);
      this.bumpOwnCount(op.productId, response.qtyDelta);
      return 'sent';
    } catch (error) {
      const kind = classify(error);
      const attempts = op.attempts + 1;
      if (kind === 'transient' || kind === 'auth' || (kind === 'server' && attempts < MAX_SERVER_ERROR_ATTEMPTS)) {
        await this.store.saveOp({ ...op, state: 'pending', attempts });
        return 'stop';
      }
      await this.store.saveOp({ ...op, state: 'error', attempts, error: describeError(error, this.now()) });
      return 'failed';
    }
  }

  // --- retries -------------------------------------------------------------------------------------------------------

  private maybeSchedule(): void {
    if (this.disposed || this.timer) return;
    const needsHelp = !this.snapshot.online || this.hasSendable();
    if (!needsHelp) {
      this.backoff = 0;
      return;
    }
    const delay = RETRY_BACKOFF_MS[Math.min(this.backoff, RETRY_BACKOFF_MS.length - 1)]!;
    this.backoff += 1;
    this.timer = setTimeout(() => void this.tick(), delay);
  }

  private async tick(): Promise<void> {
    this.timer = null;
    if (this.disposed) return;
    if (!this.snapshot.online) await this.checkNow();
    else await this.flush();
    this.maybeSchedule();
  }
}
