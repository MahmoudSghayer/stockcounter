import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedGuardProblem } from '../src/config/seed-guard.js';
import { SERVER_DIR } from '../src/db/migrate.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { TEST_TMP_DIR } from './helpers/paths.js';

describe('seed-dev guard (A8)', () => {
  const dev = { nodeEnv: 'development', tls: null } as const;

  it('requires --dev, refuses NODE_ENV=production and refuses when TLS is configured', () => {
    expect(seedGuardProblem(['node', 'seed-dev.ts'], dev)).toMatch(/--dev/);
    expect(seedGuardProblem(['node', 'seed-dev.ts', '--dev'], dev)).toBeNull();
    expect(seedGuardProblem(['node', 'seed-dev.ts', '--dev'], { nodeEnv: 'production', tls: null })).toMatch(/production/);
    expect(seedGuardProblem(['node', 'seed-dev.ts', '--dev'], { nodeEnv: 'development', tls: { certFile: 'a.pem', keyFile: 'b.key' } })).toMatch(/TLS/);
    expect(seedGuardProblem(['node', 'seed-dev.ts', '--dev'], { nodeEnv: 'test', tls: null })).toBeNull();
  });

  describe('the real script', () => {
    const dataDir = join(TEST_TMP_DIR, `seed-${randomUUID()}`);
    beforeAll(() => {
      mkdirSync(dataDir, { recursive: true });
    });
    afterAll(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    const run = (args: string[], env: Record<string, string> = {}) =>
      spawnSync(process.execPath, ['--conditions=source', '--import', 'tsx', 'scripts/seed-dev.ts', ...args], {
        cwd: SERVER_DIR,
        encoding: 'utf8',
        timeout: 90_000,
        env: { ...process.env, DEV_ADMIN_PASSWORD: 'test-only-password-1', DATA_DIR: dataDir, BCRYPT_COST: '4', NODE_ENV: 'development', TLS_CERT_FILE: '', TLS_KEY_FILE: '', ...env },
      });

    it('refuses without --dev, before touching any database', () => {
      const res = run([]);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('--dev');
      expect(() => new Database(join(dataDir, 'stockcounter.db'), { readonly: true, fileMustExist: true })).toThrow();
    });

    it('refuses with --dev when NODE_ENV=production', () => {
      const res = run(['--dev'], { NODE_ENV: 'production' });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('NODE_ENV=production');
    });

    it('refuses with --dev when TLS is configured', () => {
      // any two existing files make `config.tls` non-null
      const res = run(['--dev'], { TLS_CERT_FILE: join(SERVER_DIR, 'package.json'), TLS_KEY_FILE: join(SERVER_DIR, 'tsconfig.json') });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('TLS is configured');
    });

    it('seeds a dev admin and the sample session when --dev is passed', () => {
      const res = run(['--dev']);
      expect(res.status, res.stderr).toBe(0);
      const db = new Database(join(dataDir, 'stockcounter.db'), { readonly: true });
      try {
        expect((db.prepare('SELECT username FROM User').all() as { username: string }[]).map((u) => u.username)).toEqual(['admin']);
        expect(db.prepare("SELECT status FROM CountSession WHERE name = 'Sample inventory'").get()).toMatchObject({ status: 'ACTIVE' });
        expect((db.prepare('SELECT COUNT(*) AS n FROM Product').get() as { n: number }).n).toBe(5);
      } finally {
        db.close();
      }
    }, 120_000);
  });
});

describe('Content-Security-Policy (A9)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it("allows connections to 'self' only (no ws:/wss:/* wildcards) and keeps the WASM and camera allowances", async () => {
    const res = await t.agent().get('/api/health');
    const csp = String(res.headers['content-security-policy']);
    const directives: Record<string, string[] | undefined> = Object.fromEntries(
      csp.split(';').map((d) => d.trim().split(/\s+/)).map(([name = '', ...values]) => [name, values]),
    );
    expect(directives['connect-src']).toEqual(["'self'"]);
    expect(csp).not.toMatch(/\bwss?:/);
    expect(csp).not.toMatch(/connect-src[^;]*\*/);
    expect(directives['script-src']).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(directives['frame-ancestors']).toEqual(["'none'"]);
    expect(directives['media-src']).toContain('blob:');
    expect(res.headers['permissions-policy']).toContain('camera=(self)');
  });
});
