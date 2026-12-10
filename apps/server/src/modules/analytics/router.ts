import { Router } from 'express';
import { z } from 'zod';
import {
  XLSX_MIME,
  analyticsExportQuerySchema,
  analyticsFilterSchema,
  analyticsReportSchema,
  idSchema,
  liveQuerySchema,
  timelineQuerySchema,
  userComparisonQuerySchema,
} from '@stockcounter/shared';
import type { Locale } from '@stockcounter/shared';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { withTransaction } from '../../db/transaction.js';
import { route } from '../../http/route.js';
import { auditService } from '../audit/service.js';
import { buildReport } from './exports.js';
import { describeFilter, resolveFilter } from './filter.js';
import { getLive } from './live.js';
import { getCharts, getKpis, getTimeline, getUserComparison, getUserDetail } from './service.js';

const userParams = z.object({ userId: idSchema });
const reportParams = z.object({ report: analyticsReportSchema });

/** `Accept-Language: he-IL,he;q=0.9` → 'he'. Used only when the request has no explicit `lang`. */
function languageFromHeader(header: string | undefined): Locale {
  return header?.trim().toLowerCase().startsWith('en') ? 'en' : 'he';
}

/**
 * `/api/analytics`: ADMIN ONLY (app.ts mounts it behind `requireAuth` + `requireAdmin`). Read-only except that an Excel
 * export writes a REPORT_EXPORT audit event. Every endpoint takes the same filter (`analyticsFilterSchema`) and answers
 * from `AuditEvent` aggregates: see docs/HANDOFF-C.md for the exact metric definitions.
 */
export function createAnalyticsRouter(ctx: AppContext): Router {
  const router = Router();

  router.get('/ping', (_req, res) => {
    res.json({ module: 'analytics', status: 'ok' });
  });

  // Live count-day dashboard: the ACTIVE session (or `sessionId`), per worker, from the audit events.
  router.get(
    '/live',
    route({ query: liveQuerySchema }, ({ query }) => getLive(ctx, query.sessionId)),
  );

  // Global KPI cards (SPEC §11A).
  router.get(
    '/kpis',
    route({ query: analyticsFilterSchema }, async ({ query }) => getKpis(ctx, await resolveFilter(ctx, query))),
  );

  // User comparison table (SPEC §11B). Sortable here (`sort`, `order`) and in the browser.
  router.get(
    '/users',
    route({ query: userComparisonQuerySchema }, async ({ query }) =>
      getUserComparison(ctx, await resolveFilter(ctx, query), { sort: query.sort, order: query.order }),
    ),
  );

  // One user's metrics + charts (SPEC §11C) and chronological timeline (§11E).
  router.get(
    '/users/:userId',
    route({ params: userParams, query: analyticsFilterSchema }, async ({ params, query }) =>
      getUserDetail(ctx, await resolveFilter(ctx, query), params.userId),
    ),
  );
  router.get(
    '/users/:userId/timeline',
    route({ params: userParams, query: timelineQuerySchema }, async ({ params, query }) =>
      getTimeline(ctx, await resolveFilter(ctx, query), params.userId, query),
    ),
  );

  // Every chart series for the global dashboard (SPEC §11F), under the same filter.
  router.get(
    '/charts',
    route({ query: analyticsFilterSchema }, async ({ query }) => getCharts(ctx, await resolveFilter(ctx, query))),
  );

  // Excel exports (SPEC §11G). The REPORT_EXPORT audit event is written BEFORE the file is sent: no unaudited export.
  router.get(
    '/exports/:report',
    route({ params: reportParams, query: analyticsExportQuerySchema }, async ({ params, query, req, res, actor }) => {
      const filter = await resolveFilter(ctx, query);
      const lang: Locale = query.lang ?? languageFromHeader(req.headers['accept-language']);
      const built = await buildReport(ctx, params.report, filter, lang);
      await withTransaction(ctx.prisma, (tx) =>
        auditService.record(tx, {
          operationId: newOperationId(),
          actor,
          action: 'REPORT_EXPORT',
          countSessionId: filter.countSessionId ?? null,
          method: 'MANUAL',
          newValue: { report: params.report, rows: built.rows },
          meta: { report: params.report, rows: built.rows, lang, filter: describeFilter(filter) },
        }),
      );
      res
        .status(200)
        .setHeader('Content-Type', XLSX_MIME)
        .setHeader('Content-Disposition', `attachment; filename="${built.filename}"`)
        .setHeader('Cache-Control', 'no-store')
        .send(built.buffer);
    }),
  );

  return router;
}
