import { Router } from 'express';
import type { RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  IMPORT_MAX_FILE_BYTES,
  XLSX_MIME,
  commitImportSchema,
  exportQuerySchema,
  exportTemplateQuerySchema,
  idSchema,
  importRowsQuerySchema,
  templateQuerySchema,
} from '@stockcounter/shared';
import { requireAdmin } from '../../auth/middleware.js';
import type { AppContext } from '../../context.js';
import { AppError, Errors } from '../../errors.js';
import { route } from '../../http/route.js';
import { buildExport, recordExport } from './export-service.js';
import { cancelBatch, commitImport, createPreview, getBatch, listRows } from './import-service.js';
import { buildImportTemplate } from './template.js';
import { buildSessionNotebook, recordNotebookExport } from './template-export.js';

const batchParams = z.object({ id: idSchema });

/**
 * One uploaded workbook in the multipart field `file`, kept in MEMORY (it is parsed and dropped; nothing is written
 * to disk). multer's own errors become the app's typed errors.
 */
function workbookUpload(): RequestHandler {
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
 * `/api/excel` (ADMIN only: workers scan, count and edit products, but do not import or export).
 * app.ts mounts it behind `requireAuth` only, so the admin guard is enforced HERE, before multer reads any upload.
 *
 *   GET    /import/template?lang        the import template (.xlsx) with the column names in Hebrew or English
 *   POST   /import/preview              multipart `file` (.xlsx) → per-row preview stored as an ImportBatch
 *   GET    /import/:id                  the batch (counts, expiry, result once committed)
 *   GET    /import/:id/rows             rows of the preview (status filter, search, paging)
 *   POST   /import/:id/commit           { clientOpId, defaultExistingAction, overrides } → applied in ONE transaction
 *   DELETE /import/:id                  drop an uncommitted preview
 *   GET    /export?countSessionId&lang  the four-sheet workbook of any session (default: the active one)
 *   GET    /export/template?countSessionId  the owner's printable count notebook (their own Excel template, filled)
 */
export function createExcelRouter(ctx: AppContext): Router {
  const router = Router();

  // Mount-level probe (the Wave 1 auth tests check the admin guard of every module through `GET /<module>/ping`).
  router.get('/ping', (_req, res) => {
    res.json({ module: 'excel', status: 'ok' });
  });

  // Everything below is for administrators. (The probe above stays open: the Wave 1 auth test calls it as any user.)
  router.use(requireAdmin);

  router.get(
    '/import/template',
    route({ query: templateQuerySchema }, async ({ query, res }) => {
      const buffer = await buildImportTemplate(query.lang);
      res.setHeader('Content-Type', XLSX_MIME);
      res.attachment(query.lang === 'he' ? 'stockcounter-import-template-he.xlsx' : 'stockcounter-import-template-en.xlsx');
      res.send(buffer);
    }),
  );

  router.post(
    '/import/preview',
    workbookUpload(),
    route(
      {},
      ({ req, actor }) => {
        const file = req.file;
        if (!file) throw Errors.badRequest('Attach the .xlsx file in the "file" field', { code: 'NO_FILE' });
        return createPreview(ctx, actor, { buffer: file.buffer, originalName: file.originalname });
      },
      { status: 201 },
    ),
  );

  router.get('/import/:id', route({ params: batchParams }, ({ params, actor }) => getBatch(ctx, actor, params.id)));
  router.get(
    '/import/:id/rows',
    route({ params: batchParams, query: importRowsQuerySchema }, ({ params, query, actor }) => listRows(ctx, actor, params.id, query)),
  );
  router.post(
    '/import/:id/commit',
    route({ params: batchParams, body: commitImportSchema }, async ({ params, body, actor }) => (await commitImport(ctx, actor, params.id, body)).body),
  );
  router.delete('/import/:id', route({ params: batchParams }, ({ params, actor }) => cancelBatch(ctx, actor, params.id)));

  router.get(
    '/export',
    route({ query: exportQuerySchema }, async ({ query, actor, res }) => {
      const result = await buildExport(ctx, actor, query);
      await recordExport(ctx, actor, result);
      res.setHeader('Content-Type', XLSX_MIME);
      res.setHeader('X-Export-Rows', JSON.stringify(result.rows));
      res.attachment(result.fileName);
      res.send(result.buffer);
    }),
  );

  router.get(
    '/export/template',
    route({ query: exportTemplateQuerySchema }, async ({ query, actor, res }) => {
      const result = await buildSessionNotebook(ctx, query);
      await recordNotebookExport(ctx, actor, result);
      res.setHeader('Content-Type', XLSX_MIME);
      res.setHeader('X-Export-Rows', JSON.stringify({ rows: result.rows, pages: result.pages }));
      res.attachment(result.fileName);
      res.send(result.buffer);
    }),
  );

  return router;
}
