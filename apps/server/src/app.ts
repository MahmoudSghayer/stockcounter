import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { Express, RequestHandler } from 'express';
import helmet from 'helmet';
import { DEVICE_ID_HEADER } from '@stockcounter/shared';
import { requireAdmin, requireAuth } from './auth/middleware.js';
import { configureBcrypt } from './auth/password.js';
import { createAuthRouter } from './auth/router.js';
import { defaultWebDist } from './config/env.js';
import { webSocketOrigins } from './network/origins.js';
import type { AppContext } from './context.js';
import { Errors } from './errors.js';
import { apiNotFoundHandler, createErrorHandler } from './http/error-handler.js';
import { httpsRedirect } from './http/https-redirect.js';
import { createAiRouter } from './modules/ai/router.js';
import { createAnalyticsRouter } from './modules/analytics/router.js';
import { createAuditMineRouter, createAuditRouter } from './modules/audit/router.js';
import { createBackupRouter } from './modules/backup/router.js';
import { createCatalogRouter } from './modules/catalog/router.js';
import { createCountSessionsRouter } from './modules/count-sessions/router.js';
import { createExcelRouter } from './modules/excel/router.js';
import { createProductsRouter } from './modules/products/router.js';
import { createReferenceRouter } from './modules/reference/router.js';
import { createScanRouter } from './modules/scan/router.js';
import { createSettingsRouter } from './modules/settings/router.js';
import { createUsersRouter } from './modules/users/router.js';

/** CORS allow-list: ONLY the configured dev origin(s). Production is same-origin, so nothing is sent. */
function corsAllowList(origins: string[]): RequestHandler {
  const allowed = new Set(origins);
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', `Content-Type,${DEVICE_ID_HEADER}`);
        res.setHeader('Access-Control-Max-Age', '600');
        res.status(204).end();
        return;
      }
    }
    next();
  };
}

/**
 * The fixed phone name (`extramarket.local`): the page, its API and its WebSocket may be on the plain-HTTP and the HTTPS address of it, so
 * those origins (and their ws/wss forms) are added to the CSP `connect-src`. Done per request, after helmet, because the name can be changed
 * in Settings while the server runs. Without the name service (tests, no mDNS) the CSP stays `'self'` only.
 */
function allowNameInCsp(ctx: AppContext): RequestHandler {
  return (_req, res, next) => {
    const origins = ctx.network?.origins() ?? [];
    const csp = res.getHeader('Content-Security-Policy');
    if (origins.length > 0 && typeof csp === 'string') {
      const sources = origins.flatMap((origin) => [origin, webSocketOrigins(origin)]).join(' ');
      res.setHeader('Content-Security-Policy', csp.replace("connect-src 'self'", `connect-src 'self' ${sources}`));
    }
    next();
  };
}

/**
 * Build the Express app. Every Wave 2 module router is ALREADY mounted here (behind
 * `requireAuth` or `requireAdmin`), so Wave 2 sessions only edit their own `modules/<name>/`
 * folder and never this file.
 */
export function createApp(ctx: AppContext): Express {
  const { config } = ctx;
  configureBcrypt({ concurrency: config.bcryptConcurrency });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          // 'wasm-unsafe-eval': the barcode-detector ponyfill runs ZXing as WASM.
          scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          // icons (the home-screen icon, the favicon) are same-origin files or data: URIs
          imgSrc: ["'self'", 'data:', 'blob:'],
          // the web app manifest ("Add to Home Screen")
          manifestSrc: ["'self'"],
          // camera preview / captured frames
          mediaSrc: ["'self'", 'blob:'],
          // 'self' covers same-origin fetch and the same-origin WebSocket (wss:// when served over HTTPS).
          // (the fixed phone name's origins are added right after helmet, see `allowNameInCsp`)
          connectSrc: ["'self'"],
          workerSrc: ["'self'", 'blob:'],
          fontSrc: ["'self'", 'data:'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
        },
      },
      // NEVER send HSTS: it is remembered per HOST (not per port), so one visit over HTTPS would make the browser refuse
      // the plain-HTTP address phones use. The CSP above has no `upgrade-insecure-requests` for the same reason.
      hsts: false,
    }),
  );
  app.use(allowNameInCsp(ctx));
  app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    next();
  });
  app.use(corsAllowList(config.corsOrigins));
  // Phones on the plain-HTTP address get their PAGES from the HTTPS address (live camera). /api and /socket.io stay on HTTP.
  app.use(httpsRedirect(ctx));
  app.use(express.json({ limit: '1mb' }));

  // While a restore is running (owned by the backup module) every API write is refused.
  app.use('/api', (req, _res, next) => {
    const exempt = req.path.startsWith('/backup') || req.path.startsWith('/auth');
    if (ctx.state.maintenance && req.method !== 'GET' && req.method !== 'HEAD' && !exempt) {
      next(Errors.maintenance());
      return;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    // `https` (only when configured): the port of the secure address, so the scanner page on plain HTTP can offer the way there.
    res.json({
      status: 'ok',
      ...(config.tls ? { https: { port: config.httpsPort } } : {}),
      // The fixed name and the IP fallback, for the first-time help screen (only where the name service runs).
      ...(ctx.network ? { network: ctx.network.healthInfo() } : {}),
    });
  });

  const authenticate = requireAuth(ctx);
  app.use('/api/auth', createAuthRouter(ctx));
  // ADMIN only
  app.use('/api/users', authenticate, requireAdmin, createUsersRouter(ctx));
  // A worker may read their OWN recent actions: registered BEFORE the admin-only audit router below.
  app.use('/api/audit/mine', authenticate, createAuditMineRouter(ctx));
  app.use('/api/audit', authenticate, requireAdmin, createAuditRouter(ctx));
  app.use('/api/analytics', authenticate, requireAdmin, createAnalyticsRouter(ctx));
  app.use('/api/backup', authenticate, requireAdmin, createBackupRouter(ctx));
  app.use('/api/settings', authenticate, requireAdmin, createSettingsRouter(ctx));
  // Excel import and export are ADMIN only (a worker counts; they do not move the inventory in and out of files)
  app.use('/api/excel', authenticate, requireAdmin, createExcelRouter(ctx));
  // Any authenticated user
  app.use('/api/count-sessions', authenticate, createCountSessionsRouter(ctx));
  app.use('/api/products', authenticate, createProductsRouter(ctx));
  app.use('/api/scan', authenticate, createScanRouter(ctx));
  // The shop's own product catalog: workers and admins read, add and edit; delete and price-list import are admin-only inside the router.
  app.use('/api/catalog', authenticate, createCatalogRouter(ctx));
  app.use('/api/ai', authenticate, createAiRouter(ctx));
  // Lookup + search for any logged-in user; sources/status/sync are admin-only inside the router.
  app.use('/api/reference', authenticate, createReferenceRouter(ctx));
  app.use('/api', apiNotFoundHandler);

  // Production: Express serves the built web app from the same origin (no CORS needed).
  const webDist = config.webDistDir ?? (config.nodeEnv === 'test' ? null : defaultWebDist());
  if (webDist && existsSync(join(webDist, 'index.html'))) {
    app.use(express.static(webDist, { index: false, maxAge: '1h' }));
    app.use((req, res, next) => {
      if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/socket.io')) {
        next();
        return;
      }
      // `root` (not an absolute path): Express refuses to send a file whose absolute path has a dot-folder in it (such as a
      // `.claude\worktrees\...` checkout), but a dot-folder in the ROOT itself is fine.
      res.sendFile('index.html', { root: webDist });
    });
  }

  app.use(createErrorHandler());
  return app;
}
