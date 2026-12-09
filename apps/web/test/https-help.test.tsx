import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import { AppRoutes } from '../src/app/router';
import { ThemeProvider } from '../src/app/theme';
import { AuthProvider } from '../src/features/auth/AuthContext';
import i18n from '../src/i18n';

/**
 * A phone that has not trusted the certificate yet reads this screen BEFORE it has passed the browser warning: it is public (no
 * login), in Hebrew and English, drawn with simple illustrations, and reachable from the login page and the scanner page.
 */

function loggedOutServer(health: unknown = { status: 'ok', https: { port: 8443 } }) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
      if (url.pathname === '/api/auth/me') return Promise.resolve(new Response(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'no' } }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
      if (url.pathname === '/api/health') return Promise.resolve(new Response(JSON.stringify(health), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      return Promise.resolve(new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } }));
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

const insecure = () => Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(async () => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  await i18n.changeLanguage('en');
});

describe('first-time help screen (/help/https)', () => {
  it('is public: a phone that is not logged in sees it (no redirect to the login page)', async () => {
    loggedOutServer();
    insecure();
    renderAt('/help/https');
    expect(await screen.findByRole('heading', { name: 'First time on this phone?', level: 1 })).toBeTruthy();
    expect(screen.getByTestId('https-help')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Log in' })).toBeNull();
  });

  it('says what the warning looks like and exactly what to tap: iPhone Safari (3 steps) and Android Chrome (2 steps)', async () => {
    loggedOutServer();
    insecure();
    renderAt('/help/https');
    const iphone = await screen.findByRole('region', { name: 'iPhone (Safari)' });
    expect(within(iphone).getByText(/This Connection Is Not Private/, { selector: 'p' })).toBeTruthy();
    expect(within(iphone).getByText(/Tap Show Details/, { selector: 'p' })).toBeTruthy();
    expect(within(iphone).getByText(/tap "visit this website"/, { selector: 'p' })).toBeTruthy();
    expect(within(iphone).getByText(/tap Visit Website/, { selector: 'p' })).toBeTruthy();
    expect(within(iphone).getAllByRole('listitem')).toHaveLength(3);

    const android = screen.getByRole('region', { name: 'Android (Chrome)' });
    expect(within(android).getByText(/Your connection is not private/, { selector: 'p' })).toBeTruthy();
    expect(within(android).getByText(/Tap Advanced/, { selector: 'p' })).toBeTruthy();
    expect(within(android).getByText(/Proceed to \.\.\. \(unsafe\)/, { selector: 'p' })).toBeTruthy();
    expect(within(android).getAllByRole('listitem')).toHaveLength(2);

    expect(screen.getByText(/tap Allow/i)).toBeTruthy(); // then the camera permission
    expect(screen.getByText(/On a phone set to Hebrew the same words appear in Hebrew/)).toBeTruthy();
  });

  it('every step has a drawing (no screenshots): five illustrations with a description each', async () => {
    loggedOutServer();
    insecure();
    renderAt('/help/https');
    await screen.findByRole('heading', { level: 1 });
    const drawings = screen.getAllByRole('img', { name: 'Drawing of the warning page with the button to tap' });
    expect(drawings).toHaveLength(5);
    // the thing to tap is written on the drawing itself
    expect(within(drawings[0]!).getByText('Show Details')).toBeTruthy();
    expect(within(drawings[2]!).getByText('Visit Website')).toBeTruthy();
    expect(within(drawings[3]!).getByText('Advanced')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull(); // drawn SVG, never a picture of a real site
  });

  it('speaks Hebrew, with the Hebrew AND the English names of the browser buttons', async () => {
    await i18n.changeLanguage('he');
    loggedOutServer();
    insecure();
    renderAt('/help/https');
    expect(await screen.findByRole('heading', { name: 'פעם ראשונה בטלפון הזה?', level: 1 })).toBeTruthy();
    const iphone = screen.getByRole('region', { name: 'אייפון (Safari)' });
    expect(within(iphone).getByText(/״הצג פרטים״ \(Show Details\)/)).toBeTruthy();
    expect(within(iphone).getByText(/״בקר באתר זה״ \(visit this website\)/)).toBeTruthy();
    expect(within(iphone).getByText(/״בקר באתר״ \(Visit Website\)/)).toBeTruthy();
    const android = screen.getByRole('region', { name: 'אנדרואיד (Chrome)' });
    expect(within(android).getByText(/״מתקדם״ \(Advanced\)/)).toBeTruthy();
    expect(within(android).getByText(/״המשך אל \.\.\. \(לא בטוח\)״/)).toBeTruthy();
    expect(await screen.findByText('פתח סורק מצלמה')).toBeTruthy();
  });

  it('on plain http the big button goes to the https scanner address of the same PC', async () => {
    loggedOutServer({ status: 'ok', https: { port: 8443 } });
    insecure();
    renderAt('/help/https');
    const go = await screen.findByTestId('help-go');
    expect(go.tagName).toBe('A');
    expect(go.getAttribute('href')).toBe(`https://${window.location.hostname}:8443/scanner`);
    expect(go.textContent).toBe('Open the camera scanner');
  });

  it('on plain http without HTTPS on the server it says so instead of a dead button', async () => {
    loggedOutServer({ status: 'ok' });
    insecure();
    renderAt('/help/https');
    expect(await screen.findByTestId('help-go-none')).toBeTruthy();
    expect(screen.queryByTestId('help-go')).toBeNull();
  });

  it('already on the secure page the button is a link to the scanner inside the app', async () => {
    loggedOutServer();
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    renderAt('/help/https');
    const go = await screen.findByTestId('help-go');
    expect(go.getAttribute('href')).toBe('/scanner');
  });

  it('is reachable from the login page', async () => {
    loggedOutServer();
    renderAt('/login');
    const link = await screen.findByTestId('login-help-link');
    expect(link.getAttribute('href')).toBe('/help/https');
    expect(link.textContent).toBe('First time on this phone? How to open the camera scanner');
    await waitFor(() => expect(screen.getByRole('button', { name: /Log in|Sign in/i })).toBeTruthy());
  });
});
