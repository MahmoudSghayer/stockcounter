import { ERROR_HTTP_STATUS } from '@stockcounter/shared';
import type { ApiErrorBody, ErrorCode } from '@stockcounter/shared';

/**
 * Typed application error. Throw these from services; the central error handler
 * (`http/error-handler.ts`) turns them into `ApiErrorBody` responses.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return ERROR_HTTP_STATUS[this.code];
  }

  toBody(): ApiErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details === undefined ? {} : { details: this.details }),
      },
    };
  }
}

/** Constructors for the common cases, so call sites read `throw Errors.notFound('Product')`. */
export const Errors = {
  badRequest: (message: string, details?: unknown) => new AppError('BAD_REQUEST', message, details),
  validation: (message: string, details?: unknown) => new AppError('VALIDATION_ERROR', message, details),
  unauthenticated: (message = 'Authentication required') => new AppError('UNAUTHENTICATED', message),
  invalidCredentials: () => new AppError('INVALID_CREDENTIALS', 'Invalid username or password'),
  accountDisabled: () => new AppError('ACCOUNT_DISABLED', 'This account is disabled'),
  forbidden: (message = 'Administrator access required') => new AppError('FORBIDDEN', message),
  notFound: (what: string) => new AppError('NOT_FOUND', `${what} not found`),
  conflict: (message: string, details?: unknown) => new AppError('CONFLICT', message, details),
  versionConflict: (message: string, details: unknown) => new AppError('VERSION_CONFLICT', message, details),
  duplicateBarcode: (barcode: string) =>
    new AppError('DUPLICATE_BARCODE', `Barcode ${barcode} already exists in this session`, { barcode }),
  sessionNotActive: () =>
    new AppError('SESSION_NOT_ACTIVE', 'Changes are only allowed in the ACTIVE inventory session'),
  activeSessionExists: (activeSessionId: string) =>
    new AppError('ACTIVE_SESSION_EXISTS', 'Another inventory session is already ACTIVE', { activeSessionId }),
  idempotencyConflict: () =>
    new AppError('IDEMPOTENCY_CONFLICT', 'This clientOpId was already used for a different operation'),
  negativeQuantity: (details: unknown) =>
    new AppError('NEGATIVE_QUANTITY', 'Quantity would become negative', details),
  unprocessable: (message: string, details?: unknown) => new AppError('UNPROCESSABLE', message, details),
  rateLimited: (retryAfterSeconds: number) =>
    new AppError('RATE_LIMITED', 'Too many attempts, try again later', { retryAfterSeconds }),
  maintenance: () => new AppError('MAINTENANCE', 'The system is in maintenance mode'),
  notImplemented: (what: string) => new AppError('NOT_IMPLEMENTED', `${what} is not implemented yet`),
  internal: (message = 'Internal server error') => new AppError('INTERNAL', message),
};
