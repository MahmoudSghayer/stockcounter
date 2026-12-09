import type {
  AuthSessionDto,
  CreateUserInput,
  LoginHistoryItem,
  ResetPasswordInput,
  Role,
  UpdateUserInput,
  UserDto,
} from '@stockcounter/shared';
import type { Actor } from '../../auth/actor.js';
import { hashPassword } from '../../auth/password.js';
import { revokeAuthSessions } from '../../auth/session-service.js';
import { newOperationId } from '../../auth/tokens.js';
import type { AppContext } from '../../context.js';
import { isUniqueViolation } from '../../db/prisma-errors.js';
import { withTransaction } from '../../db/transaction.js';
import type { Db } from '../../db/types.js';
import { Errors } from '../../errors.js';
import { auditService } from '../audit/service.js';
import { toAuthSessionDto, toUserDto } from './mappers.js';

/** `details.reason` of the 422 answers that protect the last administrator (the web shows a specific message). */
const LAST_ADMIN = 'LAST_ADMIN';

async function requireUser(db: Db, id: string) {
  const user = await db.user.findUnique({ where: { id } });
  if (!user) throw Errors.notFound('User');
  return user;
}

export async function listUsers(ctx: AppContext): Promise<UserDto[]> {
  const users = await ctx.prisma.user.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  return users.map(toUserDto);
}

export async function getUser(ctx: AppContext, id: string): Promise<UserDto> {
  return toUserDto(await requireUser(ctx.prisma, id));
}

