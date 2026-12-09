import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import type { Locale, MeResponse, Role, UserDto } from '@stockcounter/shared';
import { createQueryClient } from '../src/app/queryClient';
import { AppRoutes } from '../src/app/router';
import { ThemeProvider } from '../src/app/theme';
import { AuthProvider } from '../src/features/auth/AuthContext';

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export interface Call {
  method: string;
  /** `/api/...` path without the query string. */
  path: string;
  query: URLSearchParams;
  body: unknown;
}

export type Handler = (call: Call) => Response | Promise<Response> | undefined;

export function makeUser(overrides: Partial<UserDto> = {}): UserDto {
  return {
    id: 'u-admin',
    username: 'admin',
    displayName: 'Test Admin',
    role: 'ADMIN',
    isActive: true,
    locale: 'en',
    theme: 'light',
    createdAt: '2026-03-01T08:00:00.000Z',
    lastLoginAt: '2026-03-10T07:55:00.000Z',
    ...overrides,
  };
}

/**
 * Replace `fetch` with a stub of the API. The shell's own calls (who am I, the active-session chip) are answered here;
 * everything else goes to `handler` (return `undefined` for "not stubbed" = 404). Every call is recorded.
 */
export function stubApi(handler: Handler, options: { role?: Role; locale?: Locale } = {}) {
  const me: MeResponse = {
    user: makeUser({ role: options.role ?? 'ADMIN', locale: options.locale ?? 'en' }),
    session: { expiresAt: '2026-12-14T10:00:00.000Z', idleExpiresAt: '2026-12-08T10:00:00.000Z' },
  };
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, 'http://localhost');
      const call: Call = {
        method: init?.method ?? 'GET',
        path: url.pathname,
        query: url.searchParams,
        body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
      };
      if (call.path === '/api/auth/me') return json(200, me);
      if (call.path === '/api/count-sessions/active') return json(200, { session: null });
      calls.push(call);
      const response = await handler(call);
      return response ?? json(404, { error: { code: 'NOT_FOUND', message: 'not stubbed' } });
    }),
  );
  return {
    calls,
    /** Calls to one path (method optional), oldest first. */
    to: (path: string, method?: string) => calls.filter((c) => c.path === path && (!method || c.method === method)),
    /** The most recent call to a path. */
    last: (path: string, method?: string) => calls.filter((c) => c.path === path && (!method || c.method === method)).at(-1),
  };
}

/** Render the REAL routes (lazy pages, nav, guards) at a path, logged in through the stubbed `/api/auth/me`. */
export function renderApp(path: string) {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          <AuthProvider>
            <AppRoutes />
          </AuthProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}
