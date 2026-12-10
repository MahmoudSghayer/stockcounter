import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/api/client';
import { OfflineEngine } from '../src/offline/engine';
import type { EngineApi } from '../src/offline/engine';
import { createIdbStore, createMemoryStore } from '../src/offline/store';
import type { OfflineStore } from '../src/offline/types';
import { FakeServer, addBody, apiError, makeProduct } from './helpers/fake-offline-server';

/** Wait (without fake timers) until `check` is true: the engine works through real promises and IndexedDB tasks. */
async function until(check: () => boolean, what = 'condition'): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('the offline engine', () => {
  let factory: IDBFactory;
  const open: Array<{ store: OfflineStore; engine?: OfflineEngine }> = [];
  const p1 = makeProduct({ id: '1', quantity: 10, valueAgorot: 5000 });
  const p2 = makeProduct({ id: '2', quantity: 0 });

  beforeEach(() => {
    factory = new IDBFactory();
  });
  afterEach(async () => {
    vi.useRealTimers();
    const phones = open.splice(0);
    for (const { engine } of phones) engine?.dispose();
    for (const { store, engine } of phones) {
      await engine?.idle();
      store.close();
    }
  });

  /** One phone (or one tab): its own connection to the shared database, its own engine. */
  async function phone(server: FakeServer, userId = 'u1', db: IDBFactory = factory, api: EngineApi = server.api) {
    const store = await createIdbStore(db, 'offline-test');
    const engine = new OfflineEngine({ store, api, userId });
    open.push({ store, engine });
    await engine.start();
    return { store, engine };
  }

  const goOffline = (server: FakeServer, engine: OfflineEngine): void => {
    server.down = true;
    engine.reportReachable(false);
  };
  const comeBack = async (server: FakeServer, engine: OfflineEngine): Promise<void> => {
    server.down = false;
    await engine.checkNow();
    await until(() => engine.getSnapshot().sendingCount === 0 && !engine.getSnapshot().syncing, 'the queue to drain');
  };

  it('keeps the queue across a reload and sends it, in order, when the connection returns', async () => {
    const server = new FakeServer([p1]);
    const first = await phone(server);
    await first.engine.refreshCache();
    goOffline(server, first.engine);

    await first.engine.submitQuantity(p1, addBody('op-1', 1), { barcode: p1.primaryBarcode });
    await first.engine.submitQuantity(p1, addBody('op-2', 5), { barcode: p1.primaryBarcode });
    await first.engine.enqueueUnknown({ barcode: '7290009999990', method: 'CAMERA', amount: 3 });
    expect(first.engine.getSnapshot()).toMatchObject({ sendingCount: 2, identifyCount: 1, waitingCount: 3, online: false });

    // the page is reloaded (or the phone killed the tab): a new engine on the same database
    first.engine.dispose();
    await first.engine.idle();
    first.store.close();
    open.splice(0);
    const reloaded = await phone(server);
    const state = reloaded.engine.getSnapshot();
    expect(state.ops.map((op) => op.clientOpId).slice(0, 2)).toEqual(['op-1', 'op-2']);
    expect(state.ops.map((op) => op.kind)).toEqual(['QTY', 'QTY', 'IDENTIFY']);
    expect(state.pendingByProduct).toEqual({ '1': 6 });
    expect(reloaded.engine.lookup(p1.primaryBarcode)?.product.id).toBe('1'); // the local copy survived too

    await comeBack(server, reloaded.engine);
    expect(server.requests.map((r) => r.body.clientOpId)).toEqual(['op-1', 'op-2']);
    expect(server.quantity('1')).toBe(16);
    expect(reloaded.engine.getSnapshot()).toMatchObject({ sendingCount: 0, identifyCount: 1, errorCount: 0 }); // the unknown one waits for its name
  });

  it('counts a resent operation once: the answer was lost, the queue sends the same clientOpId again', async () => {
    const server = new FakeServer([p1]);
    const { engine } = await phone(server);
    server.loseNextResponse = true; // the server applies it, the phone never hears back

    const result = await engine.submitQuantity(p1, addBody('op-lost', 3), { barcode: p1.primaryBarcode });
    expect(result.queued).toBe(true); // the failed request became a queued count with the SAME body
    expect(server.quantity('1')).toBe(13); // the server did apply it

    await comeBack(server, engine);
    expect(server.requests.map((r) => r.body.clientOpId)).toEqual(['op-lost', 'op-lost']);
    expect(server.quantity('1')).toBe(13); // ...and the resend did not count it again
    expect(server.processed.size).toBe(1);
    expect(engine.getSnapshot().waitingCount).toBe(0);
  });

  it('sends two taps of the same clientOpId (a second tab, a retry) as one count', async () => {
    const server = new FakeServer([p1]);
    const { engine } = await phone(server);
    goOffline(server, engine);
    await engine.submitQuantity(p1, addBody('same', 4), { barcode: p1.primaryBarcode });
    await engine.submitQuantity(p1, addBody('same', 4), { barcode: p1.primaryBarcode }); // the store refuses a duplicate id
    expect(engine.getSnapshot().ops).toHaveLength(1);
    await comeBack(server, engine);
    expect(server.quantity('1')).toBe(14);
  });

  it('keeps the order when the connection drops half way, and continues from the same item', async () => {
    const server = new FakeServer([p1]);
    const { engine } = await phone(server);
    goOffline(server, engine);
    for (const id of ['a', 'b', 'c', 'd']) await engine.submitQuantity(p1, addBody(id, 1), { barcode: p1.primaryBarcode });
    server.failWith.set('c', new ApiError(0, 'NETWORK', 'Network error')); // the Wi-Fi drops again at the third item

    server.down = false;
    await engine.checkNow();
    await until(() => !engine.getSnapshot().syncing && server.requests.some((r) => r.body.clientOpId === 'c'), 'the drop');
    expect(server.requests.map((r) => r.body.clientOpId)).toEqual(['a', 'b', 'c']); // d was never overtaken
    expect(engine.getSnapshot().ops.map((op) => [op.clientOpId, op.state])).toEqual([
      ['c', 'pending'],
      ['d', 'pending'],
    ]);

    server.failWith.clear();
    await comeBack(server, engine);
    expect(server.requests.map((r) => r.body.clientOpId)).toEqual(['a', 'b', 'c', 'c', 'd']);
    expect(server.quantity('1')).toBe(14);
  });

  it('puts a new count behind the ones that are still waiting, even when the server is reachable', async () => {
    const server = new FakeServer([p1]);
    const { engine } = await phone(server);
    goOffline(server, engine);
    await engine.submitQuantity(p1, addBody('first', 2), { barcode: p1.primaryBarcode });
    server.down = false;
    engine.reportReachable(true); // back online; the first count is being sent
    const second = await engine.submitQuantity(p1, addBody('second', 1), { barcode: p1.primaryBarcode });
    expect(second.queued).toBe(true);
    await until(() => engine.getSnapshot().sendingCount === 0 && !engine.getSnapshot().syncing);
    expect(server.requests.map((r) => r.body.clientOpId)).toEqual(['first', 'second']);
  });

  it('sends straight to the server, as before, when online and nothing waits', async () => {
    const server = new FakeServer([p1]);
    const { engine } = await phone(server);
    const result = await engine.submitQuantity(p1, addBody('direct', 2), { barcode: p1.primaryBarcode });
    expect(result.queued).toBe(false);
    expect(result.queued === false && result.response.product.quantity).toBe(12);
    expect(engine.getSnapshot().ops).toHaveLength(0);
  });

  it('shows an optimistic total (last known + unconfirmed) and settles it when the server confirms', async () => {
    const server = new FakeServer([p1]);
    const { engine } = await phone(server);
    await engine.refreshCache();
    goOffline(server, engine);
    await engine.submitQuantity(p1, addBody('o1', 2), { barcode: p1.primaryBarcode });
    await engine.submitQuantity(p1, { clientOpId: 'o2', op: 'REMOVE', amount: 1, method: 'MANUAL', countedAt: '2026-12-09T09:31:00.000Z' }, { barcode: p1.primaryBarcode });
    const cached = engine.lookup(p1.primaryBarcode)!.product;
    expect(cached.quantity).toBe(10); // the copy only ever holds what the server said
    expect(engine.withPending(cached)).toMatchObject({ quantity: 11, valueAgorot: 5500 });

    await comeBack(server, engine);
    expect(engine.lookup(p1.primaryBarcode)!.product.quantity).toBe(11); // the server's answer, not a double count
    expect(engine.withPending(engine.lookup(p1.primaryBarcode)!.product).quantity).toBe(11);
  });

  it('counts a pack barcode as packs × units', async () => {
    const pack = makeProduct({
      id: '3',
      quantity: 0,
      barcodes: [
        { id: 'b3', barcode: '7290000000003', unitsPerScan: 1, label: null },
        { id: 'b3p', barcode: '7290000000010', unitsPerScan: 6, label: '6-pack' },
      ],
    });
    const server = new FakeServer([pack]);
    const { engine } = await phone(server);
    goOffline(server, engine);
    await engine.submitQuantity(
      pack,
      { clientOpId: 'pk', op: 'ADD', packs: 2, barcodeUsed: '7290000000010', method: 'CAMERA', countedAt: '2026-12-09T09:30:00.000Z' },
      { barcode: '7290000000010' },
    );
    expect(engine.getSnapshot().pendingByProduct).toEqual({ '3': 12 });
    await comeBack(server, engine);
    expect(server.quantity('3')).toBe(12);
  });

  describe('items the server refuses are kept, never lost', () => {
    it('keeps a refused item as an error, sends the others, and retries it on request', async () => {
      const server = new FakeServer([p1, p2]);
      const { engine, store } = await phone(server);
      goOffline(server, engine);
      await engine.submitQuantity(p1, addBody('ok-1', 1), { barcode: p1.primaryBarcode });
      await engine.submitQuantity(p2, addBody('bad', 1), { barcode: p2.primaryBarcode });
      await engine.submitQuantity(p1, addBody('ok-2', 1), { barcode: p1.primaryBarcode });
      server.failWith.set('bad', apiError(403, 'FORBIDDEN')); // the worker's role changed meanwhile

      await comeBack(server, engine);
      const state = engine.getSnapshot();
      expect(server.quantity('1')).toBe(12); // the items around it went through
      expect(state.errorCount).toBe(1);
      expect(state.ops).toHaveLength(1);
      expect(state.ops[0]).toMatchObject({ clientOpId: 'bad', state: 'error', error: { code: 'FORBIDDEN', status: 403 } });
      expect((await store.getOp('bad'))?.state).toBe('error'); // it is in the database, not only on screen
      expect(state.pendingByProduct).toEqual({}); // a refused count is not part of any total

      server.failWith.clear(); // the admin fixed the role
      await engine.retry('bad');
      await until(() => engine.getSnapshot().ops.length === 0);
      expect(server.quantity('2')).toBe(1);
    });

    it.each([
      ['SESSION_NOT_ACTIVE', 409],
      ['NOT_FOUND', 404],
      ['NEGATIVE_QUANTITY', 422],
      ['VALIDATION_ERROR', 400],
    ])('keeps an item refused with %s', async (code, status) => {
      const server = new FakeServer([p1]);
      const { engine } = await phone(server);
      goOffline(server, engine);
      await engine.submitQuantity(p1, addBody('x', 1), { barcode: p1.primaryBarcode });
      server.failWith.set('x', apiError(status, code));
      await comeBack(server, engine);
      expect(engine.getSnapshot().ops[0]).toMatchObject({ state: 'error', error: { code } });
    });

    it('keeps a REMOVE that would take the count below zero', async () => {
      const server = new FakeServer([p2]); // quantity 0
      const { engine } = await phone(server);
      goOffline(server, engine);
      await engine.submitQuantity(p2, { clientOpId: 'rm', op: 'REMOVE', amount: 1, method: 'MANUAL', countedAt: '2026-12-09T09:30:00.000Z' }, { barcode: p2.primaryBarcode });
      await comeBack(server, engine);
      expect(engine.getSnapshot().ops[0]).toMatchObject({ clientOpId: 'rm', state: 'error', error: { code: 'NEGATIVE_QUANTITY' } });
    });

    it('keeps everything while the session is not active, and sends it after a retry once it is', async () => {
      const server = new FakeServer([p1]);
      const { engine } = await phone(server);
      goOffline(server, engine);
      await engine.submitQuantity(p1, addBody('s1', 1), { barcode: p1.primaryBarcode });
      await engine.submitQuantity(p1, addBody('s2', 1), { barcode: p1.primaryBarcode });
      server.sessionActive = false;
      await comeBack(server, engine);
      expect(engine.getSnapshot().ops.map((o) => [o.clientOpId, o.state])).toEqual([['s1', 'error'], ['s2', 'error']]);
      expect(server.quantity('1')).toBe(10);

      server.sessionActive = true;
      await engine.retryAllErrors();
      await until(() => engine.getSnapshot().ops.length === 0);
      expect(server.quantity('1')).toBe(12);
    });

    it('does NOT turn a 401 into an error: the items wait for the next sign-in', async () => {
      const server = new FakeServer([p1]);
      const { engine } = await phone(server);
      goOffline(server, engine);
      await engine.submitQuantity(p1, addBody('u', 1), { barcode: p1.primaryBarcode });
      server.down = false;
      server.unauthenticated = true;
      await engine.checkNow();
      await engine.flush();
      expect(engine.getSnapshot().ops[0]).toMatchObject({ clientOpId: 'u', state: 'pending' });
      server.unauthenticated = false;
      await comeBack(server, engine);
      expect(server.quantity('1')).toBe(11);
    });

    it('discarding is an explicit act and the only way an item leaves without the server', async () => {
      const server = new FakeServer([p1]);
      const { engine, store } = await phone(server);
      goOffline(server, engine);
      await engine.submitQuantity(p1, addBody('gone', 1), { barcode: p1.primaryBarcode });
      await engine.discard('gone');
      expect(engine.getSnapshot().ops).toHaveLength(0);
      expect(await store.getOp('gone')).toBeUndefined();
    });
  });

  describe('unknown barcodes counted offline ("לזיהוי")', () => {
    const NEW_BARCODE = '7290000077778';

    it('are saved with their count, identified later, and the queued counts are applied', async () => {
      const server = new FakeServer([p1]);
      const { engine } = await phone(server);
      await engine.refreshCache();
      goOffline(server, engine);
      expect(engine.lookup(NEW_BARCODE)).toBeNull();
      await engine.enqueueUnknown({ barcode: NEW_BARCODE, method: 'CAMERA', format: 'ean_13', amount: 4 });
      await engine.enqueueUnknown({ barcode: NEW_BARCODE, method: 'MANUAL', amount: 2 });
      expect(engine.getSnapshot()).toMatchObject({ identifyCount: 2, sendingCount: 0, waitingCount: 2 });

      // back online: nothing is sent for them yet: they need a name, a price and a unit
      await comeBack(server, engine);
      expect(server.requests).toHaveLength(0);
      expect(engine.getSnapshot().identifyCount).toBe(2);

      // the worker creates the product (the unknown-product flow), and its queued counts go out
      const created = makeProduct({ id: '9', primaryBarcode: NEW_BARCODE, name: 'Cola 1.5L' });
      server.products.set('9', created);
      const turned = await engine.resolveIdentify(NEW_BARCODE, { product: created, unitsPerScan: 1, matchedBarcode: NEW_BARCODE });
      expect(turned).toBe(2);
      await until(() => engine.getSnapshot().waitingCount === 0 && !engine.getSnapshot().syncing);
      expect(server.quantity('9')).toBe(6);
      expect(server.requests.map((r) => [r.productId, r.body.op === 'ADD' ? r.body.amount : null])).toEqual([['9', 4], ['9', 2]]);
      expect(server.requests.every((r) => r.body.op === 'ADD' && r.body.countedAt !== undefined)).toBe(true); // each keeps the time it was scanned
    });

    it('resolve themselves when another phone already created the product (the fresh copy knows it)', async () => {
      const server = new FakeServer([p1]);
      const { engine } = await phone(server);
      await engine.refreshCache();
      goOffline(server, engine);
      await engine.enqueueUnknown({ barcode: NEW_BARCODE, method: 'CAMERA', amount: 3 });

      server.products.set('9', makeProduct({ id: '9', primaryBarcode: NEW_BARCODE, quantity: 7 })); // created by someone else
      await comeBack(server, engine);
      await until(() => engine.getSnapshot().waitingCount === 0 && engine.getSnapshot().identifyCount === 0, 'auto-identify');
      expect(server.quantity('9')).toBe(10);
    });

    it('count packs when the barcode turns out to be a linked pack', async () => {
      const server = new FakeServer([p1]);
      const { engine } = await phone(server);
      await engine.refreshCache();
      goOffline(server, engine);
      await engine.enqueueUnknown({ barcode: NEW_BARCODE, method: 'CAMERA', amount: 2 });
      const withPack = makeProduct({
        id: '5',
        barcodes: [
          { id: 'x', barcode: '7290000000005', unitsPerScan: 1, label: null },
          { id: 'y', barcode: NEW_BARCODE, unitsPerScan: 6, label: 'pack' },
        ],
      });
      server.products.set('5', withPack);
      await engine.resolveIdentify(NEW_BARCODE, { product: withPack, unitsPerScan: 6, matchedBarcode: NEW_BARCODE });
      await comeBack(server, engine);
      expect(server.quantity('5')).toBe(12);
    });
  });

  describe('two phones', () => {
    it('both add to the same product offline: the total is correct after both sync (any order, same time)', async () => {
      const server = new FakeServer([p1]);
      const a = await phone(server, 'worker-a', new IDBFactory()); // two phones: two databases
      const b = await phone(server, 'worker-b', new IDBFactory());
      goOffline(server, a.engine);
      b.engine.reportReachable(false);
      for (const [id, n] of [['a1', 5], ['a2', 1]] as const) await a.engine.submitQuantity(p1, addBody(id, n), { barcode: p1.primaryBarcode });
      await b.engine.submitQuantity(p1, addBody('b1', 7), { barcode: p1.primaryBarcode });
      await b.engine.submitQuantity(p1, { clientOpId: 'b2', op: 'REMOVE', amount: 2, method: 'MANUAL', countedAt: '2026-12-09T09:32:00.000Z' }, { barcode: p1.primaryBarcode });

      server.down = false;
      await Promise.all([a.engine.checkNow(), b.engine.checkNow()]);
      await until(
        () =>
          a.engine.getSnapshot().waitingCount === 0 &&
          b.engine.getSnapshot().waitingCount === 0 &&
          !a.engine.getSnapshot().syncing &&
          !b.engine.getSnapshot().syncing,
      );
      expect(server.quantity('1')).toBe(10 + 5 + 1 + 7 - 2);
      expect(server.processed.size).toBe(4);
    });

    it("keeps each worker's queue apart: one user's counts are never sent as another's", async () => {
      const server = new FakeServer([p1]);
      const a = await phone(server, 'worker-a');
      goOffline(server, a.engine);
      await a.engine.submitQuantity(p1, addBody('mine', 3), { barcode: p1.primaryBarcode });
      a.engine.dispose();
      const other = await phone(server, 'worker-b'); // somebody else signs in on the same phone
      expect(other.engine.getSnapshot().ops).toHaveLength(0);
      server.down = false;
      await other.engine.checkNow();
      await other.engine.flush();
      expect(server.requests).toHaveLength(0);
      expect(await other.store.getOp('mine')).toBeDefined(); // still safe in the queue
    });
  });

  describe('one sender at a time', () => {
    it('two tabs of one phone flush at the same moment: every item is sent once', async () => {
      const server = new FakeServer([p1]);
      const tab1 = await phone(server);
      const tab2 = await phone(server);
      goOffline(server, tab1.engine);
      for (const id of ['t1', 't2', 't3']) await tab1.engine.submitQuantity(p1, addBody(id, 1), { barcode: p1.primaryBarcode });
      server.down = false;
      tab1.engine.reportReachable(true);
      tab2.engine.reportReachable(true);
      await Promise.all([tab1.engine.flush(), tab2.engine.flush()]);
      await until(() => server.processed.size === 3);
      await until(() => tab1.engine.getSnapshot().waitingCount === 0 && !tab1.engine.getSnapshot().syncing);
      expect(server.requests.map((r) => r.body.clientOpId)).toEqual(['t1', 't2', 't3']); // not six
      expect(server.quantity('1')).toBe(13);
    });

    it('sends again an item a dead tab left "sending" (the server recognises its clientOpId)', async () => {
      const server = new FakeServer([p1]);
      const { engine, store } = await phone(server);
      await store.addOp({
        kind: 'QTY',
        clientOpId: 'stale',
        userId: 'u1',
        countSessionId: 'sess-1',
        countedAt: '2026-12-09T09:00:00.000Z',
        state: 'sending',
        sendingAt: Date.now() - 10 * 60_000,
        attempts: 1,
        productId: '1',
        productName: 'Product 1',
        barcode: p1.primaryBarcode,
        delta: 2,
        body: addBody('stale', 2),
      });
      await engine.flush();
      await until(() => engine.getSnapshot().ops.length === 0);
      expect(server.quantity('1')).toBe(12);
    });

    it('works with the in-memory fallback store too', async () => {
      const server = new FakeServer([p1]);
      const store = createMemoryStore();
      const engine = new OfflineEngine({ store, api: server.api, userId: 'u1' });
      open.push({ store, engine });
      await engine.start();
      expect(engine.getSnapshot().persistent).toBe(false);
      goOffline(server, engine);
      await engine.submitQuantity(p1, addBody('m', 2), { barcode: p1.primaryBarcode });
      await comeBack(server, engine);
      expect(server.quantity('1')).toBe(12);
    });
  });

  describe('connection', () => {
    it('retries by itself with a growing wait while offline, and sends as soon as the server answers', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const server = new FakeServer([p1]);
      const { engine } = await phone(server);
      goOffline(server, engine);
      await engine.submitQuantity(p1, addBody('r1', 1), { barcode: p1.primaryBarcode });
      await vi.advanceTimersByTimeAsync(2_000); // first probe: still down
      await vi.advanceTimersByTimeAsync(4_000); // second probe: still down
      expect(server.requests).toHaveLength(0);
      expect(engine.getSnapshot().online).toBe(false);

      server.down = false;
      await vi.advanceTimersByTimeAsync(8_000); // the next probe finds the server and the queue goes out
      await until(() => server.processed.size === 1 && engine.getSnapshot().waitingCount === 0);
      expect(server.quantity('1')).toBe(11);
      expect(engine.getSnapshot().online).toBe(true);
    });

    it('follows the browser: offline event → offline, online event → checks and sends', async () => {
      const server = new FakeServer([p1]);
      const { engine } = await phone(server);
      engine.setBrowserOnline(false);
      expect(engine.getSnapshot().online).toBe(false);
      await engine.submitQuantity(p1, addBody('w', 1), { barcode: p1.primaryBarcode });
      expect(server.requests).toHaveLength(0); // nothing is even attempted while the browser says offline
      engine.setBrowserOnline(true);
      await until(() => server.processed.size === 1);
      expect(engine.getSnapshot().online).toBe(true);
    });
  });

  describe('the local copy', () => {
    it('resolves a barcode in any GS1 form, and never goes back to an older version', async () => {
      const upc = makeProduct({ id: '7', primaryBarcode: '0036000291452', version: 3, quantity: 5 });
      const server = new FakeServer([upc]);
      const { engine } = await phone(server);
      await engine.refreshCache();
      expect(engine.lookup('036000291452')?.product.id).toBe('7'); // scanned as the 12-digit UPC-A
      expect(engine.lookup('0036000291452')?.unitsPerScan).toBe(1);
      expect(engine.lookup('7290000000000')).toBeNull();

      engine.patchProduct({ ...upc, version: 5, quantity: 9 });
      engine.patchProduct({ ...upc, version: 4, quantity: 7 }); // a late, older event
      expect(engine.lookup('036000291452')?.product).toMatchObject({ version: 5, quantity: 9 });
    });

    it('keeps the old copy when the refresh fails, and drops it when no session is active', async () => {
      const server = new FakeServer([p1]);
      const { engine } = await phone(server);
      await engine.refreshCache();
      server.down = true;
      await engine.refreshCache();
      expect(engine.lookup(p1.primaryBarcode)).not.toBeNull();

      server.down = false;
      engine.reportReachable(true);
      await engine.idle();
      server.activeSessionId = null;
      server.products.clear();
      await engine.refreshCache();
      expect(engine.hasCache()).toBe(false);
      expect(engine.lookup(p1.primaryBarcode)).toBeNull();
    });
  });
  it("keeps every worker's counts in the phone copy across a reload, and adds this user's own confirmed counts to it", async () => {
    const server = new FakeServer([p1]);
    server.workerCounts = { '1': [{ userId: 'u2', name: 'Dana', quantity: 24, lastAt: '2026-12-09T09:00:00.000Z' }, { userId: 'u1', name: 'Me', quantity: 6, lastAt: '2026-12-09T09:00:00.000Z' }] };
    const first = await phone(server);
    expect(first.engine.workerCountsOf('1')).toEqual([]); // nothing before the first copy
    await first.engine.refreshCache();
    expect(first.engine.workerCountsOf('1').map((w) => [w.name, w.quantity])).toEqual([['Dana', 24], ['Me', 6]]);
    expect(first.engine.workerCountsOf('2')).toEqual([]);

    // an online count of mine is part of "yours so far" at once (nothing to refresh before going offline)
    const result = await first.engine.submitQuantity(p1, addBody('op-1', 2), { barcode: p1.primaryBarcode });
    expect(result.queued).toBe(false);
    expect(first.engine.workerCountsOf('1').find((w) => w.userId === 'u1')?.quantity).toBe(8);
    expect(first.engine.workerCountsOf('1').find((w) => w.userId === 'u2')?.quantity).toBe(24);

    // the page is reloaded while there is no connection: the sums come back from the store (as of the last full copy)
    first.engine.dispose();
    await first.engine.idle();
    first.store.close();
    open.splice(0);
    goOffline(server, (await phone(server)).engine);
    const reloaded = open[open.length - 1]!.engine!;
    expect(reloaded.workerCountsOf('1').map((w) => [w.name, w.quantity])).toEqual([['Dana', 24], ['Me', 6]]);
  });

  it('a copy without sums (an older server, or made before this feature) answers an empty list', async () => {
    const server = new FakeServer([p1]);
    const { engine } = await phone(server);
    await engine.refreshCache();
    expect(engine.workerCountsOf('1')).toEqual([]);
    const memory = createMemoryStore();
    await memory.replaceCache({ countSessionId: 'sess-1', savedAt: 'x' }, [p1]);
    expect(await memory.loadCache()).toMatchObject({ workerCounts: {} });
  });

});
