import { Router } from 'express';
import { z } from 'zod';
import {
  countSessionListQuerySchema,
  countSessionTransitionSchema,
  createCountSessionSchema,
  idSchema,
  reviewDoubleCountSchema,
} from '@stockcounter/shared';
import { requireAdmin } from '../../auth/middleware.js';
import type { AppContext } from '../../context.js';
import { Errors } from '../../errors.js';
import { route } from '../../http/route.js';
import { listDoubleCounts, reviewDoubleCount } from './double-count.js';
import { countSessionsService } from './service.js';

const idParams = z.object({ id: idSchema });

/** `/api/count-sessions` (behind `requireAuth`). */
export function createCountSessionsRouter(ctx: AppContext): Router {
  const router = Router();

  router.get(
    '/',
    route({ query: countSessionListQuerySchema }, ({ query, actor }) => {
      // The trash (`?deleted=1`) is for administrators; everything else is open to every logged-in user.
      if (query.deleted && actor.role !== 'ADMIN') throw Errors.forbidden();
      return countSessionsService.listSessions(ctx, query);
    }),
  );

  // Must be registered before `/:id`.
  router.get(
    '/active',
    route({}, async () => ({ session: await countSessionsService.getActiveSessionDto(ctx) })),
  );

  router.get(
    '/:id',
    route({ params: idParams }, async ({ params }) => ({
      session: await countSessionsService.getSessionDto(ctx.prisma, params.id),
    })),
  );

  // The products two or more workers counted (ADMIN only). The "reviewed" toggle writes an audit event and never a quantity.
  router.get(
    '/:id/double-counts',
    requireAdmin,
    route({ params: idParams }, ({ params }) => listDoubleCounts(ctx, params.id)),
  );
  router.post(
    '/:id/double-counts/:productId/review',
    requireAdmin,
    route({ params: z.object({ id: idSchema, productId: idSchema }), body: reviewDoubleCountSchema }, async ({ params, body, actor }) => {
      const { result, replayed } = await reviewDoubleCount(ctx, actor, params.id, params.productId, body);
      return { ...result, replayed };
    }),
  );

  // Creating, completing, reopening and archiving inventory sessions is ADMIN only; reading them is open to every
  // logged-in user (a worker sees the sessions read-only).
  router.post(
    '/',
    requireAdmin,
    route({ body: createCountSessionSchema }, async ({ body, actor, res }) => {
      const { result, status, replayed } = await countSessionsService.createSession(ctx, actor, body);
      res.status(replayed ? 200 : status).json({ ...result, replayed });
    }),
  );

  for (const kind of ['complete', 'reopen', 'archive'] as const) {
    router.post(
      `/:id/${kind}`,
      requireAdmin,
      route({ params: idParams, body: countSessionTransitionSchema }, async ({ params, body, actor }) => {
        const { result, replayed } = await countSessionsService.transitionSession(ctx, actor, params.id, kind, body);
        return { ...result, replayed };
      }),
    );
  }

  // Move to the trash / take out of it (soft delete). ADMIN only.
  for (const kind of ['delete', 'restore'] as const) {
    router.post(
      `/:id/${kind}`,
      requireAdmin,
      route({ params: idParams, body: countSessionTransitionSchema }, async ({ params, body, actor }) => {
        const { result, replayed } = await countSessionsService.trashSession(ctx, actor, params.id, kind, body);
        return { ...result, replayed };
      }),
    );
  }

  return router;
}
