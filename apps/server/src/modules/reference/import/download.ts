import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpStatusError, USER_AGENT } from '../net/http.js';
import type { ByteReader, FetchLike } from '../net/http.js';

/**
 * Streaming downloads. `fetch` has no idle timeout of its own, and a total timeout would kill a legitimate
 * 1.5 GB download, so: a timeout for the response headers, then a watchdog that fires only if NO bytes
 * arrive for `idleTimeoutMs`. A byte cap protects the disk.
 */

export interface OpenStreamOptions {
  signal?: AbortSignal | undefined;
  headers?: Record<string, string>;
  headerTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Fail when more than this many bytes arrive (default: unlimited). */
  maxBytes?: number;
}

export interface OpenedStream {
  /** Declared size in bytes, when the server said so. */
  contentLength: number | null;
  /** Raw (still compressed) body chunks. `bytesRead()` counts them. */
  chunks: AsyncGenerator<Uint8Array>;
  bytesRead(): number;
  /** Stop reading and release the connection. */
  close(): void;
}

export async function openDownloadStream(fetchImpl: FetchLike, url: string, options: OpenStreamOptions = {}): Promise<OpenedStream> {
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) controller.abort(options.signal.reason);
  else options.signal?.addEventListener('abort', onParentAbort, { once: true });

  const headerTimer = setTimeout(
    () => controller.abort(new DOMException('Timed out waiting for the response', 'TimeoutError')),
    options.headerTimeoutMs ?? 30_000,
  );
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, Accept: '*/*', ...options.headers },
      signal: controller.signal,
    });
  } catch (error) {
    options.signal?.removeEventListener('abort', onParentAbort);
    throw error;
  } finally {
    clearTimeout(headerTimer);
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    options.signal?.removeEventListener('abort', onParentAbort);
    throw new HttpStatusError(response.status, url);
  }
  const declared = Number(response.headers.get('content-length') ?? '');
  const contentLength = Number.isFinite(declared) && declared > 0 ? declared : null;
  if (options.maxBytes !== undefined && contentLength !== null && contentLength > options.maxBytes) {
    controller.abort();
    options.signal?.removeEventListener('abort', onParentAbort);
    throw new Error(`Download is larger than the allowed ${options.maxBytes} bytes`);
  }

  const idleMs = options.idleTimeoutMs ?? 60_000;
  const reader = response.body.getReader() as ByteReader;
  let bytes = 0;

  async function* read(): AsyncGenerator<Uint8Array> {
    try {
      for (;;) {
        let timer: NodeJS.Timeout | undefined;
        const idle = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new DOMException('No data received', 'TimeoutError')), idleMs);
        });
        let result: { done: boolean; value?: Uint8Array };
        try {
          result = await Promise.race([reader.read(), idle]);
        } finally {
          clearTimeout(timer);
        }
        if (result.done || result.value === undefined) return;
        bytes += result.value.byteLength;
        if (options.maxBytes !== undefined && bytes > options.maxBytes) {
          throw new Error(`Download is larger than the allowed ${options.maxBytes} bytes`);
        }
        yield result.value;
      }
    } finally {
      controller.abort();
      options.signal?.removeEventListener('abort', onParentAbort);
      reader.cancel().catch(() => undefined);
    }
  }

  return {
    contentLength,
    chunks: read(),
    bytesRead: () => bytes,
    close: () => {
      controller.abort();
      options.signal?.removeEventListener('abort', onParentAbort);
    },
  };
}

/** Download `url` to `destPath` (a new file). Resolves with the number of bytes written. */
export async function downloadToFile(
  fetchImpl: FetchLike,
  url: string,
  destPath: string,
  options: OpenStreamOptions = {},
): Promise<number> {
  const opened = await openDownloadStream(fetchImpl, url, options);
  try {
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        callback(null, chunk);
      },
    });
    await pipeline(Readable.from(opened.chunks), counter, createWriteStream(destPath, { flags: 'wx' }));
    return opened.bytesRead();
  } finally {
    opened.close();
  }
}

/** Split a byte stream into lines (as Buffers: callers decode only the lines they need). `\r` before `\n` is dropped. */
export async function* iterateLineBuffers(source: AsyncIterable<Uint8Array>): AsyncGenerator<Buffer> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of source) {
    const buffer: Buffer = rest.length === 0 ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : Buffer.concat([rest, chunk]);
    let start = 0;
    for (;;) {
      const newline = buffer.indexOf(0x0a, start);
      if (newline === -1) break;
      const end = newline > start && buffer[newline - 1] === 0x0d ? newline - 1 : newline;
      yield buffer.subarray(start, end);
      start = newline + 1;
    }
    rest = Buffer.from(buffer.subarray(start)); // copy: the chunk's memory may be reused
  }
  if (rest.length > 0) yield rest;
}
