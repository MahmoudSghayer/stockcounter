import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = join(WEB_DIR, 'public');
const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');
const manifest = JSON.parse(readFileSync(join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8')) as {
  name: string;
  short_name: string;
  start_url: string;
  display: string;
  dir: string;
  lang: string;
  theme_color: string;
  background_color: string;
  icons: { src: string; sizes: string; type: string; purpose: string }[];
};

/** Width and height from the IHDR chunk of a PNG file. */
function pngSize(path: string): { width: number; height: number } {
  const bytes = readFileSync(path);
  expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe('home-screen icon (web app manifest)', () => {
  it('names the app in Hebrew and opens the scanner, standalone, right to left', () => {
    expect(manifest).toMatchObject({
      name: 'ספירת מלאי',
      short_name: 'ספירה',
      start_url: '/scanner',
      display: 'standalone',
      dir: 'rtl',
      lang: 'he',
    });
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('lists 192 and 512 icons, "any" and "maskable", and every file exists with exactly the size it declares', () => {
    for (const purpose of ['any', 'maskable']) {
      for (const size of [192, 512]) {
        const icon = manifest.icons.find((entry) => entry.purpose === purpose && entry.sizes === `${size}x${size}`);
        expect(icon, `${purpose} ${size}`).toBeDefined();
        expect(icon?.type).toBe('image/png');
        const file = join(PUBLIC_DIR, (icon?.src ?? '').replace(/^\//, ''));
        expect(existsSync(file), file).toBe(true);
        expect(pngSize(file)).toEqual({ width: size, height: size });
      }
    }
  });

  it('index.html links the manifest and the iPhone tags (apple-touch-icon 180, standalone, title) - and uses no remote origin', () => {
    expect(html).toMatch(/<link rel="manifest" href="\/manifest\.webmanifest"/);
    expect(html).toMatch(/<link rel="apple-touch-icon"[^>]*href="\/icons\/apple-touch-icon\.png"/);
    expect(pngSize(join(PUBLIC_DIR, 'icons', 'apple-touch-icon.png'))).toEqual({ width: 180, height: 180 });
    expect(html).toMatch(/<meta name="apple-mobile-web-app-capable" content="yes"/);
    expect(html).toMatch(/<meta name="apple-mobile-web-app-title" content="ספירה"/);
    expect(html).not.toMatch(/(href|src)="https?:\/\//);
  });

  it('registers no service worker (the page must work as before on the plain-http, untrusted-certificate LAN)', () => {
    expect(html).not.toMatch(/serviceWorker/);
    expect(existsSync(join(PUBLIC_DIR, 'sw.js'))).toBe(false);
  });
});
