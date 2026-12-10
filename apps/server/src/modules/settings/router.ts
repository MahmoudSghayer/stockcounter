import { Router } from 'express';
import { patchSettingsSchema } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { route } from '../../http/route.js';
import { getNetworkStatus } from './network.js';
import { restartAvailability, restartHandler } from './restart.js';
import { getSettingsResponse, patchSettings } from './service.js';

/**
 * `/api/settings` (ADMIN only, mounted by app.ts).
 *
 *   GET   /   every editable setting (effective value, default, whether it is stored) and whether the WizStore key is set
 *   PATCH /   { changes: { 'backup.intervalHours': 4, ... }, wizstoreApiKey?: string | null }
 *   GET   /network   the fixed phone name (extramarket.local): its status, the PC's addresses, what phones open
 *   GET   /restart   whether "Restart server" is available (the server runs under its supervisor)
 *   POST  /restart   { confirm: true }: audit, answer 202, then shut down; the supervisor starts it again
 *
 * The WizStore API key is WRITE-ONLY: no response ever contains it, and the SETTINGS_CHANGE audit event masks it.
 * Language and theme are per-user preferences (`PATCH /api/auth/preferences`), not settings.
 */
export function createSettingsRouter(ctx: AppContext): Router {
  const router = Router();

  // Mount-level probe (the Wave 1 auth tests check the admin guard of every module through `GET /<module>/ping`).
  router.get('/ping', (_req, res) => {
    res.json({ module: 'settings', status: 'ok' });
  });
  router.get('/', route({}, () => getSettingsResponse(ctx)));
  router.patch('/', route({ body: patchSettingsSchema }, ({ body, actor }) => patchSettings(ctx, actor, body)));
  router.get('/network', route({}, () => getNetworkStatus(ctx)));
  router.get('/restart', route({}, () => restartAvailability(ctx)));
  router.post('/restart', restartHandler(ctx));
  return router;
}
