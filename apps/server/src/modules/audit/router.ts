import { Router } from 'express';
import { z } from 'zod';
import { auditListQuerySchema, idSchema, myActivityQuerySchema } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { route } from '../../http/route.js';
import { auditService } from './service.js';

/**
 * `GET /api/audit/mine?limit=50` for ANY logged-in user (mounted behind `requireAuth` only, BEFORE the admin audit router in
 * app.ts): the caller's own recent events, newest first, as `{ items: ActivityDto[] }` with no ip / deviceId / authSessionId / meta.
 */
export function createAuditMineRouter(ctx: AppContext): Router {
  const router = Router();
  router.get(
    '/',
    route({ query: myActivityQuerySchema }, async ({ query, actor }) => ({
      items: await auditService.listMine(ctx.prisma, actor.userId, query.limit),
    })),
  );
  return router;
}

/**
 * READ-ONLY audit endpoints (mounted behind requireAdmin in app.ts).
 * There are intentionally no POST/PUT/PATCH/DELETE routes: audit rows are written
 * only by `auditService.record` inside the transaction of the operation they describe.
 */
export function createAuditRouter(ctx: AppContext): Router {
  const router = Router();

  router.get(
    '/',
    route({ query: auditListQuerySchema }, ({ query }) => auditService.list(ctx.prisma, query)),
  );

  router.get(
    '/:id',
    route({ params: z.object({ id: idSchema }) }, ({ params }) => auditService.getDetail(ctx.prisma, params.id)),
  );

  return router;
}
