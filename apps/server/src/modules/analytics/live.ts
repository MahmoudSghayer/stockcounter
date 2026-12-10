import {
  LIVE_BUCKET_COUNT,
  LIVE_BUCKET_MS,
  LIVE_RATE_WINDOW_MS,
  LIVE_RECENT_WINDOW_MS,
  liveWorkerStatus,
} from '@stockcounter/shared';
import type { LiveBucket, LiveCountResponse, LiveProduct, LiveSessionRef, LiveWorker } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/types.js';
import { Errors } from '../../errors.js';
import { Prisma } from '../../generated/prisma/client.js';
import { businessTimezone } from './filter.js';
import { num } from './queries.js';
import type { Count } from './queries.js';
import { localParts, pad2 } from './time.js';

/**
 * The live count-day numbers of ONE inventory session. Same rules as the rest of analytics (docs/HANDOFF-C.md):
 * a user operation can write several audit rows that share an `operationId`, so everything is counted over ONE row per
 * (userId, operationId, action) (`g`), never over raw rows. Only the counting actions matter here: a scan and the
 * quantity operations. Raw COUNT/SUM are BigInt (`num()`); instants are compared as epoch SECONDS (`unixepoch`) and
 * bucketed by an integer-cast division (a bound parameter may reach SQLite as a float), so no timezone is involved in SQL (the labels are converted with `Intl` afterwards).
 */

const COUNTING_ACTIONS = Prisma.sql`('BARCODE_SCAN', 'QTY_ADD', 'QTY_REMOVE', 'QTY_SET', 'QTY_CORRECTION')`;

/** `WITH f AS (...), g AS (...)` over one session. `f` is the counting rows from `sinceSec` on (0 = all). */
function countingOps(sessionId: string, sinceSec = 0): Prisma.Sql {
  const since = sinceSec > 0 ? Prisma.sql`AND unixepoch("createdAt") >= ${sinceSec}` : Prisma.empty;
  return Prisma.sql`
    WITH f AS (
      SELECT "userId", "operationId", "action", "productId", "qtyDelta", "createdAt"
      FROM "AuditEvent"
      WHERE "countSessionId" = ${sessionId} AND "action" IN ${COUNTING_ACTIONS} ${since}
    ),
    g AS (
      SELECT "userId", "operationId", "action", MIN("createdAt") AS "firstAt",
             SUM(CASE WHEN "action" <> 'BARCODE_SCAN' AND "qtyDelta" > 0 THEN "qtyDelta" ELSE 0 END) AS "unitsAdded",
             SUM(CASE WHEN "action" <> 'BARCODE_SCAN' AND "qtyDelta" < 0 THEN -"qtyDelta" ELSE 0 END) AS "unitsRemoved"
      FROM f
      GROUP BY "userId", "operationId", "action"
    )`;
}

interface WorkerRow {
  userId: string;
  scans: Count;
  scansLast30: Count;
  scansLast10: Count;
  firstScanAt: string | null;
  lastScanAt: string | null;
  unitsAdded: Count;
  unitsRemoved: Count;
}

interface LinesRow {
  userId: string | null;
  lines: Count;
}

interface BucketRow {
  userId: string;
  bucket: Count;
  scans: Count;
}

interface RecentRow {
  userId: string;
  productId: string;
  lastAt: string;
}

