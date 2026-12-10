import { averageScansPerHour, emptyAnalyticsMetrics } from '@stockcounter/shared';
import type { AnalyticsMetrics, AuditAction } from '@stockcounter/shared';
import type { Db } from '../../db/types.js';
import { Prisma } from '../../generated/prisma/client.js';
import { sqlWhere } from './filter.js';
import type { ResolvedFilter } from './filter.js';

/**
 * The SQL of the analytics module. Every number is an aggregate over `AuditEvent`; nothing is stored.
 *
 * HOW DOUBLE COUNTING IS PREVENTED
 *   f  = the filtered audit rows.
 *   g  = f collapsed to ONE row per (userId, operationId, action). A user operation can write several audit rows
 *        that share an `operationId` (a name+price edit, an import and its per-row events, a clone). Counting `g` rows
 *        counts each (operation, action) once, whatever the number of rows behind it; `rowCount` keeps the raw rows.
 *   o  = one timestamp per (userId, operationId): the earliest row of the operation. Time buckets use it, so every row
 *        of an operation lands in the same hour even if its rows straddle an hour boundary.
 * Nothing here JOINs another table, so no join can multiply rows.
 *
 * Raw COUNT/SUM results are BigInt in Prisma: always go through `num()`.
 */

const QTY_ACTIONS_SQL = Prisma.sql`('QTY_ADD', 'QTY_REMOVE', 'QTY_SET', 'QTY_CORRECTION')`;

/** `WITH f AS (...), g AS (...)` for a filter. */
function withGroups(filter: ResolvedFilter): Prisma.Sql {
  return Prisma.sql`
    WITH f AS (
      SELECT "userId", "operationId", "action", "method", "productId", "countSessionId", "qtyDelta", "createdAt"
      FROM "AuditEvent" ${sqlWhere(filter)}
    ),
    g AS (
      SELECT "userId", "operationId", "action",
             MAX(CASE WHEN "method" = 'CAMERA' THEN 1 ELSE 0 END) AS "isCamera",
             MAX(CASE WHEN "method" = 'MANUAL' THEN 1 ELSE 0 END) AS "isManual",
             COUNT(*) AS "rowCount",
             SUM(CASE WHEN "action" IN ${QTY_ACTIONS_SQL} AND "qtyDelta" > 0 THEN "qtyDelta" ELSE 0 END) AS "unitsAdded",
             SUM(CASE WHEN "action" IN ${QTY_ACTIONS_SQL} AND "qtyDelta" < 0 THEN -"qtyDelta" ELSE 0 END) AS "unitsRemoved"
      FROM f
      GROUP BY "userId", "operationId", "action"
    )`;
}

export type Count = bigint | number | null;

/** BigInt / number / null → number. */
export function num(value: Count | undefined): number {
  if (value === null || value === undefined) return 0;
  return typeof value === 'bigint' ? Number(value) : value;
}

