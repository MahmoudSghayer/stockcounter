import { categoryOfAction, emptyAnalyticsMetrics } from '@stockcounter/shared';
import type {
  AnalyticsCharts,
  AnalyticsChartsResponse,
  AnalyticsKpisResponse,
  AnalyticsMetrics,
  AnalyticsUserRef,
  AuditAction,
  AuditMethod,
  CategoryCountPoint,
  DailyPoint,
  HeatmapCell,
  HourOfDayPoint,
  TimelineEntry,
  TimelineQuery,
  TimelineResponse,
  UserComparisonQuery,
  UserComparisonResponse,
  UserComparisonRow,
  UserDetailResponse,
} from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import type { Db } from '../../db/types.js';
import { Errors } from '../../errors.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { computeTotals } from '../count-sessions/service.js';
import { forUser, prismaWhere } from './filter.js';
import type { ResolvedFilter } from './filter.js';
import { loadActionCounts, loadHourBuckets, loadMetrics } from './queries.js';
import type { HourBucket, MetricsResult } from './queries.js';
import { eachDay, localParts, localTimeString, toRangeDto } from './time.js';
import type { ResolvedRange } from './time.js';

// --- users -------------------------------------------------------------------------------------------------

interface UserRow {
  id: string;
  username: string;
  displayName: string;
  isActive: boolean;
}

const toUserRef = (user: UserRow): AnalyticsUserRef => ({
  id: user.id,
  username: user.username,
  displayName: user.displayName,
  isActive: user.isActive,
});

async function requireUserRow(db: Db, id: string) {
  const user = await db.user.findUnique({ where: { id } });
  if (!user) throw Errors.notFound('User');
  return user;
}

// --- charts ------------------------------------------------------------------------------------------------

/** First and last local day to draw: the range when it is bounded, else the days that have data. */
function dayWindow(range: ResolvedRange, dataDates: string[]): string[] {
  const sorted = [...dataDates].sort();
  const first = range.from ? localParts(range.from, range.timezone).date : sorted[0];
  const last = range.to
    ? localParts(new Date(range.to.getTime() - 1), range.timezone).date
    : (sorted[sorted.length - 1] ?? first);
  if (!first || !last || first > last) return [];
  return eachDay(first, last);
}

/** Turn UTC-hour buckets into local days, hours of the day and the weekday × hour grid. */
export function buildTimeSeries(
  buckets: HourBucket[],
  range: ResolvedRange,
): Pick<AnalyticsCharts, 'daily' | 'hourOfDay' | 'heatmap'> {
  const tz = range.timezone;
  const days = new Map<string, DailyPoint>();
  const hours: HourOfDayPoint[] = Array.from({ length: 24 }, (_, hour) => ({ hour, scans: 0, actions: 0 }));
  const grid = new Map<number, HeatmapCell>();
  const dataDates: string[] = [];

  for (const bucket of buckets) {
    const local = localParts(new Date(bucket.hourUtc), tz);
    dataDates.push(local.date);

    let day = days.get(local.date);
    if (!day) {
      day = emptyDay(local.date);
      days.set(local.date, day);
    }
    day.scans += bucket.scans;
    day.cameraScans += bucket.cameraScans;
    day.manualScans += bucket.manualScans;
    day.quantityOperations += bucket.quantityOperations;
    day.unitsAdded += bucket.unitsAdded;
    day.unitsRemoved += bucket.unitsRemoved;
    day.netUnits = day.unitsAdded - day.unitsRemoved;
    day.actions += bucket.actions;

    const slot = hours[local.hour];
    if (slot) {
      slot.scans += bucket.scans;
      slot.actions += bucket.actions;
    }

    const key = local.weekday * 24 + local.hour;
    const cell = grid.get(key) ?? { weekday: local.weekday, hour: local.hour, actions: 0 };
    cell.actions += bucket.actions;
    grid.set(key, cell);
  }

  const daily = dayWindow(range, dataDates).map((date) => days.get(date) ?? emptyDay(date));
  // A bucket outside the window (cannot happen for a bounded range) must not vanish silently.
  for (const [date, point] of days) if (!daily.some((d) => d.date === date)) daily.push(point);
  daily.sort((a, b) => a.date.localeCompare(b.date));

  const heatmap = [...grid.values()].filter((c) => c.actions > 0).sort((a, b) => a.weekday - b.weekday || a.hour - b.hour);
  return { daily, hourOfDay: hours, heatmap };
}

function emptyDay(date: string): DailyPoint {
  return {
    date,
    scans: 0,
    cameraScans: 0,
    manualScans: 0,
    quantityOperations: 0,
    unitsAdded: 0,
    unitsRemoved: 0,
    netUnits: 0,
    actions: 0,
  };
}

