import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/** What the fake Ollama answers to the next `/api/chat`. */
export interface ChatPlan {
  status?: number;
  /** Wait this long before answering (timeout tests). */
  delayMs?: number;
  /** A JSON reply body. */
  json?: unknown;
  /** A raw reply body (not JSON). */
  raw?: string;
}

export interface MockOllama {
  /** Base URL, e.g. `http://127.0.0.1:41234`. */
  url: string;
  requests: RecordedRequest[];
  /** Plan for `/api/chat`. Replace it between tests. */
  chat: ChatPlan | ((body: Record<string, unknown>) => ChatPlan);
  /** Model names `/api/tags` lists. */
  models: string[];
  /** `/api/tags` fails with HTTP 500 while true. */
  tagsDown: boolean;
  /** Loaded models `/api/ps` reports (what `ollama ps` prints): sizes in bytes. */
  running: Array<{ name: string; size: number; size_vram: number }>;
  /** How long a model load (`/api/generate`) takes, to test the "warming up" state. */
  generateDelayMs: number;
  close(): Promise<void>;
}

/** An Ollama `/api/chat` reply whose message content is `answer` serialised as JSON (what structured output returns). */
export function chatReply(answer: unknown): ChatPlan {
  return { json: { model: 'mock', message: { role: 'assistant', content: JSON.stringify(answer) }, done: true } };
}

/** A confident, consistent answer: name appears in the visible text, brand and size present. */
export const GOOD_ANSWER = {
  name: 'חלב תנובה 3%',
  brand: 'תנובה',
  type: 'חלב',
  size: '1 ליטר',
  visibleText: 'חלב | תנובה | 3% | 1 ליטר | pasteurized milk',
  selfConfidence: 0.95,
};

/** A fake Ollama on a random local port: records every request, answers as planned. Never talks to a real model. */
export async function startMockOllama(): Promise<MockOllama> {
  const mock: MockOllama = {
    url: '',
    requests: [],
    chat: chatReply(GOOD_ANSWER),
    models: ['qwen2.5vl:3b'],
    tagsDown: false,
    running: [],
    generateDelayMs: 0,
    close: () => Promise.resolve(),
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let body: Record<string, unknown> | null = null;
      if (chunks.length > 0) {
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          // not JSON: the request is recorded with a null body
        }
      }
      const path = (req.url ?? '').split('?')[0] ?? '';
      mock.requests.push({ method: req.method ?? 'GET', path, body });

      const send = (status: number, payload: string, type = 'application/json'): void => {
        res.writeHead(status, { 'Content-Type': type });
        res.end(payload);
      };

      if (path === '/api/tags') {
        if (mock.tagsDown) return send(500, '{"error":"down"}');
        return send(200, JSON.stringify({ models: mock.models.map((name) => ({ name, model: name })) }));
      }
      if (path === '/api/ps') return send(200, JSON.stringify({ models: mock.running }));
      if (path === '/api/generate') {
        // `keep_alive: 0` = unload; no prompt = load the model (recorded in `requests`)
        setTimeout(() => send(200, '{"done":true}'), mock.generateDelayMs);
        return;
      }
      if (path === '/api/chat' && req.method === 'POST') {
        const plan = typeof mock.chat === 'function' ? mock.chat(body ?? {}) : mock.chat;
        const answer = (): void => {
          if (plan.raw !== undefined) send(plan.status ?? 200, plan.raw, 'text/plain');
          else send(plan.status ?? 200, JSON.stringify(plan.json ?? {}));
        };
        if (plan.delayMs) setTimeout(answer, plan.delayMs);
        else answer();
        return;
      }
      send(404, '{"error":"not found"}');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  mock.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mock.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return mock;
}
