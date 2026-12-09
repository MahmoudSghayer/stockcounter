/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backupsDir, compareMigrations, restoreProblem } from '../src/modules/backup/files.js';
import { selectBackupsToPrune } from '../src/modules/backup/retention.js';
import { createBackup, runScheduledBackupIfDue } from '../src/modules/backup/service.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createCountSession, createProduct, createUserAndLogin, postQuantity, setupInventory } from './helpers/fixtures.js';
import { TEST_TMP_DIR } from './helpers/paths.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition');
    await sleep(2);
  }
}

interface Fixture {
  t: TestApp;
  dataDir: string;
  dir: string;
}

async function makeApp(): Promise<Fixture> {
  const dataDir = mkdtempSync(join(TEST_TMP_DIR, 'data-'));
  const t = await createTestApp({ config: { dataDir } });
  return { t, dataDir, dir: backupsDir(dataDir) };
}

async function dispose(f: Fixture): Promise<void> {
  await f.t.close();
  rmSync(f.dataDir, { recursive: true, force: true });
}

function readDb<T>(file: string, fn: (db: Database.Database) => T): T {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe('retention rule (pure)', () => {
  const day = (n: number, hour = 12) => new Date(Date.UTC(2026, 11, n, hour, 0, 0));
  const auto = (file: string, createdAt: Date, integrityOk: boolean | null = true) => ({ file, kind: 'AUTO', integrityOk, createdAt });

  it('keeps the newest keepLast automatic backups plus the newest of each of the last keepDaily days', () => {
    const records = [
      auto('a-d5-18', day(5, 18)),
      auto('a-d5-12', day(5, 12)),
      auto('a-d5-06', day(5, 6)),
      auto('a-d4-18', day(4, 18)),
      auto('a-d4-06', day(4, 6)),
      auto('a-d3-18', day(3, 18)),
      auto('a-d2-18', day(2, 18)),
    ];
    const doomed = selectBackupsToPrune(records, { keepLast: 2, keepDaily: 3, timeZone: 'UTC' });
    // newest 2 = d5-18, d5-12; dailies of the 3 latest days = d5-18, d4-18, d3-18; everything else goes
    expect(new Set(doomed)).toEqual(new Set(['a-d5-06', 'a-d4-06', 'a-d2-18']));
  });

  it('never prunes manual backups, keeps 10 pre-restore backups and the newest 5 failed ones', () => {
    const manual = Array.from({ length: 3 }, (_, i) => ({ file: `m${i}`, kind: 'MANUAL', integrityOk: true, createdAt: day(1 + i) }));
    const pre = Array.from({ length: 12 }, (_, i) => ({ file: `p${i}`, kind: 'PRE_RESTORE', integrityOk: true, createdAt: new Date(Date.UTC(2026, 11, 1, i)) }));
    const failed = Array.from({ length: 7 }, (_, i) => auto(`f${i}`, new Date(Date.UTC(2026, 11, 1, i)), false));
    const doomed = selectBackupsToPrune([...manual, ...pre, ...failed], { keepLast: 1, keepDaily: 0, timeZone: 'UTC' });
    expect(doomed.filter((f) => f.startsWith('m'))).toEqual([]);
    expect(new Set(doomed.filter((f) => f.startsWith('p')))).toEqual(new Set(['p0', 'p1']));
    expect(new Set(doomed.filter((f) => f.startsWith('f')))).toEqual(new Set(['f0', 'f1']));
  });

  it('uses the business time zone for the day buckets', () => {
    // 23:30 UTC on Dec 4 is already Dec 5 in Jerusalem (UTC+2): the two backups share a Jerusalem day.
    const records = [auto('late', new Date(Date.UTC(2026, 11, 4, 23, 30))), auto('early', new Date(Date.UTC(2026, 11, 5, 1, 0)))];
    expect(selectBackupsToPrune(records, { keepLast: 0, keepDaily: 5, timeZone: 'Asia/Jerusalem' })).toEqual(['late']);
    expect(selectBackupsToPrune(records, { keepLast: 0, keepDaily: 5, timeZone: 'UTC' })).toEqual([]);
  });

  it('compares migrations and refuses files from a newer app', () => {
    expect(compareMigrations(null, ['a', 'b'])).toEqual({ applied: 2, known: 2, pending: [], unknown: [] });
    const newer = compareMigrations(['a', 'zzz'], ['a', 'b']);
    expect(newer).toMatchObject({ pending: ['b'], unknown: ['zzz'] });
    const inspection = {
      integrity: { ok: true, messages: ['ok'] },
      recognised: true,
      counts: { users: 0, countSessions: 0, products: 0, auditEvents: 0 },
      newestAuditEventAt: null,
      migrationsApplied: ['a', 'zzz'],
    };
    expect(restoreProblem(inspection, newer)).toMatch(/newer version/);
    expect(restoreProblem({ ...inspection, recognised: false }, compareMigrations(null, []))).toMatch(/not a StockCounter database/);
  });
});

describe('manual backups over HTTP', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeApp();
  });
  afterAll(() => dispose(f));

  it('is admin-only', async () => {
    const { agent } = await createUserAndLogin(f.t, { role: 'COUNTER' });
    expect((await agent.get('/api/backup')).status).toBe(403);
    expect((await agent.post('/api/backup').send({})).status).toBe(403);
    expect((await f.t.agent().get('/api/backup')).status).toBe(401);
  });

  it('takes a consistent copy in DATA_DIR/backups, checks it, records it and audits it', async () => {
    const { agent, user } = await setupInventory(f.t, { quantity: 10 });
    const res = await agent.post('/api/backup').send({ note: 'before the count' });
    expect(res.status).toBe(201);
    const { backup } = res.body;
    expect(backup).toMatchObject({ kind: 'MANUAL', integrityOk: true, note: 'before the count', createdByName: user.displayName });
    expect(backup.file).toMatch(/^stock-\d{8}-\d{6}(-\d+)?\.db$/);
    expect(backup.sizeBytes).toBeGreaterThan(0);
    expect(existsSync(join(f.dir, backup.file))).toBe(true);
    // a backup is ONE self-contained file: no half-written leftovers and no -wal / -shm files next to it
    expect(readdirSync(f.dir).filter((n) => /\.partial|-wal$|-shm$/.test(n))).toEqual([]);
    expect(readDb(join(f.dir, backup.file), (db) => db.pragma('journal_mode', { simple: true }))).toBe('delete');
    expect(readdirSync(f.dir).filter((n) => /\.partial|-wal$|-shm$/.test(n))).toEqual([]);

    // the copy really contains the data and is a healthy database
    expect(readDb(join(f.dir, backup.file), (db) => db.pragma('integrity_check'))).toEqual([{ integrity_check: 'ok' }]);
    expect(readDb(join(f.dir, backup.file), (db) => (db.prepare('SELECT COUNT(*) AS c FROM Product').get() as { c: number }).c)).toBe(1);

    const record = await f.t.prisma.backupRecord.findUniqueOrThrow({ where: { file: backup.file } });
    expect(record).toMatchObject({ kind: 'MANUAL', integrityOk: true, createdById: user.id, sizeBytes: backup.sizeBytes });
    const events = await f.t.prisma.auditEvent.findMany({ where: { action: 'BACKUP_CREATE' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ userId: user.id, countSessionId: null });
    expect(JSON.parse(events[0]!.newValue!)).toMatchObject({ file: backup.file, kind: 'MANUAL', integrityOk: true });

    const list = await agent.get('/api/backup');
    expect(list.status).toBe(200);
    expect(list.body.items.map((i: { file: string }) => i.file)).toContain(backup.file);
    expect(list.body.status).toMatchObject({ enabled: true, intervalHours: 2, keepLast: 48, keepDaily: 30, running: false, maintenance: false });
    expect(list.body.status.backupsDir).toBe(f.dir);
    expect(list.body.status.totalSizeBytes).toBeGreaterThan(0);
  });

  it('lists a .db file that was dropped into the folder as UNTRACKED and inspects backups', async () => {
    const { agent } = await createUserAndLogin(f.t);
    const first = (await agent.get('/api/backup')).body.items[0] as { file: string };
    const inspect = await agent.get(`/api/backup/${first.file}/inspect`);
    expect(inspect.status).toBe(200);
    expect(inspect.body).toMatchObject({ integrityOk: true, recognised: true, restorable: true, problem: null });
    expect(inspect.body.counts.products).toBe(1);

    writeFileSync(join(f.dir, 'stock-20200101-000000.db'), 'not a database');
    const list = await agent.get('/api/backup');
    const untracked = list.body.items.find((i: { file: string }) => i.file === 'stock-20200101-000000.db');
    expect(untracked).toMatchObject({ kind: 'UNTRACKED', integrityOk: null });
    const bad = await agent.get('/api/backup/stock-20200101-000000.db/inspect');
    expect(bad.body).toMatchObject({ integrityOk: false, restorable: false });
    expect((await agent.get('/api/backup/..%2Fsecret/inspect')).status).toBe(400);
    expect((await agent.get('/api/backup/stock-20300101-000000.db/inspect')).status).toBe(404);
    rmSync(join(f.dir, 'stock-20200101-000000.db'));
  });

  it('runs the live integrity check on demand', async () => {
    const { agent } = await createUserAndLogin(f.t);
    const res = await agent.post('/api/backup/integrity-check').send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, message: null });
    const status = await agent.get('/api/backup/status');
    expect(status.body.integrity).toMatchObject({ ok: true });
    expect(status.body.integrity.lastCheckAt).toBeTruthy();
  });
});

