import { Router } from 'express';
import { scanRequestSchema } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { route } from '../../http/route.js';
import { scanService } from './service.js';

/**
 * `/api/scan` (mounted behind `requireAuth` in app.ts).
 * `POST /` logs one BARCODE_SCAN in the ACTIVE session and answers FOUND (product, unitsPerScan, matchedBarcode) or
 * UNKNOWN (suggestions from earlier sessions and from the reference data). Without an ACTIVE session it is 409
 * SESSION_NOT_ACTIVE and nothing is written.
 */
export function createScanRouter(ctx: AppContext): Router {
  const router = Router();

  router.get('/ping', (_req, res) => {
    res.json({ module: 'scan', status: 'ok' });
  });

  router.post(
    '/',
    route({ body: scanRequestSchema }, ({ body, actor }) => scanService.scan(ctx, actor, body)),
  );

  return router;
}
