import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');

/**
 * The server sends `script-src 'self' 'wasm-unsafe-eval'` and `connect-src 'self'` (apps/server/src/app.ts).
 * Inline scripts and inline event handlers are blocked by it, which silently breaks features in
 * production but not under the Vite dev server (which sends no CSP). Guard the entry HTML.
 */
describe('index.html is compatible with the production Content-Security-Policy', () => {
  it('has no inline <script> (every script has a src)', () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attributes, body] of scripts) {
      expect(attributes, 'script tag needs a src').toMatch(/\bsrc=/);
      expect((body ?? '').trim(), 'script tag must have no inline body').toBe('');
    }
  });

  it('has no inline event handler attributes (onclick=, onload=, ...)', () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('loads the pre-paint theme script from a file that exists, in <head> before the app bundle', () => {
    expect(html).toMatch(/<script src="\/theme-boot\.js"><\/script>/);
    const boot = readFileSync(join(WEB_DIR, 'public', 'theme-boot.js'), 'utf8');
    expect(boot).toContain("localStorage.getItem('sc.theme')");
    expect(boot).toContain("localStorage.getItem('sc.locale')");
    expect(html.indexOf('/theme-boot.js')).toBeLessThan(html.indexOf('/src/main.tsx'));
  });

  it('uses no remote origins that connect-src/script-src would block', () => {
    expect(html).not.toMatch(/(?:src|href)=["']https?:\/\//i);
  });
});
