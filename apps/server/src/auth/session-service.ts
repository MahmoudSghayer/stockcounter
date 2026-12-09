import type { AppContext } from '../context.js';
import type { Db, Prisma } from '../db/types.js';
import { generateSessionToken, hashSessionToken } from './tokens.js';

type TimeCtx = Pick<AppContext, 'config' | 'now'>;

export type AuthSessionRow = Prisma.AuthSessionGetPayload<object>;
export type UserRow = Prisma.UserGetPayload<object>;

export interface DeviceMeta {
  ip: string | null;
  userAgent: string | null;
  deviceId: string | null;
}

/** `lastSeenAt` is refreshed at most this often, so a burst of requests is not a burst of writes. */
export const LAST_SEEN_TOUCH_MS = 60_000;

/**
 * Create a login session. Returns the RAW token (goes into the cookie, never stored)
 * and the stored row, whose `id` is sha256(token).
 */
export async function createAuthSession(
  ctx: TimeCtx,
  db: Db,
  userId: string,
  meta: DeviceMeta,
): Promise<{ token: string; session: AuthSessionRow }> {
  const token = generateSessionToken();
  const now = ctx.now();
  const session = await db.authSession.create({
    data: {
      id: hashSessionToken(token),
      userId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      deviceId: meta.deviceId,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + ctx.config.sessionAbsoluteMs),
    },
  });
  return { token, session };
}

export interface ResolvedAuthSession {
  session: AuthSessionRow;
  user: UserRow;
}

/** Why a session is not usable (for tests and diagnostics). */
export function sessionProblem(
  ctx: TimeCtx,
  session: AuthSessionRow,
  user: UserRow,
): 'revoked' | 'expired' | 'idle' | 'disabled' | null {
  const now = ctx.now().getTime();
  if (session.revokedAt) return 'revoked';
  if (session.expiresAt.getTime() <= now) return 'expired';
  if (now - session.lastSeenAt.getTime() > ctx.config.sessionIdleMs) return 'idle';
  if (!user.isActive) return 'disabled';
  return null;
}

/**
 * Look up a cookie token. Returns null if the token is unknown, revoked, past its
 * absolute expiry, idle for too long, or the user is deactivated. Slides the idle
 * window by touching `lastSeenAt` (throttled).
 */
export async function resolveAuthSession(
  ctx: TimeCtx,
  db: Db,
  token: string | undefined,
): Promise<ResolvedAuthSession | null> {
  if (!token) return null;
  const session = await db.authSession.findUnique({
    where: { id: hashSessionToken(token) },
    include: { user: true },
  });
  if (!session) return null;
  const { user, ...row } = session;
  if (sessionProblem(ctx, row, user) !== null) return null;

  const now = ctx.now();
  if (now.getTime() - row.lastSeenAt.getTime() >= LAST_SEEN_TOUCH_MS) {
    try {
      await db.authSession.update({ where: { id: row.id }, data: { lastSeenAt: now } });
      row.lastSeenAt = now;
    } catch {
      // Touching is best-effort; a busy database must not log the user out.
    }
  }
  return { session: row, user };
}

/** Revoke the given login sessions (only those still active). Returns the ids that were revoked. */
export async function revokeAuthSessions(
  ctx: Pick<AppContext, 'now'>,
  db: Db,
  where: Prisma.AuthSessionWhereInput,
): Promise<string[]> {
  const active = await db.authSession.findMany({
    where: { AND: [where, { revokedAt: null }] },
    select: { id: true },
  });
  if (active.length === 0) return [];
  const ids = active.map((s) => s.id);
  await db.authSession.updateMany({ where: { id: { in: ids } }, data: { revokedAt: ctx.now() } });
  return ids;
}
