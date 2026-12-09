import { DEVICE_ID_HEADER } from '@stockcounter/shared';
import type { ApiErrorBody, ErrorCode } from '@stockcounter/shared';
import { getDeviceId } from './deviceId';

export type ApiErrorCode = ErrorCode | 'NETWORK' | 'UNKNOWN';

/** Every failed API call throws this: `code` is the server's typed error code (or NETWORK / UNKNOWN). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  /** Code-specific payload, e.g. `{ current, lastChange }` for VERSION_CONFLICT. */
  readonly details: unknown;

  constructor(status: number, code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isApiError(error: unknown, code?: ApiErrorCode): error is ApiError {
  return error instanceof ApiError && (code === undefined || error.code === code);
}

const unauthorizedListeners = new Set<() => void>();

/** Called when ANY call comes back 401 UNAUTHENTICATED (session expired/revoked). AuthProvider logs the user out. */
export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

const NO_REDIRECT_PATHS = new Set(['/auth/login', '/auth/me', '/auth/logout']);

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  query?: object;
  signal?: AbortSignal | undefined;
}

function buildUrl(path: string, query?: object): string {
  const url = `/api${path.startsWith('/') ? path : `/${path}`}`;
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query as Record<string, QueryValue>)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

/**
 * Typed JSON call to `/api/<path>`. Sends the cookie (same origin) and the informational
 * `X-Device-Id` header. Throws `ApiError` for HTTP errors and for network failures (`NETWORK`).
 */
export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
    [DEVICE_ID_HEADER]: getDeviceId(),
  };
  // A FormData body (the product photo) is sent as multipart: the browser sets the Content-Type and the boundary.
  const isForm = typeof FormData !== 'undefined' && options.body instanceof FormData;
  if (options.body !== undefined && !isForm) headers['Content-Type'] = 'application/json';

  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.query), {
      method,
      headers,
      credentials: 'same-origin',
      ...(options.body !== undefined ? { body: isForm ? (options.body as FormData) : JSON.stringify(options.body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'NETWORK', 'Network error');
  }

  const text = await response.text();
  let data: unknown;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }

  if (!response.ok) {
    const body = data as Partial<ApiErrorBody> | undefined;
    const error = new ApiError(
      response.status,
      body?.error?.code ?? 'UNKNOWN',
      body?.error?.message ?? `HTTP ${response.status}`,
      body?.error?.details,
    );
    if (response.status === 401 && !NO_REDIRECT_PATHS.has(path)) {
      for (const listener of [...unauthorizedListeners]) listener();
    }
    throw error;
  }
  return data as T;
}

export const api = {
  get: <T>(path: string, query?: object, signal?: AbortSignal) =>
    apiRequest<T>(path, { method: 'GET', ...(query ? { query } : {}), signal }),
  post: <T>(path: string, body?: unknown) => apiRequest<T>(path, { method: 'POST', body: body ?? {} }),
  patch: <T>(path: string, body: unknown) => apiRequest<T>(path, { method: 'PATCH', body }),
  put: <T>(path: string, body: unknown) => apiRequest<T>(path, { method: 'PUT', body }),
  delete: <T>(path: string, body?: unknown) => apiRequest<T>(path, { method: 'DELETE', ...(body !== undefined ? { body } : {}) }),
};