describe('a backup taken while users keep writing', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeApp();
  });
  afterAll(() => dispose(f));

  it('is a consistent snapshot: integrity ok and no half-applied transaction', async () => {
    const { agent, product } = await setupInventory(f.t, { quantity: 10 });
    let stop = false;
    let sent = 0;
    const writers = Array.from({ length: 4 }, async () => {
      while (!stop) {
        const res = await postQuantity(agent, product.id, { op: 'ADD', amount: 1 });
        expect(res.status).toBe(200);
        sent += 1;
      }
    });

    const files: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await agent.post('/api/backup').send({});
      expect(res.status).toBe(201);
      expect(res.body.backup.integrityOk).toBe(true);
      files.push(res.body.backup.file as string);
      await sleep(40);
    }
    stop = true;
    await Promise.all(writers);
    expect(sent).toBeGreaterThan(20);

    for (const file of files) {
      readDb(join(f.dir, file), (db) => {
        expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
        const quantity = (db.prepare('SELECT quantity AS q FROM Product WHERE id = ?').get(product.id) as { q: number }).q;
        const adds = db
          .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(qtyDelta), 0) AS s FROM AuditEvent WHERE productId = ? AND action = 'QTY_ADD'")
          .get(product.id) as { c: number; s: number };
        const operations = (db.prepare('SELECT COUNT(*) AS c FROM ProcessedOperation').get() as { c: number }).c;
        // every committed ADD wrote the quantity, one audit event and one idempotency marker together
        expect(quantity).toBe(10 + adds.s);
        expect(adds.c).toBe(adds.s);
        expect(operations).toBe(adds.c);
      });
    }
    // and the live data matches what the clients were told
    const live = await f.t.prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(live.quantity).toBe(10 + sent);
  });
});

