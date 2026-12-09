import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ProxyOptions } from 'vite';
import config, { HTTPS_DEV_MODE, createViteConfig } from '../vite.config';
import { resolveApiTarget, resolveDevTls } from '../vite.tls';

const dir = mkdtempSync(join(tmpdir(), 'sc-vite-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const certFile = join(dir, 'server.pem');
const keyFile = join(dir, 'server-key.pem');
writeFileSync(certFile, 'CERT');
writeFileSync(keyFile, 'KEY');

const noTls = {};
const withTls = { TLS_CERT_FILE: certFile, TLS_KEY_FILE: keyFile };

describe('Vite dev config (opening the app from a phone)', () => {
  it('without the trusted certificate, https mode falls back to the self-signed plugin (and plain mode does not)', () => {
    expect(HTTPS_DEV_MODE).toBe('https');
    const plain = createViteConfig('development', noTls).plugins ?? [];
    const secure = createViteConfig(HTTPS_DEV_MODE, noTls).plugins ?? [];
    expect(secure.length).toBe(plain.length + 1);
    expect(createViteConfig('test', noTls).plugins?.length).toBe(plain.length);
    expect(createViteConfig(HTTPS_DEV_MODE, noTls).server?.https).toBeUndefined();
  });

  it('with the trusted certificate (npm run certs), https mode serves it instead of the throwaway one', () => {
    const plain = createViteConfig('development', withTls).plugins ?? [];
    const secure = createViteConfig(HTTPS_DEV_MODE, withTls);
    expect(secure.plugins?.length).toBe(plain.length); // no self-signed plugin
    const https = secure.server?.https as { cert: Buffer; key: Buffer };
    expect(https.cert.toString()).toBe('CERT');
    expect(https.key.toString()).toBe('KEY');
    // plain `npm run dev` stays HTTP even when the certificate exists
    expect(createViteConfig('development', withTls).server?.https).toBeUndefined();
  });

  it('listens on the LAN so a phone can reach the dev server', () => {
    expect(createViteConfig('development', noTls).server?.host).toBe(true);
    expect(typeof config).toBe('function'); // the real export: a function of the mode (reads the repo .env)
  });

  it('proxies sockets WITHOUT rewriting Host (the server compares the Origin host to the Host header)', () => {
    const proxy = createViteConfig('development', noTls).server?.proxy as Record<string, ProxyOptions>;
    expect(proxy['/socket.io']?.ws).toBe(true);
    expect(proxy['/socket.io']?.changeOrigin ?? false).toBe(false);
    expect(proxy['/api']?.target).toBe('http://localhost:3030');
  });

  it('always proxies to the API\'s plain-HTTP port (a secure hop would make the cookie Secure and break a phone on http)', () => {
    const proxy = createViteConfig('development', withTls).server?.proxy as Record<string, ProxyOptions>;
    expect(proxy['/api']?.target).toBe('http://localhost:3030');
    expect(proxy['/socket.io']).toMatchObject({ target: 'http://localhost:3030', ws: true });
    expect(proxy['/api']?.secure).toBeUndefined();
    expect(resolveApiTarget({ PORT: '4000' })).toBe('http://localhost:4000');
    expect(resolveApiTarget({ HTTPS_PORT: '9443', ...withTls })).toBe('http://localhost:3030');
    expect(resolveApiTarget({ API_TARGET: 'http://10.0.0.2:1' })).toBe('http://10.0.0.2:1');
    const https = createViteConfig('development', { API_TARGET: 'https://10.0.0.2:8443' }).server?.proxy as Record<string, ProxyOptions>;
    expect(https['/api']).toMatchObject({ target: 'https://10.0.0.2:8443', secure: false });
  });

  it('ignores a certificate setting whose files are missing or half set', () => {
    expect(resolveDevTls({ TLS_CERT_FILE: certFile }, dir)).toBeNull();
    expect(resolveDevTls({ TLS_CERT_FILE: certFile, TLS_KEY_FILE: join(dir, 'nope.pem') }, dir)).toBeNull();
    expect(resolveDevTls({ TLS_CERT_FILE: 'server.pem', TLS_KEY_FILE: 'server-key.pem' }, dir)?.cert.toString()).toBe('CERT'); // relative to the repo root given
  });
});
