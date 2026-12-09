import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import react from '@vitejs/plugin-react';
import { defaultClientConditions, defineConfig, loadEnv } from 'vite';
import type { ProxyOptions, UserConfig } from 'vite';
import { resolveApiTarget, resolveDevTls } from './vite.tls.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** `npm run dev:https` runs Vite in this mode: HTTPS, so a phone gets a secure context (the camera needs one). */
export const HTTPS_DEV_MODE = 'https';

/**
 * The Vite config for a mode and an environment (`.env` of the repo + the process environment). A function of its
 * inputs so tests can check it without touching the real `.env`.
 *
 * In `https` mode the dev server uses the SAME trusted certificate as the API server (`npm run certs`, picked up
 * through TLS_CERT_FILE / TLS_KEY_FILE). Without it, it falls back to a throwaway self-signed certificate (the phone
 * then shows a one-time warning, and the camera still works once it was accepted).
 */
export function createViteConfig(mode: string, env: Record<string, string | undefined>): UserConfig {
  const tls = resolveDevTls(env, REPO_ROOT);
  const httpsMode = mode === HTTPS_DEV_MODE;
  const target = resolveApiTarget(env);
  // Only an explicit https `API_TARGET`: the server is on this same PC, its certificate is for the LAN names, so skip verifying.
  const loopbackTls: Partial<ProxyOptions> = target.startsWith('https:') ? { secure: false } : {};

  return {
    plugins: [react(), tailwindcss(), ...(httpsMode && !tls ? [basicSsl()] : [])],
    // Resolve @stockcounter/shared through its `source` export condition (TS source, no build needed).
    resolve: { conditions: ['source', ...defaultClientConditions] },
    server: {
      port: 5173,
      // Reachable from phones on the LAN while developing. The camera needs HTTPS: use `npm run dev:https`.
      host: true,
      ...(httpsMode && tls ? { https: { cert: tls.cert, key: tls.key } } : {}),
      proxy: {
        '/api': { target, changeOrigin: true, ...loopbackTls },
        // NO `changeOrigin` here, on purpose: the server accepts a socket only when the Origin's host equals the Host
        // header (or is a configured dev origin). Rewriting Host to the API's would reject every phone, because
        // its Origin is the PC's LAN address; keeping the browser's own Host makes any address work.
        '/socket.io': { target, ws: true, ...loopbackTls },
      },
    },
    build: { outDir: 'dist', sourcemap: false },
  };
}

export default defineConfig(({ mode }) => createViteConfig(mode, loadEnv(mode, REPO_ROOT, '')));
