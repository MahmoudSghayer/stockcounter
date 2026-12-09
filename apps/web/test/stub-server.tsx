import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi } from 'vitest';
import type { MeResponse, Role, UserDto } from '@stockcounter/shared';
import { createQueryClient } from '../src/app/queryClient';
import { AppRoutes } from '../src/app/router';
import { ThemeProvider } from '../src/app/theme';
import { AuthProvider } from '../src/features/auth/AuthContext';

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export function userWithRole(role: Role, locale: 'he' | 'en' = 'en'): UserDto {
  return {
    id: `u-${role}`,
    username: role.toLowerCase(),
    displayName: `Test ${role}`,
    role,
    isActive: true,
    locale,
    theme: 'light',
    createdAt: '2026-12-07T10:00:00.000Z',
    lastLoginAt: null,
  };
}

export interface RecordedCall {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  rawBody: unknown;
}

/** What a stubbed endpoint returns: a Response, or undefined to fall through to the next handler. */
export type Handler = (call: RecordedCall) => Response | undefined;

/**
 * Replace `fetch` with a tiny in-memory server. `/api/auth/me` is always answered and the active-session chip
 * defaults to "no session", so a page can be rendered inside the real app shell. Every call is recorded.
 */
export function stubServer(role: Role, handlers: Handler[], locale: 'he' | 'en' = 'en'): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const me: MeResponse = {
    user: userWithRole(role, locale),
    session: { expiresAt: '2026-12-14T10:00:00.000Z', idleExpiresAt: '2026-12-08T10:00:00.000Z' },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, 'http://localhost');
      const rawBody = init?.body;
      let body: unknown = rawBody;
      if (typeof rawBody === 'string') {
        try {
          body = JSON.parse(rawBody);
        } catch {
          body = rawBody;
        }
      }
      const call: RecordedCall = { method: (init?.method ?? 'GET').toUpperCase(), path: url.pathname, query: url.searchParams, body, rawBody };
      calls.push(call);
      if (url.pathname === '/api/auth/me') return Promise.resolve(json(200, me));
      for (const handler of handlers) {
        const response = handler(call);
        if (response) return Promise.resolve(response);
      }
      if (url.pathname === '/api/count-sessions/active') return Promise.resolve(json(200, { session: null }));
      return Promise.resolve(json(404, { error: { code: 'NOT_FOUND', message: 'not stubbed' } }));
    }),
  );
  return calls;
}

export function renderAt(path: string) {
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