describe('restore', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeApp();
  });
  afterAll(() => dispose(f));

  it('round trip: data goes back, a PRE_RESTORE backup keeps what was replaced, writes get 503 meanwhile', async () => {
    const { agent, user, session, product } = await setupInventory(f.t, { quantity: 10 });
    expect((await postQuantity(agent, product.id, { op: 'ADD', amount: 5 })).status).toBe(200); // 15
    const snapshot = await agent.post('/api/backup').send({ note: 'snapshot' });
    const snapshotFile = snapshot.body.backup.file as string;

    // changes AFTER the snapshot: more units and a product that must disappear
    expect((await postQuantity(agent, product.id, { op: 'ADD', amount: 100 })).status).toBe(200); // 115
    const extra = await createProduct(f.t, { countSessionId: session.id, userId: user.id, quantity: 7 });

    // watch the maintenance flag from outside while the restore runs
    const restoreDone = agent
      .post('/api/backup/restore')
      .send({ file: snapshotFile, confirm: true })
      .then((res) => res);
    await waitFor(() => f.t.ctx.state.maintenance);
    const blocked = await postQuantity(agent, product.id, { op: 'ADD', amount: 1 });
    expect(blocked.status).toBe(503);
    expect(blocked.body.error.code).toBe('MAINTENANCE');

    const res = await restoreDone;
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ restoredFile: snapshotFile, actorMissingInRestoredDb: false, signInAgain: false, migrationsApplied: [] });
    expect(f.t.ctx.state.maintenance).toBe(false);

    // the restored data
    expect((await f.t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).quantity).toBe(15);
    expect(await f.t.prisma.product.findUnique({ where: { id: extra.id } })).toBeNull();
    expect(await f.t.prisma.auditEvent.count({ where: { action: 'QTY_ADD' } })).toBe(1);

    // the PRE_RESTORE backup holds the state that was replaced
    const preFile = res.body.preRestoreFile as string;
    expect(preFile).toMatch(/^stock-/);
    expect(readDb(join(f.dir, preFile), (db) => (db.prepare('SELECT quantity AS q FROM Product WHERE id = ?').get(product.id) as { q: number }).q)).toBe(115);
    expect(readDb(join(f.dir, preFile), (db) => (db.prepare('SELECT COUNT(*) AS c FROM Product').get() as { c: number }).c)).toBe(2);

    // BACKUP_RESTORE is written into the RESTORED database; the backup records were rebuilt from the folder
    const events = await f.t.prisma.auditEvent.findMany({ where: { action: 'BACKUP_RESTORE' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ userId: user.id });
    expect(JSON.parse(events[0]!.newValue!)).toMatchObject({ restoredFile: snapshotFile, preRestoreFile: preFile });
    const list = await agent.get('/api/backup');
    expect(list.status).toBe(200); // the admin's login session survived: it existed in the snapshot
    const kinds = Object.fromEntries(list.body.items.map((i: { file: string; kind: string }) => [i.file, i.kind]));
    expect(kinds[preFile]).toBe('PRE_RESTORE');
    expect(kinds[snapshotFile]).toBe('MANUAL');
    expect(list.body.status.restore.phase).toBe('done');

    // the system works normally again
    expect((await postQuantity(agent, product.id, { op: 'ADD', amount: 2 })).status).toBe(200);
    expect(readdirSync(f.dir).filter((n) => n.startsWith('replaced-'))).toEqual([]);
    expect(existsSync(`${f.t.dbFile}.restoring`)).toBe(false);
  });

  it('keeps automatic backups automatic after a restore (their kind survives the database swap)', async () => {
    const { agent } = await setupInventory(f.t, { quantity: 1 });
    const snapshot = await agent.post('/api/backup').send({ note: 'snapshot' });
    const snapshotFile = snapshot.body.backup.file as string;
    // taken AFTER the snapshot: the restored database knows nothing about it
    f.t.clock.advance(2000);
    const automatic = await createBackup(f.t.ctx, { kind: 'AUTO', note: 'Scheduled backup' });

    const res = await agent.post('/api/backup/restore').send({ file: snapshotFile, confirm: true });
    expect(res.status).toBe(200);
    const items = (await agent.get('/api/backup')).body.items as Array<{ file: string; kind: string; integrityOk: boolean | null; note: string | null }>;
    const byFile = Object.fromEntries(items.map((i) => [i.file, i]));
    expect(byFile[automatic.backup.file]).toMatchObject({ kind: 'AUTO', integrityOk: true, note: 'Scheduled backup' });
    expect(byFile[snapshotFile]).toMatchObject({ kind: 'MANUAL', note: 'snapshot' });
    expect(byFile[res.body.preRestoreFile as string]).toMatchObject({ kind: 'PRE_RESTORE' });
    // so retention still treats it as an automatic backup
    expect(await f.t.prisma.backupRecord.findUniqueOrThrow({ where: { file: automatic.backup.file } })).toMatchObject({ kind: 'AUTO' });
  });

  it('drops the open sockets so every client refetches', async () => {
    const { agent } = await createUserAndLogin(f.t);
    const first = (await agent.get('/api/backup')).body.items[0] as { file: string };
    f.t.clearEvents();
    const res = await agent.post('/api/backup/restore').send({ file: first.file, confirm: true });
    expect(res.status).toBe(200);
    expect(f.t.events.some((e) => e.type === 'disconnect:user')).toBe(true);
  });

  it('refuses a damaged file, a file from a newer app, an unknown name and a missing confirmation - and changes nothing', async () => {
    const { agent, user, session } = await setupInventory(f.t, { quantity: 3 });
    const product = await createProduct(f.t, { countSessionId: session.id, userId: user.id, quantity: 9 });
    const good = await agent.post('/api/backup').send({});
    const goodFile = good.body.backup.file as string;

    writeFileSync(join(f.dir, 'stock-20200101-000000.db'), Buffer.from('this is not a database at all'.repeat(40)));
    const damaged = await agent.post('/api/backup/restore').send({ file: 'stock-20200101-000000.db', confirm: true });
    expect(damaged.status).toBe(422);
    expect(damaged.body.error.message).toMatch(/integrity|not a database/i);

    // a copy that claims to come from a NEWER app (it applied a migration this app has never heard of)
    const newer = 'stock-20200102-000000.db';
    const source = new Database(join(f.dir, goodFile), { readonly: true, fileMustExist: true });
    await source.backup(join(f.dir, newer));
    source.close();
    const marked = new Database(join(f.dir, newer));
    marked.exec(
      "CREATE TABLE _prisma_migrations (migration_name TEXT, finished_at TEXT, rolled_back_at TEXT); INSERT INTO _prisma_migrations VALUES ('29991231000000_from_the_future', '2999-01-01', NULL)",
    );
    marked.close();
    const tooNew = await agent.post('/api/backup/restore').send({ file: newer, confirm: true });
    expect(tooNew.status).toBe(422);
    expect(tooNew.body.error.message).toMatch(/newer version/);

    expect((await agent.post('/api/backup/restore').send({ file: 'stock-20300101-000000.db', confirm: true })).status).toBe(404);
    expect((await agent.post('/api/backup/restore').send({ file: '../../etc/passwd', confirm: true })).status).toBe(400);
    expect((await agent.post('/api/backup/restore').send({ file: goodFile })).status).toBe(400);
    expect((await agent.post('/api/backup/restore').send({ file: goodFile, confirm: false })).status).toBe(400);

    // nothing was swapped, maintenance is off, and the data is intact
    expect(f.t.ctx.state.maintenance).toBe(false);
    expect((await f.t.prisma.product.findUniqueOrThrow({ where: { id: product.id } })).quantity).toBe(9);
    expect((await postQuantity(agent, product.id, { op: 'ADD', amount: 1 })).status).toBe(200);
    const status = await agent.get('/api/backup/status');
    expect(status.body.restore.phase).toBe('failed');
    expect(status.body.maintenance).toBe(false);
    rmSync(join(f.dir, 'stock-20200101-000000.db'));
    rmSync(join(f.dir, newer));
  });

  it('writes the BACKUP_RESTORE event under the first admin when the requester is not in the restored data', async () => {
    const first = await createUserAndLogin(f.t);
    const snapshot = await first.agent.post('/api/backup').send({});
    const latecomer = await createUserAndLogin(f.t, { displayName: 'Latecomer' });
    const res = await latecomer.agent.post('/api/backup/restore').send({ file: snapshot.body.backup.file, confirm: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ actorMissingInRestoredDb: true, signInAgain: true });
    expect(await f.t.prisma.user.findUnique({ where: { id: latecomer.user.id } })).toBeNull();
    const events = await f.t.prisma.auditEvent.findMany({ where: { action: 'BACKUP_RESTORE' }, orderBy: { createdAt: 'desc' }, take: 1 });
    const meta = JSON.parse(events[0]!.meta!) as { requestedBy: { userId: string; displayName: string }; actorMissingInRestoredDb: boolean };
    expect(meta.requestedBy).toMatchObject({ userId: latecomer.user.id, displayName: 'Latecomer' });
    expect(meta.actorMissingInRestoredDb).toBe(true);
    expect(events[0]!.userId).not.toBe(latecomer.user.id);
    // their login is gone with the restored data
    expect((await latecomer.agent.get('/api/backup/status')).status).toBe(401);
  });

  it('serves reads, backups and logins while in maintenance mode but refuses other writes', async () => {
    const { agent, product } = await setupInventory(f.t, { quantity: 1 });
    f.t.ctx.state.maintenance = true;
    try {
      expect((await agent.get(`/api/products/${product.id}`)).status).toBe(200);
      expect((await agent.get('/api/backup/status')).body.maintenance).toBe(true);
      const write = await postQuantity(agent, product.id, { op: 'ADD', amount: 1 });
      expect(write.status).toBe(503);
      expect(write.body.error.code).toBe('MAINTENANCE');
    } finally {
      f.t.ctx.state.maintenance = false;
    }
  });
});

