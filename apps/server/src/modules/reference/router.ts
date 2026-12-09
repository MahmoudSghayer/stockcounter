import { Router } from 'express';
import { z } from 'zod';
import {
  normalizeGtin,
  referenceHitSchema,
  referenceLiveSourceSchema,
  referenceLiveUpdateSchema,
  referenceLookupParamsSchema,
  referenceSearchQuerySchema,
  referenceSourceUpdateSchema,
  referenceSyncRequestSchema,
  storedReferenceSourceSchema,
} from '@stockcounter/shared';
import type {
  ReferenceLookupResponse,
  ReferenceSearchResponse,
  ReferenceSourceDto,
  ReferenceSourcesResponse,
  ReferenceSyncResponse,
} from '@stockcounter/shared';
import { requireAdmin } from '../../auth/middleware.js';
import type { AppContext } from '../../context.js';
import { Errors } from '../../errors.js';
import { route } from '../../http/route.js';
import { getReferenceModule } from './module.js';
import { referenceService } from './service.js';

/**
 * `/api/reference` (mounted behind `requireAuth` in app.ts).
 * - Any logged-in user: `GET /lookup/:gtin`, `GET /search`.
 * - Admins only: `GET /sources`, `GET /status`, `POST /sync`, `PATCH /sources/:id`, `PATCH /live/:id`.
 * Responses are re-validated with `referenceHitSchema`, so an implementation cannot accidentally leak
 * extra fields (for example a raw API response or the WizStore key) to the browser.
 */
export function createReferenceRouter(ctx: AppContext): Router {
  const router = Router();

  router.get(
    '/lookup/:gtin',
    route({ params: referenceLookupParamsSchema }, async ({ params }): Promise<ReferenceLookupResponse> => {
      const gtin = normalizeGtin(params.gtin);
      if (gtin === null) {
        throw Errors.validation('Invalid barcode', {
          where: 'path parameters',
          issues: [{ path: 'gtin', message: 'not a valid GTIN (EAN-8, UPC-A, UPC-E, EAN-13 or GTIN-14 with a correct check digit)' }],
        });
      }
      const hits = await ctx.reference.lookupBarcode(gtin);
      return { gtin, hits: hits.map((hit) => referenceHitSchema.parse(hit)) };
    }),
  );

  router.get(
    '/search',
    route({ query: referenceSearchQuerySchema }, async ({ query }): Promise<ReferenceSearchResponse> => {
      const hits = await ctx.reference.searchByName(query.q, query.limit);
      return { hits: hits.slice(0, query.limit).map((hit) => referenceHitSchema.parse(hit)) };
    }),
  );

  router.get(
    '/sources',
    requireAdmin,
    route({}, async (): Promise<ReferenceSourcesResponse> => ({ sources: await referenceService.listSources(ctx) })),
  );

  router.get(
    '/status',
    requireAdmin,
    route({}, () => referenceService.getStatus(ctx)),
  );

  // Starts the sync in the background and answers at once: a real import takes minutes. Poll /status.
  router.post(
    '/sync',
    requireAdmin,
    route(
      { body: referenceSyncRequestSchema },
      ({ body }): Promise<ReferenceSyncResponse> => getReferenceModule(ctx).sync.request(body.source),
      { status: 202 },
    ),
  );

  router.patch(
    '/sources/:id',
    requireAdmin,
    route(
      { params: z.object({ id: storedReferenceSourceSchema }), body: referenceSourceUpdateSchema },
      ({ params, body, actor }): Promise<ReferenceSourceDto> =>
        referenceService.setSourceEnabled(ctx, actor, params.id, body.enabled),
    ),
  );

  router.patch(
    '/live/:id',
    requireAdmin,
    route(
      { params: z.object({ id: referenceLiveSourceSchema }), body: referenceLiveUpdateSchema },
      ({ params, body, actor }) => referenceService.updateLiveSource(ctx, actor, params.id, body),
    ),
  );

  return router;
}
