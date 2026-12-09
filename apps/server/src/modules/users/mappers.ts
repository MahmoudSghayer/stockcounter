import type { AuthSessionDto, Locale, Role, Theme, UserDto } from '@stockcounter/shared';
import type { Prisma } from '../../db/types.js';

type UserRow = Prisma.UserGetPayload<object>;
type AuthSessionRow = Prisma.AuthSessionGetPayload<object>;

/** Public shape of a user. NEVER includes `passwordHash`. */
export function toUserDto(user: UserRow): UserDto {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role as Role,
    isActive: user.isActive,
    locale: user.locale as Locale,
    theme: user.theme as Theme,
    createdAt: user.createdAt.toISOString(),
    lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
  };
}

export function toAuthSessionDto(session: AuthSessionRow, currentAuthSessionId: string | null): AuthSessionDto {
  return {
    id: session.id,
    userId: session.userId,
    ip: session.ip,
    userAgent: session.userAgent,
    deviceId: session.deviceId,
    createdAt: session.createdAt.toISOString(),
    lastSeenAt: session.lastSeenAt.toISOString(),
    expiresAt: session.expiresAt.toISOString(),
    revokedAt: session.revokedAt ? session.revokedAt.toISOString() : null,
    isCurrent: session.id === currentAuthSessionId,
  };
}
