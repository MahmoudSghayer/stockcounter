import { z } from 'zod';
import { localeSchema, themeSchema } from './common.js';
import type { Locale, Theme } from './common.js';

/**
 * ADMIN (UI: Admin / מנהל) can do everything. COUNTER (UI: Worker / עובד) is the person who scans and counts: they may log in,
 * scan, do every quantity operation, create products and edit product names and prices, view products, the dashboard and the
 * inventory sessions (read-only) and see their OWN recent actions. Everything else is admin-only (permission matrix:
 * docs/HANDOFF-C.md). New accounts default to COUNTER.
 */
export const ROLES = ['ADMIN', 'COUNTER'] as const;
export type Role = (typeof ROLES)[number];
export const roleSchema = z.enum(ROLES);

/** bcrypt only uses the first 72 BYTES of a password, so longer ones are rejected up front. */
export const MAX_PASSWORD_BYTES = 72;

export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Username must be at least 3 characters')
  .max(32)
  .regex(/^[a-z0-9._-]+$/, 'Use lowercase letters, digits, dot, dash or underscore');

export const displayNameSchema = z.string().trim().min(1).max(80);

export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .refine((v) => new TextEncoder().encode(v).length <= MAX_PASSWORD_BYTES, {
    message: `Password must be at most ${MAX_PASSWORD_BYTES} bytes`,
  });

export interface UserDto {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  isActive: boolean;
  locale: Locale;
  theme: Theme;
  createdAt: string;
  lastLoginAt: string | null;
}

export const createUserSchema = z.object({
  username: usernameSchema,
  displayName: displayNameSchema,
  password: passwordSchema,
  /** Default COUNTER (Worker): an admin has to choose ADMIN on purpose. */
  role: roleSchema.default('COUNTER'),
  locale: localeSchema.optional(),
});
export type CreateUserInput = z.infer<typeof createUserSchema>;

export const updateUserSchema = z
  .object({
    username: usernameSchema.optional(),
    displayName: displayNameSchema.optional(),
    role: roleSchema.optional(),
  })
  .refine((v) => v.username !== undefined || v.displayName !== undefined || v.role !== undefined, {
    message: 'Provide username, displayName and/or role',
  });
export type UpdateUserInput = z.infer<typeof updateUserSchema>;

export const resetPasswordSchema = z.object({ newPassword: passwordSchema });
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

/** Per-user UI preferences, saved on the user row. */
export const updatePreferencesSchema = z
  .object({ locale: localeSchema.optional(), theme: themeSchema.optional() })
  .refine((v) => v.locale !== undefined || v.theme !== undefined, {
    message: 'Provide locale and/or theme',
  });
export type UpdatePreferencesInput = z.infer<typeof updatePreferencesSchema>;

/** A login (device) session. `id` is the sha256 of the cookie token - useless for authenticating. */
export interface AuthSessionDto {
  id: string;
  userId: string;
  ip: string | null;
  userAgent: string | null;
  deviceId: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt: string | null;
  /** True for the session making the request. */
  isCurrent: boolean;
}

export interface LoginHistoryItem {
  id: string;
  createdAt: string;
  action: 'LOGIN' | 'LOGIN_FAILED' | 'LOGOUT';
  ip: string | null;
  deviceId: string | null;
  authSessionId: string | null;
  /** Reason for LOGIN_FAILED (unknown user, bad password, disabled, rate limited…). */
  reason: string | null;
}

export interface UserListResponse {
  users: UserDto[];
}
export interface UserResponse {
  user: UserDto;
}
export interface AuthSessionListResponse {
  sessions: AuthSessionDto[];
}
export interface LoginHistoryResponse {
  items: LoginHistoryItem[];
}
