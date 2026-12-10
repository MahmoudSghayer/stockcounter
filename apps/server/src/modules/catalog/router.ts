import { Router } from 'express';
import type { RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  IMPORT_MAX_FILE_BYTES,
  XLSX_MIME,
  catalogCreateSchema,
  catalogImportCommitSchema,
  catalogItemParamsSchema,
  catalogListQuerySchema,
  catalogLookupQuerySchema,
  catalogSuggestQuerySchema,
  catalogTemplateQuerySchema,
  catalogUpdateSchema,
} from '@stockcounter/shared';
import { requireAdmin } from '../../auth/middleware.js';
import type { AppContext } from '../../context.js';
import { AppError, Errors } from '../../errors.js';
import { route } from '../../http/route.js';
import { cancelPreview, commitImport, createPreview } from './import.js';
import { catalogService } from './service.js';
import { suggestNames } from './suggest.js';
import { buildCatalogTemplate } from './template.js';

const previewParams = z.object({ id: z.string().min(1).max(64) });

/** One uploaded .xlsx or .csv in the multipart field `file`, kept in MEMORY (read and dropped, never written to disk). */
function listUpload(): RequestHandler {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: IMPORT_MAX_FILE_BYTES, files: 1, fields: 4, parts: 8 },
  }).single('file');
  return (req, res, next) => {
    upload(req, res, (error: unknown) => {
      if (!error) {
        next();
        return;
      }
      if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          next(new AppError('PAYLOAD_TOO_LARGE', `The file is larger than ${IMPORT_MAX_FILE_BYTES / (1024 * 1024)} MB`, { max: IMPORT_MAX_FILE_BYTES }));
          return;
        }
        next(Errors.badRequest('The upload was not accepted', { code: 'BAD_UPLOAD', reason: error.code }));
        return;
      }
      next(error);
    });
  };
}

/**
 * `/api/catalog` (behind `requireAuth`): the shop's own product catalog.
 *
 * Workers and admins:
 *   GET    /summary          how many items, how many were added today and by whom
 *   GET    /lookup?barcode   Catalog-mode scan: KNOWN (catalog / earlier count / LOCAL) or UNKNOWN with name suggestions
 *   GET    /suggest?q        name autocomplete across Hebrew / Arabic / Latin spellings (catalog, earlier counts, reference data)
 *   GET    /items            the list (search by name or barcode)
 *   POST   /items            add one product (no barcode = an internal SC- code; `addToCount` also creates it in the active count)
 *   PATCH  /items/:id        edit name, unit and/or price
 * Admins only:
 *   DELETE /items/:id
 *   GET    /import/template  the empty supplier-list template (.xlsx)
 *   POST   /import/preview   multipart `file` (.xlsx or .csv): a status for every row, nothing written
 *   POST   /import/:id/commit
 *   DELETE /import/:id
 */
export function createCatalogRouter(ctx: AppContext): Router {
  const router = Router();

  router.get('/summary', route({}, () => catalogService.summary(ctx)));
  router.get('/lookup', route({ query: catalogLookupQuerySchema }, ({ query }) => catalogService.lookup(ctx, query.barcode)));
  router.get('/suggest', route({ query: catalogSuggestQuerySchema }, ({ query }) => suggestNames(ctx, query.q, query.limit)));
  router.get('/items', route({ query: catalogListQuerySchema }, ({ query }) => catalogService.listItems(ctx, query)));

  router.post(
    '/items',
    route({ body: catalogCreateSchema }, async ({ body, actor, res }) => {
      const { status, body: result } = await catalogService.createItem(ctx, actor, body);
      res.status(status).json(result);
    }),
  );

  router.patch(
    '/items/:id',
    route({ params: catalogItemParamsSchema, body: catalogUpdateSchema }, async ({ params, body, actor }) => ({
      item: await catalogService.updateItem(ctx, actor, params.id, body),
    })),
  );

  // --- admins only -------------------------------------------------------------------------------------------------------
  router.delete(
    '/items/:id',
    requireAdmin,
    route({ params: catalogItemParamsSchema }, async ({ params, actor, res }) => {
      await catalogService.deleteItem(ctx, actor, params.id);
      res.status(204).end();
    }),
  );

  router.get(
    '/import/template',
    requireAdmin,
    route({ query: catalogTemplateQuerySchema }, async ({ query, res }) => {
      const buffer = await buildCatalogTemplate(query.lang);
      res.setHeader('Content-Type', XLSX_MIME);
      res.attachment(query.lang === 'he' ? 'stockcounter-catalog-template-he.xlsx' : 'stockcounter-catalog-template-en.xlsx');
      res.send(buffer);
    }),
  );

  router.post(
    '/import/preview',
    requireAdmin,
    listUpload(),
    route(
      {},
      ({ req, actor }) => {
        const file = req.file;
        if (!file) throw Errors.badRequest('Attach the .xlsx or .csv file in the "file" field', { code: 'NO_FILE' });
        return createPreview(ctx, actor, { buffer: file.buffer, originalName: file.originalname });
      },
      { status: 201 },
    ),
  );

  router.post(
    '/import/:id/commit',
    requireAdmin,
    route({ params: previewParams, body: catalogImportCommitSchema }, ({ params, body, actor }) => commitImport(ctx, actor, params.id, body)),
  );

  router.delete(
    '/import/:id',
    requireAdmin,
    route({ params: previewParams }, ({ params, actor, res }) => {
      cancelPreview(ctx, actor, params.id);
      res.status(204).end();
    }),
  );

  return router;
}
