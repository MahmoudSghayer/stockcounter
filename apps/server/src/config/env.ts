import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root (works from both src/ and dist/: same depth below apps/server). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

export interface AppConfig {
  nodeEnv: 'development' | 'production' | 'test';
  host: string;
  port: number;
  dataDir: string;
  /** `file:<absolute path>` of the SQLite database. */
  databaseUrl: string;
  /**
   * `file:<absolute path>` of the barcode REFERENCE database: its own file next to the main one
   * (`stockcounter.db` → `stockcounter-reference.db`), or `REFERENCE_DATABASE_URL`. It holds millions of rebuildable
   * rows, so it stays out of the backups and its imports never queue behind (or in front of) inventory writes.
   */
  referenceDatabaseUrl: string;
  /** Login session dies after this much inactivity. */
  sessionIdleMs: number;
  /** Login session dies this long after creation, regardless of activity. */
  sessionAbsoluteMs: number;
  /** Failed logins allowed per (username + IP) inside the window. */
  loginMaxFailures: number;
  /** Failed logins allowed per IP (any username) inside the window: stops password spraying. */
  loginMaxFailuresPerIp: number;
  loginWindowMs: number;
  bcryptCost: number;
  /** At most this many bcrypt hash/compare operations run at once (the rest queue): bounds CPU use. */
  bcryptConcurrency: number;
  /** How often open sockets re-check that their login session is still valid. */
  socketRevalidateMs: number;
  /** WizStore API key (server-side only; never sent to the browser). `null` when not configured. */
  wizstoreApiKey: string | null;
  tls: { certFile: string; keyFile: string } | null;
  httpsPort: number;
  /** Where `npm run certs` keeps the local root CA and the server certificate (`<DATA_DIR>/certs`). */
  certsDir: string;
  /** OPT-IN plain-HTTP helper (CA install page, root CA download, redirect to HTTPS). 0 = off (the default). Only runs when TLS is on. */
  certHelperPort: number;
  /**
   * The plain-HTTP address phones use: candidate ports, the first one that can be bound wins ([] = none).
   * Default `[80, 8000]`: `http://<ip>` when port 80 is free, else `http://<ip>:8000`. `HTTP_PORT=auto|<port>|0`.
   */
  httpPorts: number[];
  /** Cookie `secure` flag. Auto-true when TLS is configured. */
  cookieSecure: boolean;
  corsOrigins: string[];
  /** Built web app served by Express in production, or null. */
  webDistDir: string | null;
  ollamaUrl: string;
  ollamaModel: string;
  /** `STOCKCOUNTER_SUPERVISED=1` (set by scripts/run-server.ps1): something starts the server again when it exits. */
  supervised: boolean;
}

/** Load `.env` from the repo root, then the current directory. Missing files are fine. */
export function loadDotEnv(): void {
  for (const dir of [REPO_ROOT, process.cwd()]) {
    const file = join(dir, '.env');
    if (existsSync(file)) {
      process.loadEnvFile(file);
    }
  }
}

