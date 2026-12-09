import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listMigrationNames } from '../src/db/migrate.js';
import { toDbDateTime } from '../src/db/time.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUser, postQuantity, setupInventory } from './helpers/fixtures.js';

const DB_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+00:00$/;

describe('database setup', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('applies WAL, busy_timeout=5000 and foreign_keys=ON on the Prisma connection', async () => {
    const [journal] = await t.prisma.$queryRawUnsafe<{ journal_mode: string }[]>('PRAGMA journal_mode');
    expect(journal?.journal_mode).toBe('wal');
    const [timeout] = await t.prisma.$queryRawUnsafe<{ timeout: number | bigint }[]>('PRAGMA busy_timeout');
    expect(Number(timeout?.timeout)).toBe(5000);
    const [fk] = await t.prisma.$queryRawUnsafe<{ foreign_keys: number | bigint }[]>('PRAGMA foreign_keys');
    expect(Number(fk?.foreign_keys)).toBe(1);
  });

  it('enforces foreign keys (RESTRICT): a product cannot reference a missing session or user', async () => {
    const { user } = await createUser(t);
    await expect(
      t.prisma.product.create({
        data: { countSessionId: 'nope', primaryBarcode: '1', name: 'x', createdById: user.id, updatedById: user.id },
      }),
    ).rejects.toBeTruthy();
    const session = await createCountSession(t, user.id);
    await createProduct(t, { countSessionId: session.id, userId: user.id });
    await expect(t.prisma.user.delete({ where: { id: user.id } })).rejects.toBeTruthy();
  });

  it('allows only one ACTIVE CountSession (partial unique index), any number of others', async () => {
    const { user } = await createUser(t);
    await t.prisma.countSession.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED' } });
    await t.prisma.countSession.create({ data: { name: 'one', status: 'ACTIVE', createdById: user.id } });
    await expect(t.prisma.countSession.create({ data: { name: 'two', status: 'ACTIVE', createdById: user.id } })).rejects.toBeTruthy();
    await t.prisma.countSession.create({ data: { name: 'done 1', status: 'COMPLETED', createdById: user.id } });
    await t.prisma.countSession.create({ data: { name: 'done 2', status: 'COMPLETED', createdById: user.id } });
    await t.prisma.countSession.create({ data: { name: 'old', status: 'ARCHIVED', createdById: user.id } });
    expect(await t.prisma.countSession.count({ where: { status: 'ACTIVE' } })).toBe(1);
  });

  it('enforces one barcode -> one product inside a session (unique index)', async () => {
    const { user } = await createUser(t);
    const session = await createCountSession(t, user.id);
    const product = await createProduct(t, { countSessionId: session.id, userId: user.id, barcode: '7290900000011' });
    await expect(
      t.prisma.productBarcode.create({ data: { countSessionId: session.id, productId: product.id, barcode: '7290900000011', unitsPerScan: 6 } }),
    ).rejects.toBeTruthy();
  });

  it('has every migration folder in order, and the integrity objects survive every migration after them', async () => {
    const names = listMigrationNames();
    expect(names.length).toBeGreaterThanOrEqual(3);
    expect(names).toEqual([...names].sort());
    expect(names[0]).toMatch(/_init$/);
    expect(names[1]).toMatch(/_integrity_triggers$/);
    // A later migration that redefines (DROP + CREATE) a guarded table would silently drop these.
    const objects = await t.prisma.$queryRawUnsafe<{ name: string }[]>(
      "SELECT name FROM sqlite_master WHERE name IN ('AuditEvent_block_update', 'AuditEvent_block_delete', 'CountSession_single_active') ORDER BY name",
    );
    expect(objects.map((o) => o.name)).toEqual(['AuditEvent_block_delete', 'AuditEvent_block_update', 'CountSession_single_active']);
  });
});

describe('DateTime storage format (documented in docs/WAVE1-HANDOFF.md)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('stores Prisma DateTime values as ISO-8601 TEXT in UTC with a +00:00 offset', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 1 });
    await postQuantity(agent, product.id, { op: 'ADD', amount: 1 });
    const db = new Database(t.dbFile, { readonly: true });
    try {
      for (const [table, column] of [
        ['User', 'createdAt'],
        ['AuthSession', 'expiresAt'],
        ['AuditEvent', 'createdAt'],
        ['Product', 'createdAt'],
        ['CountSession', 'startedAt'],
      ] as const) {
        const row = db.prepare(`SELECT "${column}" AS value, typeof("${column}") AS type FROM "${table}" LIMIT 1`).get() as { value: string; type: string };
        expect(row.type, `${table}.${column}`).toBe('text');
        expect(row.value, `${table}.${column}`).toMatch(DB_ISO);
      }
    } finally {
      db.close();
    }
  });

  it('writes the same format from RAW SQL updates (quantity operations), so formats never mix', async () => {
    const { agent, product } = await setupInventory(t, { quantity: 1 });
    t.clock.advance(5_000);
    await postQuantity(agent, product.id, { op: 'ADD', amount: 1 });
    const db = new Database(t.dbFile, { readonly: true });
    try {
      const row = db.prepare('SELECT "updatedAt" AS value FROM "Product" WHERE id = ?').get(product.id) as { value: string };
      expect(row.value).toMatch(DB_ISO);
      expect(row.value).toBe(toDbDateTime(new Date(row.value)));
    } finally {
      db.close();
    }
    expect(toDbDateTime(new Date('2026-12-06T21:51:11.135Z'))).toBe('2026-12-06T21:51:11.135+00:00');
  });

  it('supports raw SQL time buckets: strftime / unixepoch work on the stored text', async () => {
    const { user } = await createUser(t);
    const session = await createCountSession(t, user.id);
    const product = await createProduct(t, { countSessionId: session.id, userId: user.id });
    // three events at known UTC instants
    const instants = ['2026-03-01T09:15:00.000Z', '2026-03-01T09:45:00.000Z', '2026-03-01T10:05:00.000Z'];
    for (const iso of instants) {
      await t.prisma.auditEvent.create({
        data: {
          operationId: `bucket-${iso}`,
          createdAt: new Date(iso),
          userId: user.id,
          username: user.username,
          displayName: user.displayName,
          countSessionId: session.id,
          productId: product.id,
          action: 'QTY_ADD',
          qtyDelta: 1,
        },
      });
    }
    const hourly = await t.prisma.$queryRaw<{ bucket: string; n: bigint }[]>`
      SELECT strftime('%Y-%m-%d %H:00', "createdAt") AS bucket, COUNT(*) AS n
      FROM "AuditEvent" WHERE "operationId" LIKE 'bucket-%' GROUP BY bucket ORDER BY bucket`;
    expect(hourly.map((r) => [r.bucket, Number(r.n)])).toEqual([
      ['2026-03-01 09:00', 2],
      ['2026-03-01 10:00', 1],
    ]);
    const epoch = await t.prisma.$queryRaw<{ s: bigint }[]>`
      SELECT unixepoch("createdAt") AS s FROM "AuditEvent" WHERE "operationId" = ${`bucket-${instants[0]}`}`;
    expect(Number(epoch[0]?.s)).toBe(Date.parse(instants[0]!) / 1000);
    // range filters on the text format
    const inRange = await t.prisma.$queryRaw<{ n: bigint }[]>`
      SELECT COUNT(*) AS n FROM "AuditEvent"
      WHERE "operationId" LIKE 'bucket-%' AND unixepoch("createdAt") >= unixepoch(${'2026-03-01T09:30:00.000+00:00'})`;
    expect(Number(inRange[0]?.n)).toBe(2);
  });
});
