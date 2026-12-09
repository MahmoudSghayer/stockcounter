import type { LoginRequest, MeResponse, UpdatePreferencesInput, UserDto } from '@stockcounter/shared';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/transaction.js';
import { Errors } from '../errors.js';
import { auditService } from '../modules/audit/service.js';
import { toUserDto } from '../modules/users/mappers.js';
import type { Actor } from './actor.js';
import { getDummyHash, verifyPassword } from './password.js';
import type { DeviceMeta } from './session-service.js';
import { createAuthSession, resolveAuthSession } from './session-service.js';
import { newOperationId } from './tokens.js';

export interface LoginResult {
  /** Raw session token: goes into the cookie, is never stored or logged. */
  token: string;
  user: UserDto;
}

/**
 * Verify credentials, create the login session and write LOGIN (or LOGIN_FAILED).
 * - Unknown username: same error and same bcrypt cost as a wrong password (no user enumeration).
 *   No audit row is written because AuditEvent.userId must reference a real user; the
 *   rate limiter (per username + IP) bounds guessing.
 * - Wrong password / disabled account of a REAL user: LOGIN_FAILED with a reason.
 */
export async function login(ctx: AppContext, input: LoginRequest, meta: DeviceMeta): Promise<LoginResult> {
  const user = await ctx.prisma.user.findUnique({ where: { username: input.username } });
  // Always spend one bcrypt comparison, so timing does not reveal whether the user exists.
  const hash = user?.passwordHash ?? (await getDummyHash(ctx.config.bcryptCost));
  const passwordOk = await verifyPassword(input.password, hash);

  if (!user || !passwordOk) {
    if (user) await recordLoginFailure(ctx, user, meta, 'invalid_password');
    else logUnknownUserLogin(input.username, meta);
    throw Errors.invalidCredentials();
  }
  if (!user.isActive) {
    await recordLoginFailure(ctx, user, meta, 'account_disabled');
    throw Errors.accountDisabled();
  }

  return withTransaction(ctx.prisma, async (tx) => {
    const { token, session } = await createAuthSession(ctx, tx, user.id, meta);
    const updated = await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: ctx.now() } });
    await auditService.record(tx, {
      operationId: newOperationId(),
      actor: {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        authSessionId: session.id,
        deviceId: meta.deviceId,
        ip: meta.ip,
      },
      action: 'LOGIN',
      meta: { userAgent: meta.userAgent },
    });
    return { token, user: toUserDto(updated) };
  });
}

/**
 * A failed login for a username that does not exist cannot go into the audit log (AuditEvent.userId must
 * reference a user), so it is written to the SERVER LOG as one JSON line for the operator. The password
 * is never logged; the username is clipped and stripped of control characters (log injection).
 */
function logUnknownUserLogin(username: string, meta: DeviceMeta): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'login_failed_unknown_user',
      at: new Date().toISOString(),
      username: username.replace(/[^\x20-\x7E֐-׿]/g, '?').slice(0, 64),
      ip: meta.ip,
      deviceId: meta.deviceId,
      userAgent: meta.userAgent?.replace(/[^\x20-\x7E]/g, '?').slice(0, 120) ?? null,
    }),
  );
}

async function recordLoginFailure(
  ctx: AppContext,
  user: { id: string; username: string; displayName: string },
  meta: DeviceMeta,
  reason: string,
): Promise<void> {
  // Writes always go through a transaction (see db/client.ts).
  await withTransaction(ctx.prisma, (tx) =>
    auditService.record(tx, {
      operationId: newOperationId(),
      actor: { userId: user.id, username: user.username, displayName: user.displayName, deviceId: meta.deviceId, ip: meta.ip },
      action: 'LOGIN_FAILED',
      reason,
      meta: { userAgent: meta.userAgent },
    }),
  );
}

/** Revoke the session behind `token` (if it is still valid) and write LOGOUT. Always safe to call. */
export async function logout(ctx: AppContext, token: string | undefined, meta: DeviceMeta): Promise<void> {
  const resolved = await resolveAuthSession(ctx, ctx.prisma, token);
  if (!resolved) return;
  const { session, user } = resolved;
  await withTransaction(ctx.prisma, async (tx, after) => {
    await tx.authSession.update({ where: { id: session.id }, data: { revokedAt: ctx.now() } });
    await auditService.record(tx, {
      operationId: newOperationId(),
      actor: {
        userId: user.id,
        username: user.username,
        displayName: user.displayName,
        authSessionId: session.id,
        deviceId: meta.deviceId ?? session.deviceId,
        ip: meta.ip,
      },
      action: 'LOGOUT',
    });
    after.defer(() => ctx.realtime.disconnectAuthSession(session.id));
  });
}

export async function getMe(ctx: AppContext, actor: Actor): Promise<MeResponse> {
  const [user, session] = await Promise.all([
    ctx.prisma.user.findUnique({ where: { id: actor.userId } }),
    ctx.prisma.authSession.findUnique({ where: { id: actor.authSessionId } }),
  ]);
  if (!user || !session) throw Errors.unauthenticated();
  const idleExpiry = session.lastSeenAt.getTime() + ctx.config.sessionIdleMs;
  return {
    user: toUserDto(user),
    session: {
      expiresAt: session.expiresAt.toISOString(),
      idleExpiresAt: new Date(Math.min(idleExpiry, session.expiresAt.getTime())).toISOString(),
    },
  };
}

/** Save the caller's own language/theme. Not an inventory action, so it is not audited. */
export async function updatePreferences(
  ctx: AppContext,
  actor: Actor,
  input: UpdatePreferencesInput,
): Promise<UserDto> {
  const updated = await withTransaction(ctx.prisma, (tx) =>
    tx.user.update({
      where: { id: actor.userId },
      data: {
        ...(input.locale ? { locale: input.locale } : {}),
        ...(input.theme ? { theme: input.theme } : {}),
      },
    }),
  );
  return toUserDto(updated);
}

export const authService = { login, logout, getMe, updatePreferences };
