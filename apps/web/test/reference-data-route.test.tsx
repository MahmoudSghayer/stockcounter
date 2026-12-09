import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MeResponse, Role, UserDto } from '@stockcounter/shared';
import { createQueryClient } from '../src/app/queryClient';
import { AppRoutes } from '../src/app/router';
import { ThemeProvider } from '../src/app/theme';
import { AuthProvider } from '../src/features/auth/AuthContext';
import i18n from '../src/i18n';

function userWithRole(role: Role): UserDto {
  return {
    id: `u-${role}`,
    username: role.toLowerCase(),
    displayName: `Test ${role}`,
    role,
    isActive: true,
    locale: 'en',
    theme: 'light',
    createdAt: '2026-12-07T10:00:00.000Z',
    lastLoginAt: null,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Stub the two endpoints the shell calls: who am I, and the (empty) active-session chip. */
function stubServer(role: Role): void {
  const me: MeResponse = {
    user: userWithRole(role),
    session: { expiresAt: '2026-12-14T10:00:00.000Z', idleExpiresAt: '2026-12-08T10:00:00.000Z' },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/api/auth/me')) return Promise.resolve(json(200, me));
      if (url.includes('/count-sessions/active')) return Promise.resolve(json(200, { session: null }));
      return Promise.resolve(json(404, { error: { code: 'NOT_FOUND', message: 'not stubbed' } }));
    }),
  );
}

function renderAt(path: string) {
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Reference data page (admin only)', () => {
  it('shows the page and a nav link to an ADMIN', async () => {
    stubServer('ADMIN');
    renderAt('/reference-data');
    expect(await screen.findByRole('heading', { name: 'Reference data', level: 1 }, { timeout: 5000 })).toBeTruthy();
    expect((await screen.findAllByRole('link', { name: 'Reference data' })).length).toBeGreaterThan(0);
  });

  it('shows "not allowed" instead of the page to a COUNTER, and hides the nav link', async () => {
    stubServer('COUNTER');
    renderAt('/reference-data');
    const forbidden = i18n.t('forbidden.title', { ns: 'common', lng: 'en' });
    expect(await screen.findByRole('heading', { name: forbidden }, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Reference data' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Reference data' })).toBeNull();
  });
});
