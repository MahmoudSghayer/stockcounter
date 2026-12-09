import type { Request, RequestHandler } from 'express';
import { DEVICE_ID_HEADER, deviceIdSchema } from '@stockcounter/shared';
import type { AppContext } from '../context.js';
import { asyncHandler } from '../http/route.js';
import { Errors } from '../errors.js';
import type { Actor } from './actor.js';
import { readSessionToken } from './cookies.js';
import type { DeviceMeta, ResolvedAuthSession } from './session-service.js';
import { resolveAuthSession } from './session-service.js';

/** `::ffff:127.0.0.1` → `127.0.0.1` */
export function normalizeIp(ip: string | undefined): string | null {
  if (!ip) return null;
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

/** Network/device facts of a request. `deviceId` is informational only (never used for authorization). */
export function getRequestMeta(req: Pick<Request, 'ip' | 'get'>): DeviceMeta {
  const rawDevice = req.get(DEVICE_ID_HEADER);
  const parsedDevice = deviceIdSchema.safeParse(rawDevice);
  return {
    ip: normalizeIp(req.ip),
    userAgent: req.get('user-agent')?.slice(0, 300) ?? null,
    deviceId: parsedDevice.success ? parsedDevice.data : null,
  };
}

export function buildActor(resolved: ResolvedAuthSession, meta: DeviceMeta): Actor {
  return {
    userId: resolved.user.id,
    username: resolved.user.username,
    displayName: resolved.user.displayName,
    role: resolved.user.role as Actor['role'],
    authSessionId: resolved.session.id,
    deviceId: meta.deviceId ?? resolved.session.deviceId,
    ip: meta.ip,
    userAgent: meta.userAgent,
  };
}

/**
 * Authenticate the request from the session cookie and set `req.actor`.
 * The identity ALWAYS comes from the server-side session, never from the request body.
 * Responds 401 UNAUTHENTICATED for a missing, unknown, revoked or expired session.
 */
export function requireAuth(ctx: AppContext): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    const token = readSessionToken(req.headers.cookie);
    const resolved = await resolveAuthSession(ctx, ctx.prisma, token);
    if (!resolved) throw Errors.unauthenticated();
    req.actor = buildActor(resolved, getRequestMeta(req));
    next();
  });
}

/** Use AFTER `requireAuth`. Responds 403 FORBIDDEN unless the actor is an ADMIN. */
export const requireAdmin: RequestHandler = (req, _res, next) => {
  if (!req.actor) {
    next(Errors.unauthenticated());
    return;
  }
  if (req.actor.role !== 'ADMIN') {
    next(Errors.forbidden());
    return;
  }
  next();
};
