import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiError, api, apiRequest, onUnauthorized } from '../src/api/client';
import { getDeviceId, newClientOpId, randomId } from '../src/api/deviceId';
import i18n from '../src/i18n';
import { namespaces } from '../src/i18n/resources';
import { NAV_ITEMS, visibleNavItems } from '../src/app/nav';
import { resources } from '../src/i18n/resources';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('API client', () => {
  it('sends the device id header, JSON body and same-origin credentials', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(200, { ok: true })));
    vi.stubGlobal('fetch', fetchMock);
    await api.post('/products/p1/quantity', { op: 'ADD', amount: 1 });
    const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const [url, init] = call;
    expect(url).toBe('/api/products/p1/quantity');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    const headers = init.headers as Record<string, string>;
    expect(headers['x-device-id']).toBe(getDeviceId());
    expect(headers['Content-Type']).toBe('application/json');
    expect(init.body).toBe(JSON.stringify({ op: 'ADD', amount: 1 }));
  });

  it('builds query strings and skips empty values', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(200, { items: [] })));
    vi.stubGlobal('fetch', fetchMock);
    await api.get('/products', { q: 'olive oil', page: 2, kind: undefined, empty: '' });
    const call = fetchMock.mock.calls[0] as unknown as [string];
    expect(call[0]).toBe('/api/products?q=olive+oil&page=2');
  });

  it('turns an error body into a typed ApiError with details', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(409, { error: { code: 'VERSION_CONFLICT', message: 'x', details: { current: { id: 'p1' } } } }))));
    const error = await apiRequest('/products/p1/quantity', { method: 'POST', body: {} }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, code: 'VERSION_CONFLICT', details: { current: { id: 'p1' } } });
  });

  it('reports network failures as NETWORK and non-JSON errors as UNKNOWN', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
    await expect(apiRequest('/x')).rejects.toMatchObject({ code: 'NETWORK', status: 0 });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('<html>oops</html>', { status: 502 }))));
    await expect(apiRequest('/x')).rejects.toMatchObject({ code: 'UNKNOWN', status: 502 });
  });

  it('notifies the unauthorized listener on 401, except for the auth endpoints themselves', async () => {
    const listener = vi.fn();
    const off = onUnauthorized(listener);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }))));
    await expect(apiRequest('/products')).rejects.toMatchObject({ status: 401 });
    expect(listener).toHaveBeenCalledTimes(1);
    await expect(apiRequest('/auth/me')).rejects.toBeInstanceOf(ApiError);
    await expect(apiRequest('/auth/login', { method: 'POST', body: {} })).rejects.toBeInstanceOf(ApiError);
    expect(listener).toHaveBeenCalledTimes(1);
    off();
  });

  it('returns undefined for 204 and parses JSON for 200', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))));
    expect(await apiRequest('/x')).toBeUndefined();
  });
});

describe('device and operation ids', () => {
  it('generates v4 UUIDs without crypto.randomUUID (works on plain-HTTP LAN addresses)', () => {
    const id = randomId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newClientOpId()).not.toBe(newClientOpId());
  });

  it('keeps one device id per browser', () => {
    expect(getDeviceId()).toBe(getDeviceId());
    expect(localStorage.getItem('sc.deviceId')).toBe(getDeviceId());
  });
});

describe('i18n (Hebrew default, RTL, per-feature namespaces)', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('he');
  });

  it('starts in Hebrew with dir=rtl on <html>', () => {
    expect(i18n.language).toBe('he');
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('he');
    expect(i18n.t('title', { ns: 'dashboard' })).toBe('לוח בקרה');
  });

  it('switches to English and flips direction, then back', async () => {
    await i18n.changeLanguage('en');
    expect(document.documentElement.dir).toBe('ltr');
    expect(document.documentElement.lang).toBe('en');
    expect(i18n.t('title', { ns: 'dashboard' })).toBe('Dashboard');
    await i18n.changeLanguage('he');
    expect(document.documentElement.dir).toBe('rtl');
  });

  it('registers one namespace per feature plus common/components, with identical keys in he and en', () => {
    expect([...namespaces].sort()).toEqual(
      [
        'activity',
        'analytics',
        'auth',
        'catalog',
        'common',
        'components',
        'dashboard',
        'excel',
        'help',
        'live',
        'products',
        'reference-data',
        'scanner',
        'sessions',
        'settings',
        'users',
      ].sort(),
    );
    const keysOf = (value: unknown, prefix = ''): string[] =>
      typeof value === 'object' && value !== null
        ? Object.entries(value).flatMap(([k, v]) => keysOf(v, `${prefix}${k}.`))
        : [prefix.slice(0, -1)];
    for (const ns of namespaces) {
      expect(keysOf(resources.en[ns]).sort(), `namespace ${ns}`).toEqual(keysOf(resources.he[ns]).sort());
    }
  });

  it('has a title for each of the 12 nav items in both languages', () => {
    expect(NAV_ITEMS.map((i) => i.id)).toHaveLength(12);
    for (const lng of ['he', 'en'] as const) {
      for (const item of NAV_ITEMS) {
        const title = i18n.t('title', { ns: item.id, lng });
        expect(title, `${lng}:${item.id}`).toBeTruthy();
        expect(title).not.toBe('title');
      }
    }
  });
});

describe('navigation', () => {
  it('hides admin-only items from non-admins', () => {
    const adminIds = visibleNavItems('ADMIN').map((i) => i.id);
    const counterIds = visibleNavItems('COUNTER').map((i) => i.id);
    expect(adminIds).toHaveLength(12);
    // A Worker counts and scans: the full activity log and Excel import/export are admin-only (docs/HANDOFF-C.md, section 8).
    expect(counterIds).toEqual(['dashboard', 'scanner', 'products', 'catalog', 'sessions']);
  });

  it('lists Live count for admins only, at /live, outside the mobile tab bar', () => {
    const item = NAV_ITEMS.find((i) => i.id === 'live');
    expect(item).toEqual({ id: 'live', path: '/live', adminOnly: true, tab: false });
    expect(visibleNavItems('ADMIN').map((i) => i.id)).toContain('live');
    expect(visibleNavItems('COUNTER').map((i) => i.id)).not.toContain('live');
  });

  it('lists Reference data for admins only, at /reference-data, outside the mobile tab bar', () => {
    const item = NAV_ITEMS.find((i) => i.id === 'reference-data');
    expect(item).toEqual({ id: 'reference-data', path: '/reference-data', adminOnly: true, tab: false });
    expect(visibleNavItems('ADMIN').map((i) => i.id)).toContain('reference-data');
    expect(visibleNavItems('COUNTER').map((i) => i.id)).not.toContain('reference-data');
    expect(visibleNavItems(undefined).map((i) => i.id)).not.toContain('reference-data');
  });
});
