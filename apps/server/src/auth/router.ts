import { Router } from 'express';
import { SESSION_COOKIE_NAME, loginRequestSchema, updatePreferencesSchema } from '@stockcounter/shared';
import type { LoginResponse } from '@stockcounter/shared';
import type { AppContext } from '../context.js';
import { route } from '../http/route.js';
import { readSessionToken, sessionClearCookieOptions, sessionCookieOptions } from './cookies.js';
import { getRequestMeta, requireAuth } from './middleware.js';
import { createLoginIpRateLimiter, createLoginRateLimiter } from './rate-limit.js';
import { authService } from './service.js';

/** `/api/auth`: login (public, rate-limited), logout (always safe), me and preferences (authenticated). */
export function createAuthRouter(ctx: AppContext): Router {
  const router = Router();
  const authenticate = requireAuth(ctx);

  router.post(
    '/login',
    createLoginIpRateLimiter(ctx.config),
    createLoginRateLimiter(ctx.config),
    route({ body: loginRequestSchema }, async ({ req, res, body }) => {
      const { token, user } = await authService.login(ctx, body, getRequestMeta(req));
      res.cookie(SESSION_COOKIE_NAME, token, sessionCookieOptions(ctx.config, req));
      const response: LoginResponse = { user };
      return response;
    }),
  );

  router.post(
    '/logout',
    route({}, async ({ req, res }) => {
      await authService.logout(ctx, readSessionToken(req.headers.cookie), getRequestMeta(req));
      res.clearCookie(SESSION_COOKIE_NAME, sessionClearCookieOptions(ctx.config, req));
      return { ok: true };
    }),
  );

  router.get(
    '/me',
    authenticate,
    route({}, ({ actor }) => authService.getMe(ctx, actor)),
  );

  router.patch(
    '/preferences',
    authenticate,
    route({ body: updatePreferencesSchema }, async ({ body, actor }) => ({
      user: await authService.updatePreferences(ctx, actor, body),
    })),
  );

  return router;
}
