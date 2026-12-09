import type { Role } from '@stockcounter/shared';

/**
 * The authenticated caller. ALWAYS built by `requireAuth` from the server-side
 * session - never from the request body, query or headers the client controls
 * (except `deviceId`, which is informational only and never used for authorization).
 */
export interface Actor {
  userId: string;
  username: string;
  displayName: string;
  role: Role;
  /** AuthSession.id (sha256 of the cookie token). */
  authSessionId: string;
  deviceId: string | null;
  ip: string | null;
  userAgent: string | null;
}

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by `requireAuth`. Absent on public routes. */
    actor?: Actor;
  }
}
