import { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { AI_ACCEPTED_IMAGE_TYPES, AI_MAX_IMAGE_BYTES, barcodeSchema, queryBooleanSchema } from '@stockcounter/shared';
import type { AiRecognizeResponse } from '@stockcounter/shared';
import type { AppContext } from '../../context.js';
import { AppError, Errors } from '../../errors.js';
import { route } from '../../http/route.js';
import { QueueFullError, Semaphore } from '../../util/semaphore.js';
import { aiService } from './service.js';

/** What the file really is, from its first bytes (the declared type is only a claim). */
export function sniffImageType(buffer: Buffer): (typeof AI_ACCEPTED_IMAGE_TYPES)[number] | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

const fieldsSchema = z.object({ barcode: barcodeSchema.optional() });
const statusQuerySchema = z.object({ fresh: queryBooleanSchema.optional() });

/**
 * `POST /api/ai/recognize` takes ONE photo in a multipart field `image` (the browser sends a ~1024 px JPEG).
 * multer's MEMORY storage is the point: the photo is never written to disk, to a temp file or to the database.
 */
function createUpload(): RequestHandler {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: AI_MAX_IMAGE_BYTES, files: 1, fields: 4, parts: 6 },
    fileFilter: (_req, file, callback) => {
      if ((AI_ACCEPTED_IMAGE_TYPES as readonly string[]).includes(file.mimetype)) callback(null, true);
      else callback(Errors.validation('Only JPEG, PNG or WebP images are accepted', { accepted: AI_ACCEPTED_IMAGE_TYPES }));
    },
  }).single('image');

  return (req: Request, res: Response, next: NextFunction): void => {
    upload(req, res, (error: unknown) => {
      if (error instanceof multer.MulterError) {
        if (error.code === 'LIMIT_FILE_SIZE') {
          next(new AppError('PAYLOAD_TOO_LARGE', `The photo is larger than ${AI_MAX_IMAGE_BYTES / (1024 * 1024)} MB`));
        } else {
          next(Errors.validation('Invalid upload', { reason: error.code, field: error.field }));
        }
        return;
      }
      next(error);
    });
  };
}

/** `/api/ai` (behind `requireAuth`). */
export function createAiRouter(ctx: AppContext): Router {
  const router = Router();
  // One photo at a time reaches the GPU; a few more may wait, the rest are told to retry.
  const gpu = new Semaphore(1, 4);

  router.get('/ping', (_req, res) => {
    res.json({ module: 'ai', status: 'ok' });
  });

  router.get('/status', route({ query: statusQuerySchema }, ({ query }) => aiService.getStatus(ctx, { fresh: query.fresh === true })));

  router.post(
    '/recognize',
    createUpload(),
    route({ body: fieldsSchema }, async ({ req, body, actor }): Promise<AiRecognizeResponse> => {
      const file = req.file;
      if (!file) throw Errors.validation('Send the photo in the multipart field "image"');
      const real = sniffImageType(file.buffer);
      if (real === null || real !== file.mimetype) throw Errors.validation('The file is not a valid JPEG, PNG or WebP image');
      try {
        return await gpu.run(() => aiService.recognize(ctx, actor, { image: file.buffer, barcode: body.barcode }));
      } catch (error) {
        if (error instanceof QueueFullError) throw Errors.rateLimited(10);
        throw error;
      } finally {
        // Drop the only reference to the photo: from here on it is garbage.
        req.file = undefined;
      }
    }),
  );

  return router;
}