function num(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid ${name}: ${value}`);
  return n;
}

/** `HTTP_PORT`: unset / `auto` → try 80 then 8000; `0` / `off` → no plain-HTTP phone port; a number → just that port. */
export function parseHttpPorts(value: string | undefined): number[] {
  const text = value?.trim().toLowerCase();
  if (text === undefined || text === '' || text === 'auto') return [80, 8000];
  if (text === '0' || text === 'off') return [];
  return [num(text, 80, 'HTTP_PORT')];
}

/** `file:C:/data/stockcounter.db` → `file:C:/data/stockcounter-reference.db`. */
export function siblingReferenceUrl(databaseUrl: string): string {
  return /\.[^./\\]+$/.test(databaseUrl)
    ? databaseUrl.replace(/(\.[^./\\]+)$/, '-reference$1')
    : `${databaseUrl}-reference`;
}

function resolveDataDir(value: string | undefined): string {
  if (!value || value.trim() === '') return join(homedir(), 'StockCounter-data');
  return isAbsolute(value) ? value : resolve(REPO_ROOT, value);
}

/**
 * Build the typed config from environment variables (default `process.env`).
 * Tests pass an explicit env plus overrides, so nothing here reads global state
 * except when called with the defaults.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<AppConfig> = {},
): AppConfig {
  const nodeEnv: AppConfig['nodeEnv'] = env.NODE_ENV === 'production' || env.NODE_ENV === 'test' ? env.NODE_ENV : 'development';
  const dataDir = resolveDataDir(env.DATA_DIR);
  const certFile = env.TLS_CERT_FILE?.trim();
  const keyFile = env.TLS_KEY_FILE?.trim();
  const tls =
    certFile && keyFile && existsSync(certFile) && existsSync(keyFile) ? { certFile, keyFile } : null;
  const webDist = env.WEB_DIST_DIR?.trim();

  const config: Omit<AppConfig, 'referenceDatabaseUrl'> = {
    nodeEnv,
    host: env.HOST?.trim() || '0.0.0.0',
    port: num(env.PORT, 3030, 'PORT'),
    dataDir,
    // Absolute path with forward slashes: the Prisma CLI and the runtime adapter resolve
    // RELATIVE urls differently, and `file:///C:/...` URLs fail in both.
    databaseUrl:
      env.DATABASE_URL?.trim() || `file:${join(dataDir, 'stockcounter.db').replaceAll('\\', '/')}`,
    sessionIdleMs: num(env.SESSION_IDLE_HOURS, 12, 'SESSION_IDLE_HOURS') * 3_600_000,
    sessionAbsoluteMs: num(env.SESSION_ABSOLUTE_DAYS, 7, 'SESSION_ABSOLUTE_DAYS') * 86_400_000,
    loginMaxFailures: num(env.LOGIN_MAX_FAILURES, 5, 'LOGIN_MAX_FAILURES'),
    loginMaxFailuresPerIp: num(env.LOGIN_MAX_FAILURES_PER_IP, 30, 'LOGIN_MAX_FAILURES_PER_IP'),
    loginWindowMs: num(env.LOGIN_WINDOW_MINUTES, 15, 'LOGIN_WINDOW_MINUTES') * 60_000,
    bcryptCost: num(env.BCRYPT_COST, 12, 'BCRYPT_COST'),
    bcryptConcurrency: num(env.BCRYPT_CONCURRENCY, 4, 'BCRYPT_CONCURRENCY'),
    socketRevalidateMs: num(env.SOCKET_REVALIDATE_SECONDS, 60, 'SOCKET_REVALIDATE_SECONDS') * 1000,
    wizstoreApiKey: env.WIZSTORE_API_KEY?.trim() || null,
    tls,
    httpsPort: num(env.HTTPS_PORT, 8443, 'HTTPS_PORT'),
    certsDir: join(dataDir, 'certs'),
    // The helper is opt-in: nothing listens on 8080 unless HTTP_HELPER_PORT is set (e.g. 8080).
    certHelperPort:
      env.HTTP_HELPER_PORT?.trim() && env.HTTP_HELPER_PORT.trim() !== '0' ? num(env.HTTP_HELPER_PORT, 8080, 'HTTP_HELPER_PORT') : 0,
    httpPorts: parseHttpPorts(env.HTTP_PORT),
    // Only an explicit COOKIE_SECURE=true (behind a TLS-terminating proxy) forces Secure. Otherwise `Secure` is decided PER
    // REQUEST (`req.secure`): the plain-HTTP port must be able to log in even when HTTPS is configured too.
    cookieSecure: env.COOKIE_SECURE === 'true',
    corsOrigins: (env.CORS_ORIGINS ?? 'http://localhost:5173')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean),
    webDistDir: webDist ? (isAbsolute(webDist) ? webDist : resolve(REPO_ROOT, webDist)) : null,
    ollamaUrl: env.OLLAMA_URL?.trim() || 'http://127.0.0.1:11434',
    ollamaModel: env.OLLAMA_MODEL?.trim() || 'qwen2.5vl:3b',
    supervised: env.STOCKCOUNTER_SUPERVISED === '1',
  };
  const merged = { ...config, ...overrides };
  // Derived AFTER the overrides, so a test that points `databaseUrl` elsewhere gets its reference database there too.
  return {
    ...merged,
    referenceDatabaseUrl:
      overrides.referenceDatabaseUrl ?? (env.REFERENCE_DATABASE_URL?.trim() || siblingReferenceUrl(merged.databaseUrl)),
  };
}

/** Default location of the built web app (used when WEB_DIST_DIR is unset and the build exists). */
export function defaultWebDist(): string {
  return join(REPO_ROOT, 'apps', 'web', 'dist');
}
