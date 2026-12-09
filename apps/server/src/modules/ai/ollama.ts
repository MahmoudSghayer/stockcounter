import { AI_RESPONSE_JSON_SCHEMA } from '@stockcounter/shared';

/** How long Ollama keeps the model in VRAM after a request: the next photo is answered without a cold start. */
export const OLLAMA_KEEP_ALIVE = '30m';

export type OllamaFailure = 'UNAVAILABLE' | 'TIMEOUT' | 'MODEL_MISSING' | 'INVALID_RESPONSE';

/** A failed call to Ollama. `kind` decides what the UI says ("AI unavailable, type the name"). */
export class OllamaError extends Error {
  readonly kind: OllamaFailure;
  constructor(kind: OllamaFailure, message: string) {
    super(message);
    this.name = 'OllamaError';
    this.kind = kind;
  }
}

export interface OllamaChatRequest {
  model: string;
  system: string;
  prompt: string;
  /** Base64 JPEG/PNG/WebP of the photo (kept in memory only). */
  imageBase64: string;
  timeoutMs: number;
}

export interface OllamaClient {
  /** One structured-output chat call. Resolves with the model's raw `message.content` text. */
  chat(request: OllamaChatRequest): Promise<string>;
  /** Names of the models pulled into Ollama (`GET /api/tags`). Rejects with `OllamaError` when unreachable. */
  listModels(timeoutMs: number): Promise<string[]>;
  /** Names of the models loaded in memory right now (`GET /api/ps`, what `ollama ps` prints). */
  listRunning(timeoutMs: number): Promise<string[]>;
  /** Load `model` into memory without answering anything (an empty `/api/generate`) and keep it there. */
  warmUp(model: string, timeoutMs: number): Promise<void>;
}

type FetchLike = typeof fetch;

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** The model names of an `/api/tags` or `/api/ps` reply. */
async function readModelNames(response: Response): Promise<string[]> {
  if (!response.ok) throw new OllamaError('UNAVAILABLE', `Ollama answered HTTP ${response.status}`);
  try {
    const body = (await response.json()) as { models?: Array<{ name?: unknown; model?: unknown }> };
    return (body.models ?? []).map((m) => (typeof m.name === 'string' ? m.name : typeof m.model === 'string' ? m.model : '')).filter(Boolean);
  } catch {
    throw new OllamaError('INVALID_RESPONSE', 'Ollama sent a model list that is not JSON');
  }
}

/** Minimal Ollama HTTP client (no SDK): `/api/chat` with a JSON-schema `format`, and `/api/tags`. */
export function createOllamaClient(baseUrl: string, fetchImpl: FetchLike = fetch): OllamaClient {
  const endpoint = (path: string): string => new URL(path, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString();

  async function call(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    try {
      return await fetchImpl(endpoint(path), { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      if (isAbort(error)) throw new OllamaError('TIMEOUT', `Ollama did not answer within ${timeoutMs} ms`);
      throw new OllamaError('UNAVAILABLE', `Ollama is not reachable (${error instanceof Error ? error.message : 'network error'})`);
    }
  }

  return {
    async chat(request) {
      const response = await call(
        'api/chat',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: request.model,
            stream: false,
            // Structured output: the model must return exactly our JSON shape.
            format: AI_RESPONSE_JSON_SCHEMA,
            keep_alive: OLLAMA_KEEP_ALIVE,
            options: { temperature: 0 },
            messages: [
              { role: 'system', content: request.system },
              { role: 'user', content: request.prompt, images: [request.imageBase64] },
            ],
          }),
        },
        request.timeoutMs,
      );
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300);
        if (response.status === 404 && /not found/i.test(detail)) {
          throw new OllamaError('MODEL_MISSING', `Model "${request.model}" is not pulled in Ollama`);
        }
        throw new OllamaError('UNAVAILABLE', `Ollama answered HTTP ${response.status}`);
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new OllamaError('INVALID_RESPONSE', 'Ollama sent a reply that is not JSON');
      }
      const content = (body as { message?: { content?: unknown } } | null)?.message?.content;
      if (typeof content !== 'string') throw new OllamaError('INVALID_RESPONSE', 'Ollama reply has no message content');
      return content;
    },

    async listModels(timeoutMs) {
      return readModelNames(await call('api/tags', { method: 'GET' }, timeoutMs));
    },

    async listRunning(timeoutMs) {
      return readModelNames(await call('api/ps', { method: 'GET' }, timeoutMs));
    },

    async warmUp(model, timeoutMs) {
      const response = await call(
        'api/generate',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, stream: false, keep_alive: OLLAMA_KEEP_ALIVE }),
        },
        timeoutMs,
      );
      if (!response.ok) throw new OllamaError('UNAVAILABLE', `Ollama answered HTTP ${response.status} while loading the model`);
    },
  };
}

/** `qwen2.5vl:3b` matches itself; `llava` also matches the pulled `llava:latest`. */
export function modelIsPulled(models: string[], wanted: string): boolean {
  const normalize = (name: string): string => (name.includes(':') ? name : `${name}:latest`);
  return models.some((m) => normalize(m) === normalize(wanted));
}
