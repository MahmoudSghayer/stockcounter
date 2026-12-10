import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OfflineEngine, oppositeBody } from '../src/offline/engine';
import { createMemoryStore } from '../src/offline/store';
import { FakeServer, addBody, makeProduct } from './helpers/fake-offline-server';

const UNIT = '5901234123457';
const PACK = '5901234123464';

/**
 * UNDO of the last count, in the offline engine:
 *  - the count never left the phone (still in the queue, never tried): it is removed, nothing reaches the server;
 *  - it was sent (or may have been): the exact OPPOSITE count, with a new clientOpId and `undoOf`, goes the normal way.
 */
describe('undo in the offline engine', () => {
  let server: FakeServer;
  let engine: OfflineEngine;

  const beer = () =>
    makeProduct({
      id: '1',
      name: 'Beer 330ml',
      quantity: 12,
      valueAgorot: 6000,
      primaryBarcode: UNIT,
      barcodes: [
        { id: 'b1', barcode: UNIT, unitsPerScan: 1, label: null },
        { id: 'b2', barcode: PACK, unitsPerScan: 6, label: '6-pack' },
      ],
    });

  beforeEach(async () => {
    server = new FakeServer([beer()]);
    engine = new OfflineEngine({ store: createMemoryStore(), api: server.api, userId: 'u1' });
    await engine.start();
    await engine.refreshCache();
  });
  afterEach(async () => {
    engine.dispose();
    await engine.idle();
  });

  const goOffline = (): void => {
    server.down = true;
    engine.reportReachable(false);
  };
  const comeBack = async (): Promise<void> => {
    server.down = false;
    await engine.checkNow();
    await engine.flush();
    await engine.idle();
  };
  const product = () => engine.lookup(UNIT)!.product;

  it('offline, never sent: the count is removed from the queue and nothing reaches the server', async () => {
    goOffline();
    const body = addBody('op-orig-0001', 2);
    const queued = await engine.submitQuantity(product(), body, { barcode: UNIT });
    expect(queued).toMatchObject({ queued: true, qtyDelta: 2 });
    expect(engine.getSnapshot().pendingByProduct).toEqual({ '1': 2 });

    const undone = await engine.undoQuantity(product(), body, { barcode: UNIT });
    expect(undone).toEqual({ kind: 'removed', qtyDelta: -2 });
    expect(engine.getSnapshot().ops).toHaveLength(0);
    expect(engine.getSnapshot().pendingByProduct).toEqual({});

    await comeBack();
    expect(server.requests).toHaveLength(0);
    expect(server.quantity('1')).toBe(12);
  });

  it('online: sends the exact opposite with a NEW clientOpId and undoOf = the first one', async () => {
    const body = addBody('op-orig-0002', 3);
    const sent = await engine.submitQuantity(product(), body, { barcode: UNIT });
    expect(sent.queued).toBe(false);
    expect(server.quantity('1')).toBe(15);

    const undone = await engine.undoQuantity(product(), body, { barcode: UNIT });
    expect(undone.kind).toBe('reversed');
    expect(server.quantity('1')).toBe(12);
    const [first, second] = server.requests;
    expect(second?.body).toMatchObject({ op: 'REMOVE', amount: 3, undoOf: 'op-orig-0002' });
    expect(second?.body.clientOpId).not.toBe(first?.body.clientOpId);
    expect(first?.body).not.toHaveProperty('undoOf');
  });

  it('a REMOVE is undone by an ADD of the same amount', async () => {
    const body = { ...addBody('op-orig-0003', 4), op: 'REMOVE' as const };
    await engine.submitQuantity(product(), body, { barcode: UNIT });
    expect(server.quantity('1')).toBe(8);
    await engine.undoQuantity(product(), body, { barcode: UNIT });
    expect(server.requests[1]?.body).toMatchObject({ op: 'ADD', amount: 4, undoOf: 'op-orig-0003' });
    expect(server.quantity('1')).toBe(12);
  });

  it('offline after it was sent: the opposite count is queued and goes out when the connection is back', async () => {
    const body = addBody('op-orig-0004', 2);
    await engine.submitQuantity(product(), body, { barcode: UNIT });
    expect(server.quantity('1')).toBe(14);

    goOffline();
    const undone = await engine.undoQuantity(product(), body, { barcode: UNIT });
    expect(undone).toMatchObject({ kind: 'reversed', result: { queued: true, qtyDelta: -2 } });
    expect(engine.getSnapshot().ops).toHaveLength(1);
    expect(engine.getSnapshot().ops[0]).toMatchObject({ kind: 'QTY', delta: -2, body: { op: 'REMOVE', amount: 2, undoOf: 'op-orig-0004' } });
    expect(server.quantity('1')).toBe(14); // not sent yet

    await comeBack();
    expect(server.quantity('1')).toBe(12);
    expect(engine.getSnapshot().ops).toHaveLength(0);
  });

  it('a count whose answer was lost (it may have been applied) is NOT just dropped: the opposite is queued behind it, net zero', async () => {
    server.loseNextResponse = true;
    const body = addBody('op-orig-0005', 5);
    const result = await engine.submitQuantity(product(), body, { barcode: UNIT });
    expect(result.queued).toBe(true);
    expect(server.quantity('1')).toBe(17); // the server DID apply it
    expect(engine.getSnapshot().ops[0]).toMatchObject({ maybeSent: true });

    const undone = await engine.undoQuantity(product(), body, { barcode: UNIT });
    expect(undone.kind).toBe('reversed');
    expect(engine.getSnapshot().ops).toHaveLength(2);

    await comeBack();
    expect(server.quantity('1')).toBe(12); // original replayed (counted once), then the opposite
    expect(server.requests.map((r) => r.body.op)).toEqual(['ADD', 'ADD', 'REMOVE']);
    expect(engine.getSnapshot().ops).toHaveLength(0);
  });
});