/** Admin creates a user. Audited as USER_CREATE (the password is never logged). */
export async function createUser(ctx: AppContext, actor: Actor, input: CreateUserInput): Promise<UserDto> {
  const passwordHash = await hashPassword(input.password, ctx.config.bcryptCost);
  try {
    return await withTransaction(ctx.prisma, async (tx) => {
      const user = await tx.user.create({
        data: {
          username: input.username,
          displayName: input.displayName,
          passwordHash,
          role: input.role,
          locale: input.locale ?? 'he',
        },
      });
      await auditService.record(tx, {
        operationId: newOperationId(),
        actor,
        action: 'USER_CREATE',
        newValue: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
        meta: { targetUserId: user.id },
      });
      return toUserDto(user);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw Errors.conflict('Username is already taken');
    throw error;
  }
}

/**
 * Create a user WITHOUT an authenticated admin (CLI `create-admin`, dev seed). The new
 * user is recorded as the actor of its own USER_CREATE event, tagged `meta.via`.
 */
export async function createUserFromScript(
  ctx: Pick<AppContext, 'config' | 'prisma'>,
  input: CreateUserInput,
  via: string,
): Promise<UserDto> {
  const passwordHash = await hashPassword(input.password, ctx.config.bcryptCost);
  try {
    return await withTransaction(ctx.prisma, async (tx) => {
      const user = await tx.user.create({
        data: {
          username: input.username,
          displayName: input.displayName,
          passwordHash,
          role: input.role,
          locale: input.locale ?? 'he',
        },
      });
      await auditService.record(tx, {
        operationId: newOperationId(),
        actor: { userId: user.id, username: user.username, displayName: user.displayName },
        action: 'USER_CREATE',
        newValue: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
        meta: { targetUserId: user.id, via },
      });
      return toUserDto(user);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw Errors.conflict(`Username "${input.username}" is already taken`);
    throw error;
  }
}

export async function updateUser(ctx: AppContext, actor: Actor, id: string, input: UpdateUserInput): Promise<UserDto> {
  try {
    return await withTransaction(ctx.prisma, async (tx) => {
      const before = await requireUser(tx, id);
      const data: { username?: string; displayName?: string; role?: Role } = {};
      const prevValue: Record<string, string> = {};
      const newValue: Record<string, string> = {};
      if (input.role !== undefined && input.role !== before.role) {
        // The last active administrator can never be demoted (the system would have nobody left to manage it).
        if (before.role === 'ADMIN' && before.isActive) {
          const otherAdmins = await tx.user.count({ where: { role: 'ADMIN', isActive: true, NOT: { id } } });
          if (otherAdmins === 0) {
            throw Errors.unprocessable('You cannot demote the last active administrator', { reason: LAST_ADMIN });
          }
        }
        data.role = input.role;
        prevValue.role = before.role;
        newValue.role = input.role;
      }
      if (input.username !== undefined && input.username !== before.username) {
        data.username = input.username;
        prevValue.username = before.username;
        newValue.username = input.username;
      }
      if (input.displayName !== undefined && input.displayName !== before.displayName) {
        data.displayName = input.displayName;
        prevValue.displayName = before.displayName;
        newValue.displayName = input.displayName;
      }
      if (Object.keys(data).length === 0) return toUserDto(before);
      const updated = await tx.user.update({ where: { id }, data });
      await auditService.record(tx, {
        operationId: newOperationId(),
        actor,
        action: 'USER_UPDATE',
        prevValue,
        newValue,
        meta: { targetUserId: id },
      });
      return toUserDto(updated);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw Errors.conflict('Username is already taken');
    throw error;
  }
}

/** Set a new password, revoke the user's other login sessions and audit PASSWORD_RESET (no password data). */
export async function resetPassword(
  ctx: AppContext,
  actor: Actor,
  id: string,
  input: ResetPasswordInput,
): Promise<{ sessionsRevoked: number }> {
  const passwordHash = await hashPassword(input.newPassword, ctx.config.bcryptCost);
  return withTransaction(ctx.prisma, async (tx, after) => {
    await requireUser(tx, id);
    await tx.user.update({ where: { id }, data: { passwordHash } });
    // An admin resetting their own password keeps the session they are using.
    const revoked = await revokeAuthSessions(ctx, tx, {
      userId: id,
      ...(id === actor.userId ? { NOT: { id: actor.authSessionId } } : {}),
    });
    await auditService.record(tx, {
      operationId: newOperationId(),
      actor,
      action: 'PASSWORD_RESET',
      meta: { targetUserId: id, sessionsRevoked: revoked.length },
    });
    after.defer(() => {
      for (const sessionId of revoked) ctx.realtime.disconnectAuthSession(sessionId);
    });
    return { sessionsRevoked: revoked.length };
  });
}

/**
 * Activate or deactivate. Deactivating revokes every login session and disconnects the
 * user's sockets. You cannot deactivate yourself or the last active admin.
 */
export async function setUserActive(ctx: AppContext, actor: Actor, id: string, active: boolean): Promise<UserDto> {
  return withTransaction(ctx.prisma, async (tx, after) => {
    const user = await requireUser(tx, id);
    if (user.isActive === active) return toUserDto(user);
    if (!active) {
      if (id === actor.userId) throw Errors.unprocessable('You cannot deactivate your own account', { reason: 'SELF_DEACTIVATE' });
      const otherAdmins = await tx.user.count({ where: { role: 'ADMIN', isActive: true, NOT: { id } } });
      if (user.role === 'ADMIN' && otherAdmins === 0) {
        throw Errors.unprocessable('You cannot deactivate the last active administrator', { reason: LAST_ADMIN });
      }
    }
    const updated = await tx.user.update({ where: { id }, data: { isActive: active } });
    let revokedCount = 0;
    if (!active) {
      const revoked = await revokeAuthSessions(ctx, tx, { userId: id });
      revokedCount = revoked.length;
      after.defer(() => ctx.realtime.disconnectUser(id));
    }
    await auditService.record(tx, {
      operationId: newOperationId(),
      actor,
      action: active ? 'USER_ACTIVATE' : 'USER_DEACTIVATE',
      prevValue: { isActive: user.isActive },
      newValue: { isActive: active },
      meta: { targetUserId: id, sessionsRevoked: revokedCount },
    });
    return toUserDto(updated);
  });
}

/** LOGIN / LOGIN_FAILED / LOGOUT events of one user, newest first. */
export async function getLoginHistory(ctx: AppContext, id: string, limit: number): Promise<LoginHistoryItem[]> {
  await requireUser(ctx.prisma, id);
  const rows = await ctx.prisma.auditEvent.findMany({
    where: { userId: id, action: { in: ['LOGIN', 'LOGIN_FAILED', 'LOGOUT'] } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit,
  });
  return rows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    action: row.action as LoginHistoryItem['action'],
    ip: row.ip,
    deviceId: row.deviceId,
    authSessionId: row.authSessionId,
    reason: row.reason,
  }));
}

/** Login sessions that are still usable: not revoked, not expired, not idle too long. */
export async function listActiveSessions(ctx: AppContext, actor: Actor, id: string): Promise<AuthSessionDto[]> {
  await requireUser(ctx.prisma, id);
  const now = ctx.now();
  const rows = await ctx.prisma.authSession.findMany({
    where: {
      userId: id,
      revokedAt: null,
      expiresAt: { gt: now },
      lastSeenAt: { gt: new Date(now.getTime() - ctx.config.sessionIdleMs) },
    },
    orderBy: [{ lastSeenAt: 'desc' }, { id: 'asc' }],
  });
  return rows.map((row) => toAuthSessionDto(row, actor.authSessionId));
}

/** Revoke one login session of a user and cut its sockets. Audited as USER_UPDATE (meta.revokedAuthSessionId). */
export async function revokeSession(ctx: AppContext, actor: Actor, id: string, sessionId: string): Promise<void> {
  await withTransaction(ctx.prisma, async (tx, after) => {
    const session = await tx.authSession.findFirst({ where: { id: sessionId, userId: id } });
    if (!session) throw Errors.notFound('Login session');
    if (session.revokedAt) return;
    await tx.authSession.update({ where: { id: sessionId }, data: { revokedAt: ctx.now() } });
    await auditService.record(tx, {
      operationId: newOperationId(),
      actor,
      action: 'USER_UPDATE',
      prevValue: { sessionActive: true },
      newValue: { sessionActive: false },
      meta: { targetUserId: id, revokedAuthSessionId: sessionId },
    });
    after.defer(() => ctx.realtime.disconnectAuthSession(sessionId));
  });
}

export const usersService = {
  listUsers,
  getUser,
  createUser,
  createUserFromScript,
  updateUser,
  resetPassword,
  setUserActive,
  getLoginHistory,
  listActiveSessions,
  revokeSession,
};
