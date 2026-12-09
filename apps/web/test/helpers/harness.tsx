import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { vi } from 'vitest';
import type { Role } from '@stockcounter/shared';
import { ThemeProvider } from '../../src/app/theme';
import { AuthProvider } from '../../src/features/auth/AuthContext';
import { RealtimeProvider } from '../../src/realtime/RealtimeProvider';
import { makeUser, meResponse } from './factories';

export interface RecordedCall {
  method: string;
  path: string;
  query: URLSearchParams;
  /** Parsed JSON body (or `undefined`). */
  body: Record<string, unknown> | undefined;
}

export type RouteHandler = (call: RecordedCall) => unknown;
type ReplyMarker = { __reply: true; status: number; body: unknown };

/** Make a handler answer with a given HTTP status. */
export function reply(status: number, body: unknown): ReplyMarker {
  return { __reply: true, status, body };
}

/** The server's error envelope. */
export function apiError(status: number, code: string, message = code, details?: unknown): ReplyMarker {
  return reply(status, { error: { code, message, ...(details === undefined ? {} : { details }) } });
}

function isReply(value: unknown): value is ReplyMarker {
  return typeof value === 'object' && value !== null && (value as { __reply?: unknown }).__reply === true;
}

/**
 * A tiny in-memory server: `fetch` is replaced by it, every call is recorded, and a route answers with the value its
 * handler returns (a plain value = 200 JSON; `reply(status, body)` / `apiError(...)` for other statuses).
 * Unknown routes answer 404 so a missing stub fails loudly.
 */
export class FakeServer {
  readonly calls: RecordedCall[] = [];
  private readonly routes: Array<{ method: string; path: string; handler: RouteHandler }> = [];

  /** Answer `method path` with a handler function, or with a fixed value (200 JSON, or a `reply(...)` / `apiError(...)`). */
  on(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, handler: RouteHandler): this;
  on(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, response: unknown): this;
  on(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, handler: unknown): this {
    const fn: RouteHandler = typeof handler === 'function' ? (handler as RouteHandler) : () => handler;
    // Later registrations win, so a test can override a default.
    this.routes.unshift({ method, path, handler: fn });
    return this;
  }

  install(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(raw, 'http://localhost');
        const method = (init?.method ?? 'GET').toUpperCase();
        let body: Record<string, unknown> | undefined;
        if (typeof init?.body === 'string' && init.body) body = JSON.parse(init.body) as Record<string, unknown>;
        const call: RecordedCall = { method, path: url.pathname, query: url.searchParams, body };
        this.calls.push(call);

        const route = this.routes.find((r) => r.method === method && r.path === url.pathname);
        if (!route) return json(404, { error: { code: 'NOT_FOUND', message: `no stub for ${method} ${url.pathname}` } });
        const result = await route.handler(call);
        return isReply(result) ? json(result.status, result.body) : json(200, result);
      }),
    );
  }

  /** Every recorded call to `method path`, oldest first. */
  to(method: string, path: string): RecordedCall[] {
    return this.calls.filter((call) => call.method === method && call.path === path);
  }

  last(method: string, path: string): RecordedCall | undefined {
    return this.to(method, path).at(-1);
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A server that already knows who the user is (every screen reads `/auth/me`). */
export function serverFor(role: Role = 'ADMIN'): FakeServer {
  const server = new FakeServer();
  server.on('GET', '/api/auth/me', meResponse(makeUser(role)));
  server.install();
  return server;
}

function LocationProbe({ onChange }: { onChange: (path: string) => void }) {
  const location = useLocation();
  onChange(`${location.pathname}${location.search}`);
  return null;
}

export interface RenderOptions {
  /** Where the router starts. */
  route?: string;
  /** The route pattern the screen is mounted on (default `/*`). */
  path?: string;
  /**
   * Mount the app-wide `RealtimeProvider` (the one Socket.IO connection). Only for files that mock `socket.io-client`
   * (`vi.mock` + `fake-socket`): live events then reach the screens exactly as in the app, through `subscribeActivity`.
   */
  realtime?: boolean;
}

/** Render a screen with the providers it needs (query cache, theme, router, auth). `location()` is the current URL. */
export function renderScreen(element: ReactElement, { route = '/', path = '/*', realtime = false }: RenderOptions = {}) {
  const screen = realtime ? <RealtimeProvider>{element}</RealtimeProvider> : element;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } });
  let current = route;
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[route]}>
          <AuthProvider>
            <LocationProbe onChange={(value) => (current = value)} />
            <Routes>
              <Route path={path} element={screen} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return { ...utils, queryClient, location: () => current };
}

/** `renderScreen` with the app-wide realtime client mounted: for tests that push server events through `fake-socket`. */
export function renderLive(element: ReactElement, options: Omit<RenderOptions, 'realtime'> = {}) {
  return renderScreen(element, { ...options, realtime: true });
}
