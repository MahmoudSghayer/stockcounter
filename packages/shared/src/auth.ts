import { z } from 'zod';
import type { UserDto } from './users.js';

export const loginRequestSchema = z.object({
  username: z.string().trim().toLowerCase().min(1).max(64),
  /** No length policy here: do not leak the password rules to attackers. */
  password: z.string().min(1).max(200),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export interface LoginResponse {
  user: UserDto;
}

export interface MeResponse {
  user: UserDto;
  session: {
    expiresAt: string;
    /** When the session dies if it is not used again. */
    idleExpiresAt: string;
  };
}

/** Name of the session cookie (holds the raw random token; the DB stores only its sha256). */
export const SESSION_COOKIE_NAME = 'sc_session';
