import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';

const WEB_PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'public');

/** Width and height of a PNG, from its IHDR chunk (bytes 16..23). */
function pngSize(bytes: Buffer): { width: number; height: number } {
  expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a'); // the PNG signature
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * "Add to Home Screen": the manifest and the icons are plain files of the web build (Vite copies `public/` into `dist/`). The server
 * has to serve the manifest as `application/manifest+json`, the icons as PNG, and the CSP has to allow both. This serves a copy of
 * the real `apps/web/public` folder through the real app.
 */
describe('the web app manifest and the home-screen icons', () => {
  let t: TestApp;
  let base: string;

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'sc-manifest-'));
    const dist = join(base, 'dist');
    cpSync(WEB_PUBLIC, dist, { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
    t = await createTestApp({ config: { webDistDir: dist } });
  });
  afterAll(async () => {
    await t.close();
    rmSync(base, { recursive: true, force: true });
  });

  it('serves /manifest.webmanifest as application/manifest+json with the app identity', async () => {
    const res = await t.agent().get('/manifest.webmanifest');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/manifest+json');
    const manifest = JSON.parse(res.text) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      name: 'ספירת מלאי',
      short_name: 'ספירה',
      start_url: '/scanner',
      display: 'standalone',
      dir: 'rtl',
      lang: 'he',
      theme_color: '#4f46e5',
    });
    expect(typeof manifest.background_color).toBe('string');
  });

  it('lists 192 and 512 icons plus maskable ones, and every icon is served as a PNG of the size it claims', async () => {
    const manifest = JSON.parse((await t.agent().get('/manifest.webmanifest')).text) as { icons: Array<{ src: string; sizes: string; type: string; purpose: string }> };
    const bySize = (purpose: string) => manifest.icons.filter((icon) => icon.purpose === purpose).map((icon) => icon.sizes).sort();
    expect(bySize('any')).toEqual(['192x192', '512x512']);
    expect(bySize('maskable')).toEqual(['192x192', '512x512']);
    for (const icon of manifest.icons) {
      const res = await t.agent().get(icon.src).buffer(true).parse((response, done) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => done(null, Buffer.concat(chunks)));
      });
      expect(res.status, icon.src).toBe(200);
      expect(res.headers['content-type'], icon.src).toContain('image/png');
      const [w, h] = icon.sizes.split('x').map(Number);
      expect(pngSize(res.body as Buffer), icon.src).toEqual({ width: w, height: h });
    }
  });

  it('serves the 180 px apple-touch-icon', async () => {
    const res = await t.agent().get('/icons/apple-touch-icon.png').buffer(true).parse((response, done) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => done(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('image/png');
    expect(pngSize(res.body as Buffer)).toEqual({ width: 180, height: 180 });
  });

  it('the Content-Security-Policy allows the manifest and the icons (same origin) and still has no wildcard', async () => {
    const res = await t.agent().get('/manifest.webmanifest');
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).toMatch(/img-src 'self'/);
    expect(csp).not.toMatch(/(?:manifest|img)-src[^;]*\*/);
  });
});
