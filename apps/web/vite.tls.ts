import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

/** The server certificate `npm run certs` made (the same files the Express server reads). */
export interface DevTls {
  cert: Buffer;
  key: Buffer;
}

type Env = Record<string, string | undefined>;

/**
 * The trusted certificate for the Vite dev server: `TLS_CERT_FILE` + `TLS_KEY_FILE` (from the repo's `.env`, filled in
 * by `npm run certs`). `null` when they are unset or the files are missing, so the dev server falls back to a
 * throwaway self-signed certificate.
 */
export function resolveDevTls(env: Env, repoRoot: string): DevTls | null {
  const certFile = env.TLS_CERT_FILE?.trim();
  const keyFile = env.TLS_KEY_FILE?.trim();
  if (!certFile || !keyFile) return null;
  const cert = isAbsolute(certFile) ? certFile : resolve(repoRoot, certFile);
  const key = isAbsolute(keyFile) ? keyFile : resolve(repoRoot, keyFile);
  if (!existsSync(cert) || !existsSync(key)) return null;
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

/**
 * Where the dev proxy sends `/api` and `/socket.io`: the API's plain-HTTP port (`PORT`, default 3030; the server listens
 * on it whether or not HTTPS is configured). Plain HTTP on purpose: through an HTTPS hop the server would see a secure
 * request and mark the session cookie `Secure`, which breaks the login of a phone using `http://<ip>:5173`.
 * `API_TARGET` always wins.
 */
export function resolveApiTarget(env: Env): string {
  const explicit = env.API_TARGET?.trim();
  return explicit || `http://localhost:${env.PORT?.trim() || '3030'}`;
}
