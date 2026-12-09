import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';

/**
 * The built web app is served by Express. Express's `sendFile` refuses a file whose ABSOLUTE path contains a dot-folder, so the app
 * answered 404/500 for `/` when the repository sat under `.claude\worktrees\...` (reported by sessions B, C, D and E). Serving
 * `index.html` with `{ root }` fixes it. This test serves a build that lives INSIDE a dot-folder.
 */
describe('the built web app served from a path that contains a dot-folder', () => {
  let t: TestApp;
  let base: string;
  const MARKER = '<div id="root">dotfolder-marker</div>';

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'sc-webdist-'));
    const dist = join(base, '.hidden-folder', 'worktrees', 'dist');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'index.html'), `<!doctype html><html><body>${MARKER}</body></html>`);
    writeFileSync(join(dist, 'assets', 'app-123.js'), 'console.log("asset");');
    t = await createTestApp({ config: { webDistDir: dist } });
  });
  afterAll(async () => {
    await t.close();
    rmSync(base, { recursive: true, force: true });
  });

  it('serves index.html at / and for every client-side route (single-page-app fallback)', async () => {
    for (const path of ['/', '/scanner', '/products/abc', '/analytics/users/u1']) {
      const res = await t.agent().get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers['content-type'], path).toContain('text/html');
      expect(res.text, path).toContain(MARKER);
    }
  });

  it('serves the built assets, and leaves the API and unknown API paths to the API', async () => {
    const asset = await t.agent().get('/assets/app-123.js');
    expect(asset.status).toBe(200);
    expect(asset.text).toContain('asset');
    const health = await t.agent().get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok' });
    const missing = await t.agent().get('/api/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.text).not.toContain(MARKER); // JSON 404 from the API, never the app shell
  });
});