const isoOrNull = (value: string | Date | null): string | null => {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

interface CountsRow {
  userId: string;
  scans: Count;
  cameraScans: Count;
  manualScans: Count;
  quantityOperations: Count;
  unitsAdded: Count;
  unitsRemoved: Count;
  productsCreated: Count;
  corrections: Count;
  priceChanges: Count;
  totalActions: Count;
  totalEvents: Count;
}

interface DistinctRow {
  userId: string | null;
  productsHandled: Count;
  sessionsParticipated: Count;
  activeHours: Count;
  firstActivityAt: string | null;
  lastActivityAt: string | null;
}

/** Per-user operation counts and unit sums (one row per user that has events). */
async function loadCountsByUser(db: Db, filter: ResolvedFilter): Promise<CountsRow[]> {
  return db.$queryRaw<CountsRow[]>(Prisma.sql`
    ${withGroups(filter)}
    SELECT "userId",
           SUM(CASE WHEN "action" = 'BARCODE_SCAN' THEN 1 ELSE 0 END) AS "scans",
           SUM(CASE WHEN "action" = 'BARCODE_SCAN' AND "isCamera" = 1 THEN 1 ELSE 0 END) AS "cameraScans",
           SUM(CASE WHEN "action" = 'BARCODE_SCAN' AND "isManual" = 1 THEN 1 ELSE 0 END) AS "manualScans",
           SUM(CASE WHEN "action" IN ${QTY_ACTIONS_SQL} THEN 1 ELSE 0 END) AS "quantityOperations",
           COALESCE(SUM("unitsAdded"), 0) AS "unitsAdded",
           COALESCE(SUM("unitsRemoved"), 0) AS "unitsRemoved",
           SUM(CASE WHEN "action" = 'PRODUCT_CREATE' THEN 1 ELSE 0 END) AS "productsCreated",
           SUM(CASE WHEN "action" = 'QTY_CORRECTION' THEN 1 ELSE 0 END) AS "corrections",
           SUM(CASE WHEN "action" = 'PRICE_CHANGE' THEN 1 ELSE 0 END) AS "priceChanges",
           COUNT(DISTINCT "operationId") AS "totalActions",
           SUM("rowCount") AS "totalEvents"
    FROM g
    GROUP BY "userId"`);
}

/** Per-user distinct counts (products, sessions, hours) and first/last activity, from the raw filtered rows. */
async function loadDistinctByUser(db: Db, filter: ResolvedFilter): Promise<DistinctRow[]> {
  return db.$queryRaw<DistinctRow[]>(Prisma.sql`
    ${withGroups(filter)}
    SELECT "userId",
           COUNT(DISTINCT "productId") AS "productsHandled",
           COUNT(DISTINCT "countSessionId") AS "sessionsParticipated",
           COUNT(DISTINCT strftime('%Y-%m-%dT%H', "createdAt")) AS "activeHours",
           MIN("createdAt") AS "firstActivityAt",
           MAX("createdAt") AS "lastActivityAt"
    FROM f
    GROUP BY "userId"`);
}

/** The same distinct counts over ALL users together (a product two people touched is ONE product). */
async function loadDistinctTotal(db: Db, filter: ResolvedFilter): Promise<DistinctRow | undefined> {
  const rows = await db.$queryRaw<DistinctRow[]>(Prisma.sql`
    ${withGroups(filter)}
    SELECT NULL AS "userId",
           COUNT(DISTINCT "productId") AS "productsHandled",
           COUNT(DISTINCT "countSessionId") AS "sessionsParticipated",
           COUNT(DISTINCT strftime('%Y-%m-%dT%H', "createdAt")) AS "activeHours",
           MIN("createdAt") AS "firstActivityAt",
           MAX("createdAt") AS "lastActivityAt"
    FROM f`);
  return rows[0];
}

function metricsFromRows(counts: CountsRow | undefined, distinct: DistinctRow | undefined): AnalyticsMetrics {
  const m = emptyAnalyticsMetrics();
  if (counts) {
    m.scans = num(counts.scans);
    m.cameraScans = num(counts.cameraScans);
    m.manualScans = num(counts.manualScans);
    m.quantityOperations = num(counts.quantityOperations);
    m.unitsAdded = num(counts.unitsAdded);
    m.unitsRemoved = num(counts.unitsRemoved);
    m.netUnits = m.unitsAdded - m.unitsRemoved;
    m.productsCreated = num(counts.productsCreated);
    m.corrections = num(counts.corrections);
    m.priceChanges = num(counts.priceChanges);
    m.totalActions = num(counts.totalActions);
    m.totalEvents = num(counts.totalEvents);
  }
  if (distinct) {
    m.productsHandled = num(distinct.productsHandled);
    m.sessionsParticipated = num(distinct.sessionsParticipated);
    m.activeHours = num(distinct.activeHours);
    m.firstActivityAt = isoOrNull(distinct.firstActivityAt);
    m.lastActivityAt = isoOrNull(distinct.lastActivityAt);
  }
  m.avgScansPerHour = averageScansPerHour(m.scans, m.activeHours);
  return m;
}

export interface MetricsResult {
  perUser: Map<string, AnalyticsMetrics>;
  /** Over all users together: additive metrics are the sum of the per-user ones; distinct counts are global. */
  total: AnalyticsMetrics;
}

/**
 * Every metric, per user and in total, for one filter. `total.activeHours` is the SUM of the users' active hours
 * (person-hours), so `total.avgScansPerHour` is scans per active user-hour.
 */
export async function loadMetrics(db: Db, filter: ResolvedFilter): Promise<MetricsResult> {
  const [counts, distinctByUser, distinctTotal] = await Promise.all([
    loadCountsByUser(db, filter),
    loadDistinctByUser(db, filter),
    loadDistinctTotal(db, filter),
  ]);
  const countsByUser = new Map(counts.map((row) => [row.userId, row]));
  const distinctMap = new Map(distinctByUser.map((row) => [row.userId ?? '', row]));

  const perUser = new Map<string, AnalyticsMetrics>();
  for (const userId of new Set([...countsByUser.keys(), ...distinctMap.keys()])) {
    perUser.set(userId, metricsFromRows(countsByUser.get(userId), distinctMap.get(userId)));
  }

  const total = emptyAnalyticsMetrics();
  for (const m of perUser.values()) {
    total.scans += m.scans;
    total.cameraScans += m.cameraScans;
    total.manualScans += m.manualScans;
    total.quantityOperations += m.quantityOperations;
    total.unitsAdded += m.unitsAdded;
    total.unitsRemoved += m.unitsRemoved;
    total.productsCreated += m.productsCreated;
    total.corrections += m.corrections;
    total.priceChanges += m.priceChanges;
    total.totalActions += m.totalActions;
    total.totalEvents += m.totalEvents;
    total.activeHours += m.activeHours;
  }
  total.netUnits = total.unitsAdded - total.unitsRemoved;
  if (distinctTotal) {
    total.productsHandled = num(distinctTotal.productsHandled);
    total.sessionsParticipated = num(distinctTotal.sessionsParticipated);
    total.firstActivityAt = isoOrNull(distinctTotal.firstActivityAt);
    total.lastActivityAt = isoOrNull(distinctTotal.lastActivityAt);
  }
  total.avgScansPerHour = averageScansPerHour(total.scans, total.activeHours);
  return { perUser, total };
}

// --- time buckets ----------------------------------------------------------------------------------------

export interface HourBucket {
  /** UTC hour, `2026-12-06T21:00:00Z`. */
  hourUtc: string;
  scans: number;
  cameraScans: number;
  manualScans: number;
  quantityOperations: number;
  unitsAdded: number;
  unitsRemoved: number;
  /** Distinct operations. */
  actions: number;
}

interface BucketRow {
  hourUtc: string;
  scans: Count;
  cameraScans: Count;
  manualScans: Count;
  quantityOperations: Count;
  unitsAdded: Count;
  unitsRemoved: Count;
  actions: Count;
}

/**
 * Operations grouped by UTC hour (`strftime` on the ISO text of the operation's first row). The caller converts the
 * buckets to local days / weekdays / hours; because Israeli offsets are whole hours that conversion is exact.
 */
export async function loadHourBuckets(db: Db, filter: ResolvedFilter): Promise<HourBucket[]> {
  const rows = await db.$queryRaw<BucketRow[]>(Prisma.sql`
    ${withGroups(filter)},
    o AS (
      SELECT "userId", "operationId", MIN("createdAt") AS "firstAt"
      FROM f
      GROUP BY "userId", "operationId"
    )
    SELECT strftime('%Y-%m-%dT%H:00:00Z', o."firstAt") AS "hourUtc",
           SUM(CASE WHEN g."action" = 'BARCODE_SCAN' THEN 1 ELSE 0 END) AS "scans",
           SUM(CASE WHEN g."action" = 'BARCODE_SCAN' AND g."isCamera" = 1 THEN 1 ELSE 0 END) AS "cameraScans",
           SUM(CASE WHEN g."action" = 'BARCODE_SCAN' AND g."isManual" = 1 THEN 1 ELSE 0 END) AS "manualScans",
           SUM(CASE WHEN g."action" IN ${QTY_ACTIONS_SQL} THEN 1 ELSE 0 END) AS "quantityOperations",
           COALESCE(SUM(g."unitsAdded"), 0) AS "unitsAdded",
           COALESCE(SUM(g."unitsRemoved"), 0) AS "unitsRemoved",
           COUNT(DISTINCT g."operationId") AS "actions"
    FROM g
    JOIN o ON o."userId" = g."userId" AND o."operationId" = g."operationId"
    GROUP BY "hourUtc"
    ORDER BY "hourUtc"`);
  return rows.map((row) => ({
    hourUtc: row.hourUtc,
    scans: num(row.scans),
    cameraScans: num(row.cameraScans),
    manualScans: num(row.manualScans),
    quantityOperations: num(row.quantityOperations),
    unitsAdded: num(row.unitsAdded),
    unitsRemoved: num(row.unitsRemoved),
    actions: num(row.actions),
  }));
}

/** Distinct operations per action type (the donut). */
export async function loadActionCounts(db: Db, filter: ResolvedFilter): Promise<Array<{ action: AuditAction; count: number }>> {
  const rows = await db.$queryRaw<Array<{ action: string; count: Count }>>(Prisma.sql`
    ${withGroups(filter)}
    SELECT "action", COUNT(*) AS "count"
    FROM g
    GROUP BY "action"
    ORDER BY "count" DESC, "action" ASC`);
  return rows.map((row) => ({ action: row.action as AuditAction, count: num(row.count) }));
}
