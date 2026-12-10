import type { ProductDto, WorkerCountsByProduct } from '@stockcounter/shared';
import type { CacheMeta, CachedCatalog, NewOp, OfflineOp, OfflineStore } from './types';

const DB_NAME = 'stockcounter-offline';
const DB_VERSION = 1;

interface Lease {
  key: 'lease';
  owner: string;
  expiresAt: number;
}
interface MetaRow {
  key: 'cacheMeta';
  value: CacheMeta;
}

function wrap<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

function openDb(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('products', { keyPath: 'id' });
      const ops = db.createObjectStore('ops', { keyPath: 'seq', autoIncrement: true });
      ops.createIndex('clientOpId', 'clientOpId', { unique: true });
      db.createObjectStore('kv', { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB could not be opened'));
    request.onblocked = () => reject(new Error('IndexedDB is blocked'));
  });
}

/** Stores `product` unless an equal or newer version is already there (a late answer must never roll a product back). */
async function putNewer(store: IDBObjectStore, product: ProductDto): Promise<void> {
  const existing = (await wrap(store.get(product.id))) as ProductDto | undefined;
  if (existing && existing.version > product.version) return;
  await wrap(store.put(product));
}

/**
 * The real store: IndexedDB `stockcounter-offline` with three stores
 *   products  the ACTIVE session's products (key: id)
 *   ops       the queue (key: auto-increment `seq`, unique index on `clientOpId`)
 *   kv        small values: the copy's session id and time, and the lease lock
 * Every multi-step change is ONE transaction, so a crash can never leave half an update.
 */
export async function createIdbStore(factory: IDBFactory = indexedDB, name: string = DB_NAME): Promise<OfflineStore> {
  const db = await openDb(factory, name);
  // Another tab asked to upgrade the database: close so it is not blocked (never happens at version 1).
  db.onversionchange = () => db.close();

  const store: OfflineStore = {
    persistent: true,

    async loadCache(): Promise<CachedCatalog | null> {
      const tx = db.transaction(['products', 'kv'], 'readonly');
      const meta = (await wrap(tx.objectStore('kv').get('cacheMeta'))) as MetaRow | undefined;
      const products = (await wrap(tx.objectStore('products').getAll())) as ProductDto[];
      const counts = (await wrap(tx.objectStore('kv').get('workerCounts'))) as { key: 'workerCounts'; value: WorkerCountsByProduct } | undefined;
      return meta ? { meta: meta.value, products, workerCounts: counts?.value } : null;
    },

    async replaceCache(meta: CacheMeta, products: ProductDto[], workerCounts: WorkerCountsByProduct = {}): Promise<void> {
      const tx = db.transaction(['products', 'kv'], 'readwrite');
      const done = finished(tx);
      const productStore = tx.objectStore('products');
      productStore.clear();
      for (const product of products) productStore.put(product);
      tx.objectStore('kv').put({ key: 'cacheMeta', value: meta } satisfies MetaRow);
      tx.objectStore('kv').put({ key: 'workerCounts', value: workerCounts });
      await done;
    },

    async putProduct(product: ProductDto): Promise<void> {
      const tx = db.transaction('products', 'readwrite');
      const done = finished(tx);
      await putNewer(tx.objectStore('products'), product);
      await done;
    },

    async listOps(): Promise<OfflineOp[]> {
      const tx = db.transaction('ops', 'readonly');
      return (await wrap(tx.objectStore('ops').getAll())) as OfflineOp[]; // keyed by seq: already in the order they were made
    },

    async addOp(op: NewOp): Promise<OfflineOp> {
      const tx = db.transaction('ops', 'readwrite');
      const done = finished(tx);
      const ops = tx.objectStore('ops');
      const existing = (await wrap(ops.index('clientOpId').get(op.clientOpId))) as OfflineOp | undefined;
      if (existing) {
        await done;
        return existing;
      }
      const seq = (await wrap(ops.add(op))) as number;
      await done;
      return { ...op, seq };
    },

    async getOp(clientOpId: string): Promise<OfflineOp | undefined> {
      const tx = db.transaction('ops', 'readonly');
      return (await wrap(tx.objectStore('ops').index('clientOpId').get(clientOpId))) as OfflineOp | undefined;
    },

    async saveOp(op: OfflineOp): Promise<void> {
      const tx = db.transaction('ops', 'readwrite');
      const done = finished(tx);
      const ops = tx.objectStore('ops');
      // Only an op that is still queued is saved: one that was confirmed (removed) meanwhile must not come back.
      const existing = (await wrap(ops.index('clientOpId').get(op.clientOpId))) as OfflineOp | undefined;
      if (existing) await wrap(ops.put({ ...op, seq: existing.seq }));
      await done;
    },

    async confirmOp(clientOpId: string, product: ProductDto | null): Promise<void> {
      const tx = db.transaction(['ops', 'products'], 'readwrite');
      const done = finished(tx);
      const ops = tx.objectStore('ops');
      const existing = (await wrap(ops.index('clientOpId').get(clientOpId))) as OfflineOp | undefined;
      if (existing) await wrap(ops.delete(existing.seq));
      if (product) await putNewer(tx.objectStore('products'), product);
      await done;
    },

    async removeOp(clientOpId: string): Promise<void> {
      await store.confirmOp(clientOpId, null);
    },

    async tryAcquireLease(owner: string, ttlMs: number, now: number): Promise<boolean> {
      const tx = db.transaction('kv', 'readwrite');
      const done = finished(tx);
      const kv = tx.objectStore('kv');
      const current = (await wrap(kv.get('lease'))) as Lease | undefined;
      const free = !current || current.owner === owner || current.expiresAt <= now;
      if (free) await wrap(kv.put({ key: 'lease', owner, expiresAt: now + ttlMs } satisfies Lease));
      await done;
      return free;
    },

    async releaseLease(owner: string): Promise<void> {
      const tx = db.transaction('kv', 'readwrite');
      const done = finished(tx);
      const kv = tx.objectStore('kv');
      const current = (await wrap(kv.get('lease'))) as Lease | undefined;
      if (current?.owner === owner) await wrap(kv.delete('lease'));
      await done;
    },

    close(): void {
      db.close();
    },
  };
  return store;
}

