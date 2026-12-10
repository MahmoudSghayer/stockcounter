import { z } from 'zod';
import { idSchema } from './common.js';
import type { AnalyticsUserRef } from './analytics.js';

/**
 * Live count-day dashboard (admin only): `GET /api/analytics/live`. Every number is an aggregate over the audit events of ONE
 * inventory session (the ACTIVE one by default); nothing is stored. Metric definitions follow docs/HANDOFF-C.md:
 *   scans = BARCODE_SCAN operations · units = QTY_* quantity deltas · lines = distinct products the worker scanned or counted.
 */

/** A worker is ACTIVE when their last scan is at most this old; older (or no scan at all) = IDLE. */
export const LIVE_ACTIVE_WINDOW_MS = 5 * 60_000;
/** The "scans in the last N minutes" KPI. */
export const LIVE_RECENT_WINDOW_MS = 10 * 60_000;
/** The recent-rate window of a worker (scans per hour over the last 30 minutes). */
export const LIVE_RATE_WINDOW_MS = 30 * 60_000;
/** Width of one chart bucket, and how many buckets the chart shows (12 × 10 min = the last two hours). */
export const LIVE_BUCKET_MS = 10 * 60_000;
export const LIVE_BUCKET_COUNT = 12;

export const liveQuerySchema = z.object({ sessionId: idSchema.optional() });
export type LiveQuery = z.infer<typeof liveQuerySchema>;

export type LiveWorkerStatus = 'active' | 'idle';

/** Active when the last scan is within the window of `nowMs`. The server and the (ticking) browser use the same rule. */
export function liveWorkerStatus(lastScanAt: string | null, nowMs: number): LiveWorkerStatus {
  if (!lastScanAt) return 'idle';
  const at = Date.parse(lastScanAt);
  return Number.isNaN(at) ? 'idle' : nowMs - at <= LIVE_ACTIVE_WINDOW_MS ? 'active' : 'idle';
}

export interface LiveProduct {
  productId: string;
  name: string;
  barcode: string;
  /** Instant of the worker's most recent scan of this product. */
  scannedAt: string;
}

export interface LiveWorker {
  user: AnalyticsUserRef;
  status: LiveWorkerStatus;
  /** Distinct products this worker scanned or changed the quantity of. */
  lines: number;
  /** Net units: added minus removed over the worker's quantity operations. */
  units: number;
  unitsAdded: number;
  unitsRemoved: number;
  scans: number;
  /** Scans in the last 10 minutes. */
  scansLast10: number;
  /** Scans per hour from the worker's first scan until now (until the last scan once idle); the span is at least 10 minutes. Null without scans. */
  scansPerHourSession: number | null;
  /** Scans in the last 30 minutes × 2. */
  scansPerHourLast30: number;
  firstScanAt: string | null;
  lastScanAt: string | null;
  /** The 3 products scanned most recently (distinct), newest first. */
  lastProducts: LiveProduct[];
  /** Scans per 10-minute bucket, aligned with `LiveCountResponse.buckets`. */
  series: number[];
}

export interface LiveBucket {
  /** Start of the 10-minute bucket (UTC instant). */
  start: string;
  /** `HH:MM` in the business timezone. */
  label: string;
}

export interface LiveSessionRef {
  id: string;
  name: string;
  status: 'ACTIVE' | 'COMPLETED' | 'ARCHIVED';
  startedAt: string;
  endedAt: string | null;
}

export interface LiveKpis {
  /** Distinct products counted in the session by anyone. */
  lines: number;
  /** Net units over all workers. */
  units: number;
  /** Total scans of the session. */
  scans: number;
  workersActive: number;
  workersTotal: number;
  scansLast10Min: number;
}

export interface LiveCountResponse {
  /** Null when there is no active session (and none was asked for): the empty state. */
  session: LiveSessionRef | null;
  generatedAt: string;
  timezone: string;
  elapsedSeconds: number;
  kpis: LiveKpis;
  buckets: LiveBucket[];
  workers: LiveWorker[];
}
