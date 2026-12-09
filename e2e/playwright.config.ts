import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Everything the end-to-end run creates lives here (git-ignored): the database, the fake-camera videos. */
export const E2E_DIR = join(REPO_ROOT, 'apps', 'server', 'test', '.tmp', 'e2e');
// One data folder PER RUN (set once, in the main process, before the workers start): on Windows a leftover process or the
// antivirus can keep an old folder locked, and a run must never depend on deleting it.
process.env.E2E_RUN ??= String(Date.now());
export const E2E_DATA_DIR = join(E2E_DIR, `data-${process.env.E2E_RUN}`);
export const E2E_PORT = 3131;
export const E2E_URL = `http://localhost:${E2E_PORT}`;

/**
 * Browser end-to-end tests with Chromium's FAKE camera. The server runs on plain HTTP at `localhost`, which browsers
 * treat as a secure context, so `getUserMedia` works without a certificate. `npm run test:e2e` builds the web app first.
 * Uses the Chrome that is installed on the PC (no browser download); set E2E_CHANNEL=msedge for Edge.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  globalSetup: './global-setup.ts',
  outputDir: join(E2E_DIR, 'results'),
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: E2E_URL,
    channel: process.env.E2E_CHANNEL ?? 'chrome',
    viewport: { width: 412, height: 915 },
    locale: 'en-US',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node --conditions=source --import tsx src/server.ts',
    cwd: join(REPO_ROOT, 'apps', 'server'),
    url: `${E2E_URL}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      NODE_ENV: 'development',
      PORT: String(E2E_PORT),
      HOST: '0.0.0.0',
      DATA_DIR: E2E_DATA_DIR,
      WEB_DIST_DIR: join(REPO_ROOT, 'apps', 'web', 'dist'),
      // Plain HTTP on purpose (empty values win over the repo's .env), no certificate helper.
      TLS_CERT_FILE: '',
      TLS_KEY_FILE: '',
      HTTP_HELPER_PORT: '0',
      // PORT itself is the plain-http address of this test server: no second phone port (80/8000 may belong to a running stack).
      HTTP_PORT: '0',
      COOKIE_SECURE: 'false',
      BCRYPT_COST: '4',
      OLLAMA_URL: 'http://127.0.0.1:1',
    },
  },
});
