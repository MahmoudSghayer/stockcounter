import { createHash, randomBytes, randomUUID } from 'node:crypto';

/** 32 random bytes, base64url-encoded: the value placed in the session cookie. */
export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

/** sha256 hex of the raw token. This is `AuthSession.id`; the raw token is never stored. */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** One id shared by every audit row an operation writes. */
export function newOperationId(): string {
  return randomUUID();
}
