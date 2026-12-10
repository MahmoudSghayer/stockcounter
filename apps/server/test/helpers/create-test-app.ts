import { randomUUID } from 'node:crypto';
import { copyFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import type { AppConfig } from '../../src/config/env.js';
import type { AppContext } from '../../src/context.js';
import { createPrismaClient } from '../../src/db/client.js';
import type { PrismaClient } from '../../src/db/types.js';
import { createStubReferenceLookup } from '../../src/modules/reference/lookup.js';
import type { ReferenceLookup } from '../../src/modules/reference/lookup.js';
import type { Realtime, RecordedRealtimeEvent } from '../../src/realtime/realtime.js';
import { createRecordingRealtime } from '../../src/realtime/realtime.js';
import type { SocketRealtime } from '../../src/realtime/socket.js';
import { createSocketRealtime } from '../../src/realtime/socket.js';
import { TEMPLATE_DB, TEST_TMP_DIR } from './paths.js';

/** A clock tests can move to exercise session expiry. */
export interface TestClock {
  now(): Date;
  advance(ms: number): void;
  set(date: Date): void;
}

export interface TestApp {
  app: Express;
  ctx: AppContext;
  prisma: PrismaClient;
  /** Every realtime emission, in order (even when a real socket server is attached). */
  events: RecordedRealtimeEvent[];
  clearEvents(): void;
  clock: TestClock;
  /** Absolute path of this test file's SQLite database. */
  dbFile: string;
  /** `http://127.0.0.1:<port>`: the app is really listening, so concurrent requests really overlap. */
  baseUrl: string;
  /** A supertest agent with its OWN cookie jar (log in with `loginAs`). */
  agent(): ReturnType<typeof request.agent>;
  /** Present when created with `{ socket: true }`. */
  socketRealtime: SocketRealtime | null;
  close(): Promise<void>;
}

export interface CreateTestAppOptions {
  /** Override config values (e.g. `{ loginMaxFailures: 3, cookieSecure: true }`). */
  config?: Partial<AppConfig>;
  /** Attach a real Socket.IO server (for socket tests). */
  socket?: boolean;
  /** Replace the reference-data lookup (default: the stub that finds nothing). */
  reference?: ReferenceLookup;
  /** The fixed phone name service (extramarket.local). Default: none. */
  network?: AppContext['network'];
}

function fanout(targets: Realtime[]): Realtime {
  return {
    emitProductCreated: (p) => targets.forEach((t) => t.emitProductCreated(p)),
    emitProductUpdated: (p) => targets.forEach((t) => t.emitProductUpdated(p)),
    emitActivityNew: (p) => targets.forEach((t) => t.emitActivityNew(p)),
    emitSessionStatus: (p) => targets.forEach((t) => t.emitSessionStatus(p)),
    disconnectUser: (id) => targets.forEach((t) => t.disconnectUser(id)),
    disconnectAuthSession: (id) => targets.forEach((t) => t.disconnectAuthSession(id)),
  };
}

/**
 * Build a fully wired app on its OWN copy of the migrated template database (one database per
 * test file, so tests never see each other's rows). bcrypt cost is 4 so hashing is fast.
 *
 *   const t = await createTestApp();
 *   afterAll(() => t.close());
 */
export async function createTestApp(options: CreateTestAppOptions = {}): Promise<TestApp> {
  const dbFile = join(TEST_TMP_DIR, `${randomUUID()}.db`);
  copyFileSync(TEMPLATE_DB, dbFile);
  const databaseUrl = `file:${dbFile.replaceAll('\\', '/')}`;

  const config = loadConfig(
    {},
    {
      nodeEnv: 'test',
      dataDir: TEST_TMP_DIR,
      databaseUrl,
      bcryptCost: 4,
      tls: null,
      cookieSecure: false,
      webDistDir: null,
      ...options.config,
    },
  );

  let current = Date.now();
  const clock: TestClock = {
    now: () => new Date(current),
    advance: (ms) => {
      current += ms;
    },
    set: (date) => {
      current = date.getTime();
    },
  };

  const prisma = createPrismaClient(databaseUrl);
  const recorder = createRecordingRealtime();
  const now = (): Date => clock.now();
  const socketRealtime = options.socket ? createSocketRealtime({ config, prisma, now, extraOrigins: () => options.network?.origins() ?? [] }) : null;
  const realtime = socketRealtime ? fanout([recorder, socketRealtime]) : recorder;

  const ctx: AppContext = {
    config,
    prisma,
    realtime,
    reference: options.reference ?? createStubReferenceLookup(),
    now,
    state: { maintenance: false },
    ...(options.network ? { network: options.network } : {}),
  };
  const app = createApp(ctx);
  const server = http.createServer(app);
  socketRealtime?.attach(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    app,
    ctx,
    prisma,
    events: recorder.events,
    clearEvents: () => recorder.clear(),
    clock,
    dbFile,
    baseUrl,
    agent: () => request.agent(baseUrl),
    socketRealtime,
    async close() {
      await socketRealtime?.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await prisma.$disconnect();
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbFile}${suffix}`, { force: true });
    },
  };
}