async function buildCharts(db: Db, filter: ResolvedFilter, metrics: MetricsResult): Promise<AnalyticsCharts> {
  const [buckets, actionCounts] = await Promise.all([loadHourBuckets(db, filter), loadActionCounts(db, filter)]);
  const series = buildTimeSeries(buckets, filter.range);

  const userIds = [...metrics.perUser.keys()];
  const users = userIds.length > 0 ? await db.user.findMany({ where: { id: { in: userIds } } }) : [];
  const scansPerUser = users
    .map((user) => ({
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      scans: metrics.perUser.get(user.id)?.scans ?? 0,
    }))
    .sort((a, b) => b.scans - a.scans || a.displayName.localeCompare(b.displayName));

  const categoryTotals = new Map<CategoryCountPoint['category'], number>();
  for (const { action, count } of actionCounts) {
    const category = categoryOfAction(action);
    categoryTotals.set(category, (categoryTotals.get(category) ?? 0) + count);
  }
  const categories = [...categoryTotals.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);

  return { scansPerUser, ...series, actions: actionCounts, categories };
}

// --- endpoints ---------------------------------------------------------------------------------------------

/** Global KPI cards (SPEC §11A). */
export async function getKpis(ctx: AppContext, filter: ResolvedFilter): Promise<AnalyticsKpisResponse> {
  const db = ctx.prisma;
  const [metrics, registered, activeAccounts] = await Promise.all([
    loadMetrics(db, filter),
    db.user.count(),
    db.user.count({ where: { isActive: true } }),
  ]);

  // The inventory value is the CURRENT stock of one session: the filtered one, else the ACTIVE one, else the newest.
  // A session in the trash is only considered with `includeDeleted`.
  const visible = filter.includeDeleted ? {} : { deletedAt: null };
  const session = filter.countSessionId
    ? await db.countSession.findFirst({ where: { id: filter.countSessionId, ...visible } })
    : ((await db.countSession.findFirst({ where: { status: 'ACTIVE', ...visible } })) ??
      (await db.countSession.findFirst({ where: visible, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] })));
  let inventory: AnalyticsKpisResponse['inventory'] = null;
  if (session) {
    const totals = (await computeTotals(db, [session.id])).get(session.id);
    inventory = {
      countSessionId: session.id,
      countSessionName: session.name,
      status: session.status,
      products: totals?.productCount ?? 0,
      units: totals?.unitCount ?? 0,
      valueAgorot: totals?.valueAgorot ?? 0,
    };
  }

  return {
    range: toRangeDto(filter.range),
    users: { registered, activeAccounts, withActivity: metrics.perUser.size },
    metrics: metrics.total,
    inventory,
  };
}

type SortValue = string | number | null;

function sortValue(row: UserComparisonRow, key: UserComparisonQuery['sort']): SortValue {
  switch (key) {
    case 'displayName':
      return row.user.displayName.toLocaleLowerCase();
    case 'username':
      return row.user.username;
    case 'lastActivityAt':
      return row.metrics.lastActivityAt ? Date.parse(row.metrics.lastActivityAt) : null;
    case 'avgScansPerHour':
      return row.metrics.avgScansPerHour;
    default:
      return row.metrics[key];
  }
}

