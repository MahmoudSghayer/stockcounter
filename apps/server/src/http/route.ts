import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { z } from 'zod';
import type { Actor } from '../auth/actor.js';
import { Errors } from '../errors.js';
import { parseWith } from './validate.js';

export interface RouteSchemas<B extends z.ZodType, Q extends z.ZodType, P extends z.ZodType> {
  body?: B;
  query?: Q;
  params?: P;
}

export interface RouteContext<B, Q, P> {
  req: Request;
  res: Response;
  body: B;
  query: Q;
  params: P;
  /** Authenticated caller (routes mounted behind `requireAuth`). Throws 401 if used on a public route. */
  actor: Actor;
}

/**
 * Typed route handler: validates body/query/params with zod (400 VALIDATION_ERROR on failure),
 * hands the PARSED values to the handler, and forwards async errors to the error handler.
 * Equivalent to `validate()` + an async wrapper, but with inferred types.
 *
 *   router.post('/', route({ body: createThingSchema }, async ({ body, actor }) => ...))
 *
 * The handler's return value is sent as JSON with status 200 (or `status` if given).
 */
export function route<
  B extends z.ZodType = z.ZodUndefined,
  Q extends z.ZodType = z.ZodUndefined,
  P extends z.ZodType = z.ZodUndefined,
>(
  schemas: RouteSchemas<B, Q, P>,
  handler: (ctx: RouteContext<z.infer<B>, z.infer<Q>, z.infer<P>>) => unknown,
  options: { status?: number } = {},
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const params = schemas.params ? parseWith(schemas.params, req.params, 'path parameters') : undefined;
      const query = schemas.query ? parseWith(schemas.query, req.query, 'query string') : undefined;
      const body = schemas.body ? parseWith(schemas.body, req.body ?? {}, 'request body') : undefined;
      const result = await handler({
        req,
        res,
        body: body as z.infer<B>,
        query: query as z.infer<Q>,
        params: params as z.infer<P>,
        get actor(): Actor {
          if (!req.actor) throw Errors.unauthenticated();
          return req.actor;
        },
      });
      if (!res.headersSent && result !== undefined) {
        res.status(options.status ?? 200).json(result);
      } else if (!res.headersSent && result === undefined) {
        res.status(options.status ?? 204).end();
      }
    })().catch(next);
  };
}

/** Wrap a plain async handler (no validation) so rejections reach the error handler. */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}
