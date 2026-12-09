import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import type { ApiErrorBody } from '@stockcounter/shared';
import { AppError, Errors } from '../errors.js';

interface HttpLikeError {
  status?: number;
  statusCode?: number;
  type?: string;
}

/** Map any thrown value to an `AppError`. Unknown errors become 500 INTERNAL (details are logged, never sent). */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof ZodError) {
    return Errors.validation('Invalid request', {
      issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  const http = error as HttpLikeError;
  // body-parser / http-errors
  if (http?.type === 'entity.parse.failed') return Errors.badRequest('Malformed JSON body');
  if (http?.type === 'entity.too.large') return new AppError('PAYLOAD_TOO_LARGE', 'Request body is too large');
  return Errors.internal();
}

export interface ErrorHandlerOptions {
  /** Called for unexpected (non-AppError) failures. Defaults to console.error. */
  onUnexpected?: (error: unknown) => void;
}

/** Central error handler: always responds with an `ApiErrorBody`. */
export function createErrorHandler(options: ErrorHandlerOptions = {}): ErrorRequestHandler {
  const onUnexpected = options.onUnexpected ?? ((e) => console.error('[unexpected error]', e));
  return (error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const appError = toAppError(error);
    if (appError.code === 'INTERNAL') onUnexpected(error);
    if (appError.code === 'RATE_LIMITED') {
      const retry = (appError.details as { retryAfterSeconds?: number } | undefined)?.retryAfterSeconds;
      if (retry) res.setHeader('Retry-After', String(retry));
    }
    const body: ApiErrorBody = appError.toBody();
    res.status(appError.status).json(body);
  };
}

/** 404 for unmatched `/api/*` routes (JSON, not Express's HTML page). */
export const apiNotFoundHandler: RequestHandler = (req, _res, next) => {
  next(Errors.notFound(`Route ${req.method} ${req.path}`));
};