function compareSort(a: SortValue, b: SortValue): number {
  if (a === b) return 0;
  if (a === null) return -1; // "no value" sorts below every value
  if (b === null) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

/** Per-user rows for the comparison table (every registered user, zeros included) and the Excel report. */
export async function getUserComparisonRows(
  ctx: AppContext,
  filter: ResolvedFilter,
  sort: UserComparisonQuery['sort'] = 'totalActions',
  order: UserComparisonQuery['order'] = 'desc',
): Promise<{ rows: UserComparisonRow[]; metrics: MetricsResult }> {
  const db = ctx.prisma;
  const [users, metrics] = await Promise.all([
    db.user.findMany({
      where: filter.userId ? { id: filter.userId } : {},
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    }),
    loadMetrics(db, filter),
  ]);
  const rows = users.map<UserComparisonRow>((user) => ({
    user: toUserRef(user),
    metrics: metrics.perUser.get(user.id) ?? emptyAnalyticsMetrics(),
  }));
  const direction = order === 'asc' ? 1 : -1;
  rows.sort(
    (a, b) =>
      direction * compareSort(sortValue(a, sort), sortValue(b, sort)) ||
      a.user.username.localeCompare(b.user.username),
  );
  return { rows, metrics };
}

/** User comparison table (SPEC §11B). */
export async function getUserComparison(
  ctx: AppContext,
  filter: ResolvedFilter,
  query: Pick<UserComparisonQuery, 'sort' | 'order'>,
): Promise<UserComparisonResponse> {
  const { rows } = await getUserComparisonRows(ctx, filter, query.sort, query.order);
  return { range: toRangeDto(filter.range), rows };
}

/** All chart series for the global dashboard (SPEC §11F). */
export async function getCharts(ctx: AppContext, filter: ResolvedFilter): Promise<AnalyticsChartsResponse> {
  const metrics = await loadMetrics(ctx.prisma, filter);
  return { range: toRangeDto(filter.range), charts: await buildCharts(ctx.prisma, filter, metrics) };
}

/** One user's page (SPEC §11C): the metrics and the chart series for that user under the same filter. */
export async function getUserDetail(ctx: AppContext, filter: ResolvedFilter, userId: string): Promise<UserDetailResponse> {
  const db = ctx.prisma;
  const user = await requireUserRow(db, userId);
  const scoped = forUser(filter, userId);
  const metrics = await loadMetrics(db, scoped);
  const charts = await buildCharts(db, scoped, metrics);
  return {
    range: toRangeDto(filter.range),
    user: {
      ...toUserRef(user),
      role: user.role,
      createdAt: user.createdAt.toISOString(),
      lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
    },
    metrics: metrics.perUser.get(userId) ?? emptyAnalyticsMetrics(),
    charts,
  };
}

// --- timeline ----------------------------------------------------------------------------------------------

export const eventInclude = {
  product: { select: { name: true } },
  countSession: { select: { name: true } },
} as const;

export type EventRow = Prisma.AuditEventGetPayload<{ include: typeof eventInclude }>;

function parseJson(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const USER_TARGET_ACTIONS = new Set<AuditAction>([
  'USER_CREATE',
  'USER_UPDATE',
  'USER_ACTIVATE',
  'USER_DEACTIVATE',
  'PASSWORD_RESET',
]);

/** Event rows → readable timeline entries (names of products, sessions and target users resolved). */
export async function toTimelineEntries(db: Db, rows: EventRow[], timezone: string): Promise<TimelineEntry[]> {
  const metas = rows.map((row) => parseJson(row.meta));
  const targetIds = new Set<string>();
  rows.forEach((row, index) => {
    const id = str(metas[index]?.targetUserId);
    if (id && USER_TARGET_ACTIONS.has(row.action as AuditAction)) targetIds.add(id);
  });
  const targets =
    targetIds.size > 0 ? await db.user.findMany({ where: { id: { in: [...targetIds] } }, select: { id: true, displayName: true } }) : [];
  const targetName = new Map(targets.map((user) => [user.id, user.displayName]));

  return rows.map((row, index) => {
    const meta = metas[index];
    const prev = parseJson(row.prevValue);
    const next = parseJson(row.newValue);
    const action = row.action as AuditAction;
    const targetId = str(meta?.targetUserId);
    return {
      id: row.id,
      operationId: row.operationId,
      at: row.createdAt.toISOString(),
      localDate: localParts(row.createdAt, timezone).date,
      localTime: localTimeString(row.createdAt, timezone),
      action,
      method: row.method as AuditMethod | null,
      countSessionId: row.countSessionId,
      countSessionName: row.countSession?.name ?? null,
      productId: row.productId,
      productName: row.product?.name ?? str(next?.name),
      barcode: row.barcode,
      qtyBefore: row.qtyBefore,
      qtyDelta: row.qtyDelta,
      qtyAfter: row.qtyAfter,
      unitsPerScan: row.unitsPerScan,
      priceBeforeAgorot: row.priceBeforeAgorot,
      priceAfterAgorot: row.priceAfterAgorot,
      reason: row.reason,
      targetUserName: targetId && USER_TARGET_ACTIONS.has(action) ? (targetName.get(targetId) ?? null) : null,
      reportName: action === 'REPORT_EXPORT' ? str(meta?.report) : null,
      previousName: action === 'PRODUCT_NAME_CHANGE' ? str(prev?.name) : null,
      newName: action === 'PRODUCT_NAME_CHANGE' ? str(next?.name) : null,
    };
  });
}

/** Events of the filter as readable entries, oldest first or newest first, for the export (`limit` rows at most). */
export async function listTimelineEntries(
  db: Db,
  filter: ResolvedFilter,
  options: { order: 'asc' | 'desc'; skip?: number; take?: number },
): Promise<TimelineEntry[]> {
  const rows = await db.auditEvent.findMany({
    where: prismaWhere(filter),
    orderBy: [{ createdAt: options.order }, { id: options.order }],
    ...(options.skip ? { skip: options.skip } : {}),
    ...(options.take ? { take: options.take } : {}),
    include: eventInclude,
  });
  return toTimelineEntries(db, rows, filter.range.timezone);
}

/** Per-user chronological timeline (SPEC §11E), paged. */
export async function getTimeline(
  ctx: AppContext,
  filter: ResolvedFilter,
  userId: string,
  query: Pick<TimelineQuery, 'order' | 'page' | 'pageSize'>,
): Promise<TimelineResponse> {
  const db = ctx.prisma;
  const user = await requireUserRow(db, userId);
  const scoped = forUser(filter, userId);
  const total = await db.auditEvent.count({ where: prismaWhere(scoped) });
  const items = await listTimelineEntries(db, scoped, {
    order: query.order,
    skip: (query.page - 1) * query.pageSize,
    take: query.pageSize,
  });
  return { items, total, page: query.page, pageSize: query.pageSize, range: toRangeDto(filter.range), user: toUserRef(user) };
}

export type { AnalyticsMetrics };
