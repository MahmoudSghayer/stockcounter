import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { visibleNavItems } from '../src/app/nav';
import i18n from '../src/i18n';
import { json, renderApp, stubApi } from './helpers';

/** The English `title` of a feature namespace (what its nav link and its page heading say). */
// (the typed `t` only knows literal namespaces; the namespace here is a variable)
const translate = (key: string, ns: string): string => (i18n.t as (key: string, options: { ns: string; lng: string }) => string)(key, { ns, lng: 'en' });
const title = (ns: string): string => translate('title', ns);
// `stubApi` answers "no active inventory session". The real scanner then shows its "No active count" notice as the page's
// h1; its own title is screen-reader-only and exists only once a session is active.
const headingOf = (path: string, ns: string): string => (path === '/scanner' ? translate('noSession.title', ns) : title(ns));

// Admin-only screens: [route, namespace of its title]. A Worker gets the friendly "admins only" page for each.
const ADMIN_ONLY = [
  ['/analytics', 'analytics'],
  ['/live', 'live'],
  ['/users', 'users'],
  ['/settings', 'settings'],
  ['/excel', 'excel'],
  ['/activity', 'activity'],
  ['/reference-data', 'reference-data'],
] as const;

// Open to a Worker: log in, scan, count, products, the dashboard and the inventory sessions (read-only).
const WORKER_OK = [
  ['/', 'dashboard'],
  ['/scanner', 'scanner'],
  ['/products', 'products'],
  ['/sessions', 'sessions'],
] as const;

const quiet = () => json(404, { error: { code: 'NOT_FOUND', message: 'not stubbed' } });

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('which screens a Worker sees', () => {
  it('the navigation model marks exactly these screens admin-only', () => {
    const worker = visibleNavItems('COUNTER').map((item) => item.id);
    const admin = visibleNavItems('ADMIN').map((item) => item.id);
    expect(worker).toEqual(['dashboard', 'scanner', 'products', 'catalog', 'sessions']);
    expect(admin).toEqual(['dashboard', 'scanner', 'products', 'catalog', 'sessions', 'activity', 'excel', 'analytics', 'live', 'reference-data', 'users', 'settings']);
    expect(visibleNavItems(undefined).map((item) => item.id)).toEqual(worker);
  });

  it.each(ADMIN_ONLY)('shows a Worker the "admins only" page at %s (not the screen)', async (path, ns) => {
    stubApi(quiet, { role: 'COUNTER' });
    renderApp(path);
    expect(await screen.findByRole('heading', { name: 'Not allowed', level: 1 }, { timeout: 8000 })).toBeTruthy();
    expect(screen.getByText(i18n.t('forbidden.description', { ns: 'common', lng: 'en' }))).toBeTruthy();
    expect(i18n.t('forbidden.description', { ns: 'common', lng: 'en' })).toMatch(/admin/i);
    expect(screen.queryByRole('heading', { name: title(ns), level: 1 })).toBeNull();
  });

  it('hides every admin-only link from a Worker and keeps the four counting screens', async () => {
    stubApi(quiet, { role: 'COUNTER' });
    renderApp('/products');
    expect(await screen.findByRole('heading', { name: title('products'), level: 1 }, { timeout: 8000 })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole('link', { name: title('dashboard') }).length).toBeGreaterThan(0));
    for (const [, ns] of WORKER_OK) expect(screen.getAllByRole('link', { name: title(ns) }).length, ns).toBeGreaterThan(0);
    for (const [, ns] of ADMIN_ONLY) expect(screen.queryByRole('link', { name: title(ns) }), ns).toBeNull();
  });

  it.each(WORKER_OK)('lets a Worker open %s', async (path, ns) => {
    stubApi(quiet, { role: 'COUNTER' });
    renderApp(path);
    expect(await screen.findByRole('heading', { name: headingOf(path, ns), level: 1 }, { timeout: 8000 })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Not allowed' })).toBeNull();
  });

  it('shows an Admin all eleven links and every admin-only screen', async () => {
    stubApi(quiet, { role: 'ADMIN' });
    renderApp('/excel');
    expect(await screen.findByRole('heading', { name: title('excel'), level: 1 }, { timeout: 8000 })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole('link', { name: title('activity') }).length).toBeGreaterThan(0));
    for (const [, ns] of ADMIN_ONLY) expect(screen.getAllByRole('link', { name: title(ns) }).length, ns).toBeGreaterThan(0);
    expect(screen.queryByRole('heading', { name: 'Not allowed' })).toBeNull();
  });
});
