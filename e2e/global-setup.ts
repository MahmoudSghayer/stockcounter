import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { E2E_DATA_DIR, E2E_DIR } from './playwright.config';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** A clean database for every run: the dev seed makes the admin and an ACTIVE "Sample inventory" session. */
export default function globalSetup(): void {
  mkdirSync(E2E_DIR, { recursive: true });
  // Old runs' folders: removed when possible, ignored when Windows keeps one locked (this run has its own folder).
  for (const name of readdirSync(E2E_DIR)) {
    if (!name.startsWith('data-') || name === basename(E2E_DATA_DIR)) continue;
    try {
      rmSync(join(E2E_DIR, name), { recursive: true, force: true });
    } catch {
      // locked: leave it
    }
  }
  mkdirSync(E2E_DATA_DIR, { recursive: true });
  const result = spawnSync(process.execPath, ['--conditions=source', '--import', 'tsx', 'scripts/seed-dev.ts', '--dev'], {
    cwd: join(REPO_ROOT, 'apps', 'server'),
    env: { ...process.env, DATA_DIR: E2E_DATA_DIR, TLS_CERT_FILE: '', TLS_KEY_FILE: '', NODE_ENV: 'development', BCRYPT_COST: '4' },
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`seeding the e2e database failed:\n${result.stdout}\n${result.stderr}`);
}
