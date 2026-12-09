import type { Request, RequestHandler } from 'express';
import type { AppContext } from '../context.js';
import { getSetting } from '../db/app-settings.js';

/** A plain host name or IP address (v4, or v6 in brackets): the only thing that may end up in a redirect. */
const SAFE_HOST = /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)$/;

/** The host part of the `Host` header (no port), lower-case, or null when it is not a plain host name / IP address. */
export function requestHostname(req: Pick<Request, 'headers'>): string | null {
  const raw = (req.headers.host ?? '').trim().toLowerCase();
  const host = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0];
  return host && SAFE_HOST.test(host) ? host : null;
}

/** This PC itself (the owner's browser, health checks, local tools) never needs the redirect. */
export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '[::1]' || host === '::1' || /^127\./.test(host) || host.endsWith('.localhost');
}

/**
 * Phones get a LIVE in-page camera scanner only on a secure page, so every PAGE they open over plain HTTP (`http://<ip>`) is sent
 * on (302) to `https://<same host>:<HTTPS_PORT><same path>`: the local-CA certificate, one warning tap per phone (docs/PHONE-SETUP.md).
 *
 * - Only when HTTPS is configured, and only while the setting `network.redirectToHttps` is on (the owner's switch if it ever causes trouble).
 * - Only page navigations (GET/HEAD). Everything machine-to-machine stays on HTTP: `/api/*` (health, the API itself), `/socket.io/*`.
 * - Never for the first-time help screen (`/help/...`: a phone that does not trust the certificate yet must be able to READ how to
 *   get past the warning, on the plain-HTTP address) nor for static files (any path with a file extension: scripts, icons, the CA file).
 * - Never for this PC itself (loopback hosts), and never for a Host header that is not a plain host name or IP address.
 * - No HSTS anywhere (HSTS is remembered per HOST and would lock the plain-HTTP address out), so the redirect can be switched off at any time.
 */
export function httpsRedirect(ctx: AppContext): RequestHandler {
  return (req, res, next) => {
    const { tls, httpsPort } = ctx.config;
    if (!tls || req.secure || (req.method !== 'GET' && req.method !== 'HEAD')) {
      next();
      return;
    }
    if (req.path === '/api' || req.path.startsWith('/api/') || req.path.startsWith('/socket.io')) {
      next();
      return;
    }
    const lastSegment = req.path.split('/').pop() ?? '';
    if (req.path === '/help' || req.path.startsWith('/help/') || lastSegment.includes('.')) {
      next();
      return;
    }
    const host = requestHostname(req);
    if (!host || isLoopbackHost(host)) {
      next();
      return;
    }
    void getSetting(ctx.prisma, 'network.redirectToHttps').then(
      (enabled) => {
        if (!enabled) {
          next();
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.redirect(302, `https://${host}:${httpsPort}${req.originalUrl}`);
      },
      (error: unknown) => next(error),
    );
  };
}
