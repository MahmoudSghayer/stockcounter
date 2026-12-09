/**
 * Small HTTP helpers shared by the live clients and the importers. Network etiquette lives here:
 * one generic User-Agent (no personal data), a timeout on every call, a size cap on every body we
 * buffer, and a single place to tell "the network is down" apart from "the server said no".
 */

/** Sent on every outgoing request. Generic on purpose: no user name, no host name, no e-mail. */
export const USER_AGENT = 'StockCounter/1.0 (personal, non-commercial)';

/** The subset of `fetch` the module uses; tests inject a fake. */
export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export const defaultFetch: FetchLike = (input, init) => fetch(input, init);

export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
  ) {
    super(`HTTP ${status} from ${hostOf(url)}`);
    this.name = 'HttpStatusError';
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown host';
  }
}

/**
 * A download URL that came out of a web page (a portal's file list) is untrusted: it must be https and name a
 * public host, never an IP address, `localhost` or a bare single-label name (no requests into the LAN).
 */
export function assertPublicHttpsUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Refusing a download link that is not a valid URL');
  }
  const host = parsed.hostname.toLowerCase();
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[');
  if (parsed.protocol !== 'https:' || isIp || host === 'localhost' || !host.includes('.') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Refusing a download link to ${hostOf(url)}: only public https hosts are allowed`);
  }
}

const NETWORK_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/** True when the failure means "cannot reach the host" (offline, DNS, timeout, reset), not an HTTP answer. */
export function isNetworkFailure(error: unknown): boolean {
  if (error instanceof HttpStatusError) return false;
  if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) return true;
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return true;
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && NETWORK_CODES.has(code)) return true;
    if (error instanceof TypeError && /fetch failed|network/i.test(error.message)) return true;
    if (error.cause !== undefined && error.cause !== error) return isNetworkFailure(error.cause);
  }
  return false;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}

/** GET with the generic User-Agent and a hard timeout. */
export async function httpGet(fetchImpl: FetchLike, url: string, options: RequestOptions): Promise<Response> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  return fetchImpl(url, {
    method: 'GET',
    headers: { 'User-Agent': USER_AGENT, Accept: '*/*', ...options.headers },
    signal,
  });
}

/** The part of a stream reader the helpers use (the platform typings give `any` chunks here). */
export interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
}

/** Read a body as text, refusing anything bigger than `maxBytes` (a misbehaving server cannot fill memory). */
export async function readTextLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`Response too large (${declared} bytes, limit ${maxBytes})`);
  }
  const reader = response.body?.getReader() as ByteReader | undefined;
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`Response too large (limit ${maxBytes} bytes)`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

export async function readJsonLimited(response: Response, maxBytes: number): Promise<unknown> {
  const text = await readTextLimited(response, maxBytes);
  return JSON.parse(text) as unknown;
}

/** A failure worth trying again: the network, a timeout, a 429 or a 5xx. Never a 4xx (it will not change). */
export function isTransientFailure(error: unknown): boolean {
  if (error instanceof HttpStatusError) return error.status === 429 || error.status >= 500;
  return isNetworkFailure(error);
}

/**
 * Run `fn`, retrying transient failures (`attempts` tries in all, waiting `delayMs`, `2 x delayMs`, ... between
 * them). Imports are idempotent (they upsert by barcode and source), so repeating a step is always safe.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: { attempts: number; delayMs: number; signal?: AbortSignal | undefined; onRetry?: (error: unknown, attempt: number) => void },
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= options.attempts || options.signal?.aborted || !isTransientFailure(error)) throw error;
      options.onRetry?.(error, attempt);
      if (options.delayMs > 0) await sleep(options.delayMs * attempt, options.signal);
    }
  }
}

/** Abortable sleep. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason as unknown;
  return reason instanceof Error ? reason : new Error('Aborted');
}
