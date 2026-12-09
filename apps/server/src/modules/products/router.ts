import { Router } from 'express';
import { z } from 'zod';
import {
  addPackLinkSchema,
  barcodeSchema,
  createProductSchema,
  idSchema,
  productByBarcodeQuerySchema,
  productListQuerySchema,
  quantityOperationSchema,
  removePackLinkSchema,
  updateProductSchema,
} from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { Errors } from '../../errors.js';
import { route } from '../../http/route.js';
import { productsService } from './service.js';

const idParams = z.object({ id: idSchema });
const barcodeParams = z.object({ barcode: barcodeSchema });
const packLinkParams = z.object({ id: idSchema, barcodeId: idSchema });

/** `/api/products` (behind `requireAuth`). Mutations require a `clientOpId` and are idempotent. */
export function createProductsRouter(ctx: AppContext): Router {
  const router = Router();

  router.get(
    '/',
    route({ query: productListQuerySchema }, ({ query }) => productsService.listProducts(ctx.prisma, query)),
  );

  // Must be registered before `/:id`. The phone's offline copy of the ACTIVE session (see docs/OFFLINE.md).
  router.get(
    '/snapshot',
    route({}, () => productsService.snapshotActive(ctx.prisma, ctx.now())),
  );

  router.get(
    '/by-barcode/:barcode',
    route({ params: barcodeParams, query: productByBarcodeQuerySchema }, async ({ params, query }) => {
      const found = await productsService.findByBarcode(ctx.prisma, params.barcode, query.countSessionId);
      if (!found) throw Errors.notFound('Product');
      return found;
    }),
  );

  router.get(
    '/:id',
    route({ params: idParams }, async ({ params }) => ({ product: await productsService.getProduct(ctx.prisma, params.id) })),
  );

  router.post(
    '/',
    route({ body: createProductSchema }, async ({ body, actor, res }) => {
      const { status, body: result } = await productsService.createProduct(ctx, actor, body);
      res.status(status).json(result);
    }),
  );

  router.patch(
    '/:id',
    route({ params: idParams, body: updateProductSchema }, async ({ params, body, actor, res }) => {
      const { status, body: result } = await productsService.updateProduct(ctx, actor, params.id, body);
      res.status(status).json(result);
    }),
  );

  router.post(
    '/:id/quantity',
    route({ params: idParams, body: quantityOperationSchema }, async ({ params, body, actor, res }) => {
      const { status, body: result } = await productsService.applyQuantityOperation(ctx, actor, params.id, body);
      res.status(status).json(result);
    }),
  );

  router.post(
    '/:id/barcodes',
    route({ params: idParams, body: addPackLinkSchema }, async ({ params, body, actor, res }) => {
      const { status, body: result } = await productsService.addPackLink(ctx, actor, params.id, body);
      res.status(status).json(result);
    }),
  );

  router.delete(
    '/:id/barcodes/:barcodeId',
    route({ params: packLinkParams, body: removePackLinkSchema }, async ({ params, body, actor, res }) => {
      const { status, body: result } = await productsService.removePackLink(ctx, actor, params.id, params.barcodeId, body);
      res.status(status).json(result);
    }),
  );

  return router;
}
