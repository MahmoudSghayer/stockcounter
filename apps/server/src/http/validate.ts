import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { z } from 'zod';
import { Errors } from '../errors.js';

export interface ValidationSchemas {
  body?: z.ZodType;
  query?: z.ZodType;
  params?: z.ZodType;
}

function issuesOf(error: z.ZodError): { path: string; message: string }[] {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

/** Parse one part of the request, or throw a typed 400 VALIDATION_ERROR. */
export function parseWith<S extends z.ZodType>(schema: S, value: unknown, where: string): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw Errors.validation(`Invalid ${where}`, { where, issues: issuesOf(result.error) });
  }
  return result.data;
}

/** Express 5 makes `req.query` a read-only getter; shadow it with the parsed value. */
function setQuery(req: Request, value: unknown): void {
  Object.defineProperty(req, 'query', { value, writable: true, configurable: true, enumerable: true });
}

/**
 * zod `validate()` middleware: parses `req.body`, `req.query` and `req.params`
 * with the given schemas and REPLACES them with the parsed (coerced, defaulted,
 * stripped) values, or responds 400 VALIDATION_ERROR through the error handler.
 * Prefer `route()` (http/route.ts) which also gives typed access to the results.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (schemas.params) req.params = parseWith(schemas.params, req.params, 'path parameters') as typeof req.params;
      if (schemas.query) setQuery(req, parseWith(schemas.query, req.query, 'query string'));
      if (schemas.body) req.body = parseWith(schemas.body, req.body ?? {}, 'request body');
      next();
    } catch (error) {
      next(error);
    }
  };
}