const iso = (value: string | null): string | null => {
  if (value === null) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const round1 = (n: number): number => Math.round(n * 10) / 10;

async function loadWorkerRows(db: Db, sessionId: string, nowSec: number): Promise<WorkerRow[]> {
  const t30 = nowSec - LIVE_RATE_WINDOW_MS / 1000;
  const t10 = nowSec - LIVE_RECENT_WINDOW_MS / 1000;
  return db.$queryRaw<WorkerRow[]>(Prisma.sql`
    ${countingOps(sessionId)}
    SELECT "userId",
           SUM(CASE WHEN "action" = 'BARCODE_SCAN' THEN 1 ELSE 0 END) AS "scans",
           SUM(CASE WHEN "action" = 'BARCODE_SCAN' AND unixepoch("firstAt") >= ${t30} THEN 1 ELSE 0 END) AS "scansLast30",
           SUM(CASE WHEN "action" = 'BARCODE_SCAN' AND unixepoch("firstAt") >= ${t10} THEN 1 ELSE 0 END) AS "scansLast10",
           MIN(CASE WHEN "action" = 'BARCODE_SCAN' THEN "firstAt" END) AS "firstScanAt",
           MAX(CASE WHEN "action" = 'BARCODE_SCAN' THEN "firstAt" END) AS "lastScanAt",
           COALESCE(SUM("unitsAdded"), 0) AS "unitsAdded",
           COALESCE(SUM("unitsRemoved"), 0) AS "unitsRemoved"
    FROM g
    GROUP BY "userId"`);
}

/** Distinct products per worker, plus one row (`userId` null) with the distinct products of everybody together. */
async function loadLines(db: Db, sessionId: string): Promise<LinesRow[]> {
  const perUser = await db.$queryRaw<LinesRow[]>(Prisma.sql`
    ${countingOps(sessionId)}
    SELECT "userId", COUNT(DISTINCT "productId") AS "lines"
    FROM f
    WHERE "productId" IS NOT NULL
    GROUP BY "userId"`);
  const total = await db.$queryRaw<LinesRow[]>(Prisma.sql`
    ${countingOps(sessionId)}
    SELECT NULL AS "userId", COUNT(DISTINCT "productId") AS "lines"
    FROM f
    WHERE "productId" IS NOT NULL`);
  return [...perUser, ...total];
}

async function loadBuckets(db: Db, sessionId: string, firstBucketSec: number): Promise<BucketRow[]> {
  const width = LIVE_BUCKET_MS / 1000;
  return db.$queryRaw<BucketRow[]>(Prisma.sql`
    ${countingOps(sessionId, firstBucketSec)}
    SELECT "userId", CAST(unixepoch("firstAt") / ${width} AS INTEGER) * ${width} AS "bucket", COUNT(*) AS "scans"
    FROM g
    WHERE "action" = 'BARCODE_SCAN' AND unixepoch("firstAt") >= ${firstBucketSec}
    GROUP BY "userId", "bucket"`);
}

/** Each worker's 3 most recently scanned DISTINCT products (a product scanned three times is one line). */
async function loadRecentProducts(db: Db, sessionId: string): Promise<RecentRow[]> {
  return db.$queryRaw<RecentRow[]>(Prisma.sql`
    ${countingOps(sessionId)},
    p AS (
      SELECT "userId", "productId", MAX("createdAt") AS "lastAt"
      FROM f
      WHERE "action" = 'BARCODE_SCAN' AND "productId" IS NOT NULL
      GROUP BY "userId", "productId"
    ),
    r AS (
      SELECT "userId", "productId", "lastAt",
             ROW_NUMBER() OVER (PARTITION BY "userId" ORDER BY "lastAt" DESC, "productId") AS "rn"
      FROM p
    )
    SELECT "userId", "productId", "lastAt" FROM r WHERE "rn" <= 3 ORDER BY "userId", "rn"`);
}

/** The session to show: the one asked for (404 if missing or in the trash), else the ACTIVE one, else none. */
async function resolveSession(db: Db, sessionId: string | undefined) {
  if (sessionId) {
    const session = await db.countSession.findFirst({ where: { id: sessionId, deletedAt: null } });
    if (!session) throw Errors.notFound('Inventory session');
    return session;
  }
  return db.countSession.findFirst({ where: { status: 'ACTIVE', deletedAt: null } });
}

function emptyResponse(now: Date, timezone: string, buckets: LiveBucket[]): LiveCountResponse {
  return {
    session: null,
    generatedAt: now.toISOString(),
    timezone,
    elapsedSeconds: 0,
    kpis: { lines: 0, units: 0, scans: 0, workersActive: 0, workersTotal: 0, scansLast10Min: 0 },
    buckets,
    workers: [],
  };
}

/** The 12 ten-minute buckets ending with the one that contains `now`, labelled in the business timezone. */
function chartBuckets(nowSec: number, timezone: string): { buckets: LiveBucket[]; firstBucketSec: number } {
  const width = LIVE_BUCKET_MS / 1000;
  const currentSec = Math.floor(nowSec / width) * width;
  const firstBucketSec = currentSec - (LIVE_BUCKET_COUNT - 1) * width;
  const buckets = Array.from({ length: LIVE_BUCKET_COUNT }, (_, i) => {
    const start = new Date((firstBucketSec + i * width) * 1000);
    const local = localParts(start, timezone);
    return { start: start.toISOString(), label: `${pad2(local.hour)}:${pad2(local.minute)}` };
  });
  return { buckets, firstBucketSec };
}

export async function getLive(ctx: AppContext, sessionId: string | undefined): Promise<LiveCountResponse> {
  const db = ctx.prisma;
  const now = ctx.now();
  const nowMs = now.getTime();
  const nowSec = Math.floor(nowMs / 1000);
  const timezone = await businessTimezone(db);
  const { buckets, firstBucketSec } = chartBuckets(nowSec, timezone);

  const session = await resolveSession(db, sessionId);
  if (!session) return emptyResponse(now, timezone, buckets);

  const [workerRows, linesRows, bucketRows, recentRows] = await Promise.all([
    loadWorkerRows(db, session.id, nowSec),
    loadLines(db, session.id),
    loadBuckets(db, session.id, firstBucketSec),
    loadRecentProducts(db, session.id),
  ]);

  const userIds = workerRows.map((row) => row.userId);
  const productIds = [...new Set(recentRows.map((row) => row.productId))];
  const [users, products] = await Promise.all([
    userIds.length > 0 ? db.user.findMany({ where: { id: { in: userIds } } }) : [],
    productIds.length > 0
      ? db.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true, primaryBarcode: true } })
      : [],
  ]);
  const userById = new Map(users.map((user) => [user.id, user]));
  const productById = new Map(products.map((product) => [product.id, product]));
  const linesByUser = new Map(linesRows.filter((row) => row.userId !== null).map((row) => [row.userId as string, num(row.lines)]));
  const totalLines = num(linesRows.find((row) => row.userId === null)?.lines);

  const bucketIndex = new Map(buckets.map((bucket, index) => [Math.floor(Date.parse(bucket.start) / 1000), index]));
  const seriesByUser = new Map<string, number[]>();
  for (const row of bucketRows) {
    const index = bucketIndex.get(num(row.bucket));
    if (index === undefined) continue;
    const series = seriesByUser.get(row.userId) ?? new Array<number>(LIVE_BUCKET_COUNT).fill(0);
    series[index] = (series[index] ?? 0) + num(row.scans);
    seriesByUser.set(row.userId, series);
  }
  const recentByUser = new Map<string, LiveProduct[]>();
  for (const row of recentRows) {
    const product = productById.get(row.productId);
    const scannedAt = iso(row.lastAt);
    if (!product || !scannedAt) continue;
    const list = recentByUser.get(row.userId) ?? [];
    list.push({ productId: product.id, name: product.name, barcode: product.primaryBarcode, scannedAt });
    recentByUser.set(row.userId, list);
  }

  const workers: LiveWorker[] = [];
  for (const row of workerRows) {
    const user = userById.get(row.userId);
    if (!user) continue;
    const scans = num(row.scans);
    const firstScanAt = iso(row.firstScanAt);
    const lastScanAt = iso(row.lastScanAt);
    const status = liveWorkerStatus(lastScanAt, nowMs);
    let perHourSession: number | null = null;
    if (scans > 0 && firstScanAt && lastScanAt) {
      const end = status === 'active' ? nowMs : Date.parse(lastScanAt);
      const spanMs = Math.max(end - Date.parse(firstScanAt), LIVE_RECENT_WINDOW_MS);
      perHourSession = round1(scans / (spanMs / 3_600_000));
    }
    const unitsAdded = num(row.unitsAdded);
    const unitsRemoved = num(row.unitsRemoved);
    workers.push({
      user: { id: user.id, username: user.username, displayName: user.displayName, isActive: user.isActive },
      status,
      lines: linesByUser.get(row.userId) ?? 0,
      units: unitsAdded - unitsRemoved,
      unitsAdded,
      unitsRemoved,
      scans,
      scansLast10: num(row.scansLast10),
      scansPerHourSession: perHourSession,
      scansPerHourLast30: round1(num(row.scansLast30) * (3_600_000 / LIVE_RATE_WINDOW_MS)),
      firstScanAt,
      lastScanAt,
      lastProducts: recentByUser.get(row.userId) ?? [],
      series: seriesByUser.get(row.userId) ?? new Array<number>(LIVE_BUCKET_COUNT).fill(0),
    });
  }
  // Active workers first, then the busiest, then by name: a stable order for a wall display.
  workers.sort(
    (a, b) =>
      Number(b.status === 'active') - Number(a.status === 'active') ||
      b.scans - a.scans ||
      a.user.displayName.localeCompare(b.user.displayName),
  );

  const ref: LiveSessionRef = {
    id: session.id,
    name: session.name,
    status: session.status as LiveSessionRef['status'],
    startedAt: session.startedAt.toISOString(),
    endedAt: session.endedAt ? session.endedAt.toISOString() : null,
  };
  const end = session.endedAt ? Math.min(session.endedAt.getTime(), nowMs) : nowMs;
  return {
    session: ref,
    generatedAt: now.toISOString(),
    timezone,
    elapsedSeconds: Math.max(0, Math.floor((end - session.startedAt.getTime()) / 1000)),
    kpis: {
      lines: totalLines,
      units: workers.reduce((sum, w) => sum + w.units, 0),
      scans: workers.reduce((sum, w) => sum + w.scans, 0),
      workersActive: workers.filter((w) => w.status === 'active').length,
      workersTotal: workers.length,
      scansLast10Min: workers.reduce((sum, w) => sum + w.scansLast10, 0),
    },
    buckets,
    workers,
  };
}
