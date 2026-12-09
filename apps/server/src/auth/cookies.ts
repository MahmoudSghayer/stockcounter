import type { CookieOptions, Request } from 'express';
import { SESSION_COOKIE_NAME } from '@stockcounter/shared';
import type { AppConfig } from '../config/env.js';

/** Minimal `Cookie:` header parser (shared by Express requests and the Socket.IO handshake). */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (!name || name in out) continue;
    let value = part.slice(idx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

export function readSessionToken(cookieHeader: string | undefined): string | undefined {
  const token = parseCookieHeader(cookieHeader)[SESSION_COOKIE_NAME];
  return token && token.length > 0 ? token : undefined;
}

/** httpOnly, sameSite=strict, `secure` when TLS is configured or the request itself came over HTTPS. */
export function sessionCookieOptions(config: AppConfig, req: Pick<Request, 'secure'>): CookieOptions {
  return {
    httpOnly: true,
    secure: config.cookieSecure || req.secure,
    sameSite: 'strict',
    path: '/',
    maxAge: config.sessionAbsoluteMs,
  };
}

export function sessionClearCookieOptions(config: AppConfig, req: Pick<Request, 'secure'>): CookieOptions {
  const { maxAge: _maxAge, ...rest } = sessionCookieOptions(config, req);
  return rest;
}
