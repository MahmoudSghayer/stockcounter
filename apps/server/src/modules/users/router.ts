import { Router } from 'express';
import { z } from 'zod';
import { createUserSchema, idSchema, resetPasswordSchema, updateUserSchema } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { route } from '../../http/route.js';
import { usersService } from './service.js';

const idParams = z.object({ id: idSchema });
const sessionParams = z.object({ id: idSchema, sessionId: z.string().min(1).max(128) });
const historyQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });

/** `/api/users`: ADMIN ONLY (app.ts mounts it behind `requireAuth` + `requireAdmin`). Every action is audited. */
export function createUsersRouter(ctx: AppContext): Router {
  const router = Router();

  router.get(
    '/',
    route({}, async () => ({ users: await usersService.listUsers(ctx) })),
  );

  router.post(
    '/',
    route(
      { body: createUserSchema },
      async ({ body, actor }) => ({ user: await usersService.createUser(ctx, actor, body) }),
      { status: 201 },
    ),
  );

  router.get(
    '/:id',
    route({ params: idParams }, async ({ params }) => ({ user: await usersService.getUser(ctx, params.id) })),
  );

  router.patch(
    '/:id',
    route({ params: idParams, body: updateUserSchema }, async ({ params, body, actor }) => ({
      user: await usersService.updateUser(ctx, actor, params.id, body),
    })),
  );

  router.post(
    '/:id/reset-password',
    route({ params: idParams, body: resetPasswordSchema }, async ({ params, body, actor }) => ({
      ok: true,
      ...(await usersService.resetPassword(ctx, actor, params.id, body)),
    })),
  );

  router.post(
    '/:id/deactivate',
    route({ params: idParams }, async ({ params, actor }) => ({
      user: await usersService.setUserActive(ctx, actor, params.id, false),
    })),
  );

  router.post(
    '/:id/activate',
    route({ params: idParams }, async ({ params, actor }) => ({
      user: await usersService.setUserActive(ctx, actor, params.id, true),
    })),
  );

  router.get(
    '/:id/login-history',
    route({ params: idParams, query: historyQuery }, async ({ params, query }) => ({
      items: await usersService.getLoginHistory(ctx, params.id, query.limit),
    })),
  );

  router.get(
    '/:id/sessions',
    route({ params: idParams }, async ({ params, actor }) => ({
      sessions: await usersService.listActiveSessions(ctx, actor, params.id),
    })),
  );

  router.post(
    '/:id/sessions/:sessionId/revoke',
    route({ params: sessionParams }, async ({ params, actor }) => {
      await usersService.revokeSession(ctx, actor, params.id, params.sessionId);
      return { ok: true };
    }),
  );

  return router;
}
