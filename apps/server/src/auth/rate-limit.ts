import type { RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { AppConfig } from '../config/env.js';
import { Errors } from '../errors.js';

type LimiterConfig = Pick<AppConfig, 'loginMaxFailures' | 'loginMaxFailuresPerIp' | 'loginWindowMs'>;

function usernameOf(body: unknown): string {
  const username = (body as { username?: unknown } | undefined)?.username;
  return typeof username === 'string' ? username.trim().toLowerCase() : '';
}

/**
 * Failed-login limiter per (username + IP): at most `config.loginMaxFailures` FAILED attempts per
 * `config.loginWindowMs`; the next attempt gets 429 RATE_LIMITED (even with the right password until
 * the window passes). Successful logins are not counted. State is in memory (one server process).
 */
export function createLoginRateLimiter(config: LimiterConfig): RequestHandler {
  return rateLimit({
    windowMs: config.loginWindowMs,
    limit: config.loginMaxFailures,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    keyGenerator: (req) => `${usernameOf(req.body)}|${ipKeyGenerator(req.ip ?? '')}`,
    handler: (_req, _res, next, options) => {
      next(Errors.rateLimited(Math.ceil(options.windowMs / 1000)));
    },
  });
}

/**
 * Failed-login limiter per IP, whatever the username: at most `config.loginMaxFailuresPerIp` failures
 * per window. The (username + IP) limiter alone lets one client try one password against every
 * account ("password spraying") and burn CPU on bcrypt; this one stops it. Apply it BEFORE the
 * per-username limiter and before any bcrypt work.
 */
export function createLoginIpRateLimiter(config: LimiterConfig): RequestHandler {
  return rateLimit({
    windowMs: config.loginWindowMs,
    limit: config.loginMaxFailuresPerIp,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    validate: { xForwardedForHeader: false },
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ''),
    handler: (_req, _res, next, options) => {
      next(Errors.rateLimited(Math.ceil(options.windowMs / 1000)));
    },
  });
}