/** Fallback for a browser without IndexedDB: the same behaviour, kept in memory (lost when the page closes). */
export function createMemoryStore(): OfflineStore {
  let meta: CacheMeta | null = null;
  const products = new Map<string, ProductDto>();
  let counts: WorkerCountsByProduct = {};
  let ops: OfflineOp[] = [];
  let seq = 0;
  let lease: Lease | null = null;

  const putNewerSync = (product: ProductDto): void => {
    const existing = products.get(product.id);
    if (!existing || existing.version <= product.version) products.set(product.id, product);
  };

  return {
    persistent: false,
    loadCache: () => Promise.resolve(meta ? { meta, products: [...products.values()], workerCounts: counts } : null),
    replaceCache: (next, list, workerCounts = {}) => {
      meta = next;
      counts = workerCounts;
      products.clear();
      for (const product of list) products.set(product.id, product);
      return Promise.resolve();
    },
    putProduct: (product) => {
      putNewerSync(product);
      return Promise.resolve();
    },
    listOps: () => Promise.resolve(ops.map((op) => ({ ...op }))),
    addOp: (op) => {
      const existing = ops.find((o) => o.clientOpId === op.clientOpId);
      if (existing) return Promise.resolve({ ...existing });
      seq += 1;
      const stored = { ...op, seq };
      ops.push(stored);
      return Promise.resolve({ ...stored });
    },
    getOp: (clientOpId) => {
      const found = ops.find((o) => o.clientOpId === clientOpId);
      return Promise.resolve(found ? { ...found } : undefined);
    },
    saveOp: (op) => {
      const index = ops.findIndex((o) => o.clientOpId === op.clientOpId);
      if (index >= 0) ops[index] = { ...op, seq: ops[index]!.seq };
      return Promise.resolve();
    },
    confirmOp: (clientOpId, product) => {
      ops = ops.filter((o) => o.clientOpId !== clientOpId);
      if (product) putNewerSync(product);
      return Promise.resolve();
    },
    removeOp: (clientOpId) => {
      ops = ops.filter((o) => o.clientOpId !== clientOpId);
      return Promise.resolve();
    },
    tryAcquireLease: (owner, ttlMs, now) => {
      const free = !lease || lease.owner === owner || lease.expiresAt <= now;
      if (free) lease = { key: 'lease', owner, expiresAt: now + ttlMs };
      return Promise.resolve(free);
    },
    releaseLease: (owner) => {
      if (lease?.owner === owner) lease = null;
      return Promise.resolve();
    },
    close: () => undefined,
  };
}

/** The best store this browser offers: IndexedDB, else memory (then `persistent` is false and the panel says so). */
export async function openOfflineStore(): Promise<OfflineStore> {
  try {
    if (typeof indexedDB === 'undefined') return createMemoryStore();
    return await createIdbStore();
  } catch {
    return createMemoryStore();
  }
}