describe('schedule and retention', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await makeApp();
  });
  afterAll(() => dispose(f));

  it('takes an automatic backup when one is due, and not again before the interval has passed', async () => {
    await createUserAndLogin(f.t);
    const now = f.t.ctx.now();
    expect(await runScheduledBackupIfDue(f.t.ctx, new Date(now.getTime() + 60_000))).toBe('backup');
    const records = await f.t.prisma.backupRecord.findMany();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ kind: 'AUTO', integrityOk: true, createdById: null });
    expect(await runScheduledBackupIfDue(f.t.ctx, new Date(now.getTime() + 120_000))).toBe('skipped');
    // two hours later (default interval) the next one is due
    expect(await runScheduledBackupIfDue(f.t.ctx, new Date(Date.now() + 2 * 3_600_000 + 60_000))).toBe('backup');
    // scheduled backups have no user, so they are not in the audit trail (documented)
    expect(await f.t.prisma.auditEvent.count({ where: { action: 'BACKUP_CREATE' } })).toBe(0);
  });

  it('does nothing when automatic backups are switched off', async () => {
    const off = await makeApp();
    try {
      await off.t.prisma.appSetting.create({ data: { key: 'backup.enabled', value: 'false' } });
      expect(await runScheduledBackupIfDue(off.t.ctx, new Date(Date.now() + 10 * 3_600_000))).toBe('skipped');
      expect(await off.t.prisma.backupRecord.count()).toBe(0);
    } finally {
      await dispose(off);
    }
  });

  it('prunes old automatic backups down to the retention settings and never touches manual ones', async () => {
    const r = await makeApp();
    try {
      const { agent, user } = await createUserAndLogin(r.t);
      await createCountSession(r.t, user.id);
      await r.t.prisma.appSetting.createMany({
        data: [
          { key: 'backup.keepLast', value: '2' },
          { key: 'backup.keepDaily', value: '0' },
        ],
      });
      const manual = await agent.post('/api/backup').send({ note: 'keep me' });
      const taken: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        r.t.clock.advance(1000);
        const result = await createBackup(r.t.ctx, { kind: 'AUTO' });
        taken.push(result.backup.file);
      }
      const remaining = readdirSync(r.dir).filter((n) => n.endsWith('.db'));
      expect(remaining).toContain(manual.body.backup.file);
      expect(remaining.filter((n) => taken.includes(n)).sort()).toEqual([taken[2]!, taken[3]!].sort());
      const records = await r.t.prisma.backupRecord.findMany();
      expect(records.map((x) => x.file).sort()).toEqual([...remaining].sort());
    } finally {
      await dispose(r);
    }
  });
});