describe('oppositeBody', () => {
  it('flips ADD/REMOVE, keeps the units, drops the reason and the old countedAt, and points at the original', () => {
    const now = new Date('2026-12-10T10:00:00.000Z');
    const original = { clientOpId: 'orig-id-0001', op: 'ADD', amount: 7, method: 'CAMERA', reason: 'recount', countedAt: '2026-12-10T09:00:00.000Z' } as const;
    const opposite = oppositeBody(original, now);
    expect(opposite).toMatchObject({ op: 'REMOVE', amount: 7, method: 'CAMERA', countedAt: now.toISOString(), undoOf: 'orig-id-0001' });
    expect(opposite.clientOpId).not.toBe('orig-id-0001');
    expect(opposite).not.toHaveProperty('reason');
  });

  it('a pack count repeats the packs and the pack barcode (never an amount)', () => {
    const opposite = oppositeBody({ clientOpId: 'orig-id-0002', op: 'ADD', packs: 2, barcodeUsed: PACK, method: 'MANUAL' }, new Date());
    expect(opposite).toMatchObject({ op: 'REMOVE', packs: 2, barcodeUsed: PACK, undoOf: 'orig-id-0002' });
    expect(opposite).not.toHaveProperty('amount');
  });

  it('SET and CORRECT cannot be reversed', () => {
    expect(() => oppositeBody({ clientOpId: 'orig-id-0003', op: 'SET', quantity: 5, expectedVersion: 1, method: 'MANUAL' }, new Date())).toThrow();
  });
});

describe('search by name in the phone copy (any script)', () => {
  let engine: OfflineEngine;
  const names = ['Rambo chips', 'ראמבו וופל', 'رامبو شيبس', 'Beer 330ml', 'Ramen noodles'];

  beforeEach(async () => {
    const server = new FakeServer(names.map((name, i) => makeProduct({ id: String(i + 1), name, quantity: i, primaryBarcode: i === 3 ? UNIT : `72900000${i}0000`.slice(0, 13) })));
    engine = new OfflineEngine({ store: createMemoryStore(), api: server.api, userId: 'u1' });
    await engine.start();
    await engine.refreshCache();
  });
  afterEach(async () => {
    engine.dispose();
    await engine.idle();
  });

  const found = (text: string): string[] => engine.searchActive(text).map((p) => p.name);

  it('rambo = ראמבו = رامبو: every spelling finds the products of the other scripts, the same spelling first', () => {
    for (const typed of ['rambo', 'ראמבו', 'رامبو']) {
      expect(new Set(found(typed)), typed).toEqual(new Set(['Rambo chips', 'ראמבו וופל', 'رامبو شيبس']));
    }
    expect(found('rambo')[0]).toBe('Rambo chips');
    expect(found('ראמבו')[0]).toBe('ראמבו וופל');
    expect(found('رامبو')[0]).toBe('رامبو شيبس');
  });

  it('a part of a name, several words, and digits of a barcode', () => {
    expect(found('beer')).toEqual(['Beer 330ml']);
    expect(found('330 beer')).toEqual(['Beer 330ml']);
    // "ram" is the start of two Latin words, and by sound (rm…) also the start of Rambo in Hebrew and Arabic: spelling matches come first
    expect(found('ram').slice(0, 2).sort()).toEqual(['Ramen noodles', 'Rambo chips'].sort());
    expect(found('ram')).toHaveLength(4);
    expect(found('59012341')).toEqual(['Beer 330ml']);
  });

  it('nothing for a name that is not there, or for empty text', () => {
    expect(found('zzzz')).toEqual([]);
    expect(found('')).toEqual([]);
    expect(found('   ')).toEqual([]);
  });
});
