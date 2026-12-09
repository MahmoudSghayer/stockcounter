import type { AnalyticsFilterQuery, AuditAction } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { getSetting } from '../../db/app-settings.js';
import type { Db } from '../../db/types.js';
import { Prisma } from '../../generated/prisma/client.js';
import { OUTSIDE_THE_TRASH } from '../audit/service.js';
import { resolveRange, resolveTimezone } from './time.js';
import type { ResolvedRange } from './time.js';

/** The shared filter after validation: an absolute range plus the optional narrowing fields. */
export interface ResolvedFilter {
  range: ResolvedRange;
  userId?: string | undefined;
  countSessionId?: string | undefined;
  actions?: AuditAction[] | undefined;
  barcode?: string | undefined;
  /** false (the default of the API): events of inventory sessions in the trash are not counted. */
  includeDeleted: boolean;
}

export async function businessTimezone(db: Db): Promise<string> {
  return resolveTimezone(await getSetting(db, 'app.timezone'));
}

/** Validated query → absolute filter. `now` comes from the app clock, so tests can pin "today". */
export async function resolveFilter(ctx: AppContext, query: AnalyticsFilterQuery): Promise<ResolvedFilter> {
  const timezone = await businessTimezone(ctx.prisma);
  const range = resolveRange(
    { preset: query.preset, from: query.from, to: query.to },
    ctx.now(),
    timezone,
  );
  return {
    range,
    userId: query.userId,
    countSessionId: query.countSessionId,
    actions: query.action && query.action.length > 0 ? query.action : undefined,
    barcode: query.barcode,
    includeDeleted: query.includeDeleted,
  };
}

/** The same filter for one specific user (user detail pages). */
export function forUser(filter: ResolvedFilter, userId: string): ResolvedFilter {
  return { ...filter, userId };
}

/**
 * `WHERE ...` over `"AuditEvent"` for the raw aggregate queries (or nothing).
 *
 * Dates compare as epoch SECONDS (`unixepoch` on the stored ISO text, robust to the text format); the range bounds are
 * whole seconds in practice (local midnights), and a custom ISO bound is applied at second resolution.
 */
export function sqlWhere(filter: ResolvedFilter): Prisma.Sql {
  const conditions: Prisma.Sql[] = [];
  const { from, to } = filter.range;
  if (from) conditions.push(Prisma.sql`unixepoch("createdAt") >= ${Math.floor(from.getTime() / 1000)}`);
  if (to) conditions.push(Prisma.sql`unixepoch("createdAt") < ${Math.floor(to.getTime() / 1000)}`);
  if (filter.userId) conditions.push(Prisma.sql`"userId" = ${filter.userId}`);
  if (filter.countSessionId) conditions.push(Prisma.sql`"countSessionId" = ${filter.countSessionId}`);
  if (filter.actions) conditions.push(Prisma.sql`"action" IN (${Prisma.join(filter.actions)})`);
  if (filter.barcode) conditions.push(Prisma.sql`"barcode" = ${filter.barcode}`);
  if (!filter.includeDeleted) {
    conditions.push(
      Prisma.sql`("countSessionId" IS NULL OR "countSessionId" NOT IN (SELECT "id" FROM "CountSession" WHERE "deletedAt" IS NOT NULL))`,
    );
  }
  return conditions.length > 0 ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
}

/** The same filter as a Prisma `where` (event lists: timeline and the audit-log export). */
export function prismaWhere(filter: ResolvedFilter): Prisma.AuditEventWhereInput {
  const and: Prisma.AuditEventWhereInput[] = [];
  const { from, to } = filter.range;
  if (from || to) {
    and.push({ createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) } });
  }
  if (filter.userId) and.push({ userId: filter.userId });
  if (filter.countSessionId) and.push({ countSessionId: filter.countSessionId });
  if (filter.actions) and.push({ action: { in: filter.actions } });
  if (filter.barcode) and.push({ barcode: filter.barcode });
  if (!filter.includeDeleted) and.push(OUTSIDE_THE_TRASH);
  return and.length > 0 ? { AND: and } : {};
}

/** Plain-JSON description of the filter, stored in the REPORT_EXPORT audit event and shown on the "Info" sheet. */
export function describeFilter(filter: ResolvedFilter): Record<string, unknown> {
  return {
    preset: filter.range.preset,
    from: filter.range.from ? filter.range.from.toISOString() : null,
    to: filter.range.to ? filter.range.to.toISOString() : null,
    timezone: filter.range.timezone,
    userId: filter.userId ?? null,
    countSessionId: filter.countSessionId ?? null,
    actions: filter.actions ?? null,
    barcode: filter.barcode ?? null,
    includeDeleted: filter.includeDeleted,
  };
}
