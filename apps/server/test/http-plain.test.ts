/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io as connect } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureCertificates } from '../src/certs/store.js';
import { loadConfig, parseHttpPorts } from '../src/config/env.js';
import { listenOn, listenOnFirstFree } from '../src/http/listen.js';
import { isSameOriginPolling } from '../src/realtime/socket.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { TEST_PASSWORD, createUser, createCountSession, createProduct, opId } from './helpers/fixtures.js';

/**
 * The phones' main address is PLAIN HTTP (port 80, else 8000), because browsers refuse a live camera there and the app
 * must work anyway: login, cookies, headers, Socket.IO and the scan all run over HTTP, even when HTTPS is configured too.
 */

const root = mkdtempSync(join(tmpdir(), 'sc-http-plain-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sockets: Socket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
});

async function login(t: TestApp, username: string): Promise<{ cookie: string; setCookie: string }> {
  const res = await request(t.baseUrl).post('/api/auth/login').send({ username, password: TEST_PASSWORD });
  expect(res.status).toBe(200);
  const setCookie = (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sc_session=')) ?? '';
  return { cookie: setCookie.split(';')[0] ?? '', setCookie };
}

function connectSocket(url: string, transports: Array<'polling' | 'websocket'>, headers: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(url, { transports, extraHeaders: headers, forceNew: true, reconnection: false });
    sockets.push(socket);
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (error) => reject(error));
  });
}

describe('configuration for the plain-HTTP phone address', () => {
  it('HTTP_PORT: auto (default) tries 80 then 8000, a number is used alone, 0/off disables it', () => {
    expect(parseHttpPorts(undefined)).toEqual([80, 8000]);
    expect(parseHttpPorts('auto')).toEqual([80, 8000]);
    expect(parseHttpPorts(' AUTO ')).toEqual([80, 8000]);
    expect(parseHttpPorts('8000')).toEqual([8000]);
    expect(parseHttpPorts('0')).toEqual([]);
    expect(parseHttpPorts('off')).toEqual([]);
    expect(() => parseHttpPorts('banana')).toThrow(/HTTP_PORT/);
    expect(loadConfig({ DATA_DIR: root }).httpPorts).toEqual([80, 8000]);
    expect(loadConfig({ DATA_DIR: root, HTTP_PORT: '8080' }).httpPorts).toEqual([8080]);
  });

  it('configuring HTTPS does NOT force Secure cookies (only an explicit COOKIE_SECURE=true does)', () => {
    const { paths } = ensureCertificates({ certsDir: join(root, 'cfg-certs'), ips: ['192.168.1.5'] });
    const withTls = loadConfig({ DATA_DIR: root, TLS_CERT_FILE: paths.serverCert, TLS_KEY_FILE: paths.serverKey });
    expect(withTls.tls).not.toBeNull();
    expect(withTls.cookieSecure).toBe(false);
    expect(loadConfig({ DATA_DIR: root, COOKIE_SECURE: 'true' }).cookieSecure).toBe(true);
  });

  it('listenOnFirstFree skips a busy port and reports the one it took; none free gives null', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const busy = (blocker.address() as AddressInfo).port;
    try {
      const skipped: number[] = [];
      const server = http.createServer();
      const got = await listenOnFirstFree(server, '127.0.0.1', [busy, 0], (port, error) => {
        skipped.push(port);
        expect((error as NodeJS.ErrnoException).code).toBe('EADDRINUSE');
      });
      expect(skipped).toEqual([busy]);
      expect(got).toBe(0); // port 0 = any free port: the second candidate worked
      expect((server.address() as AddressInfo).port).not.toBe(busy);
      await new Promise<void>((resolve) => server.close(() => resolve()));

      const none = http.createServer();
      expect(await listenOnFirstFree(none, '127.0.0.1', [busy])).toBeNull();
      await expect(listenOn(http.createServer(), '127.0.0.1', busy)).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe('login, cookie and headers over plain HTTP (HTTPS configured as well)', () => {
  let t: TestApp;
  let username: string;
  beforeAll(async () => {
    const { paths } = ensureCertificates({ certsDir: join(root, 'certs'), ips: ['192.168.1.5'] });
    // exactly what the real server has when `npm run certs` was run: TLS configured, cookieSecure NOT forced
    t = await createTestApp({ config: { tls: { certFile: paths.serverCert, keyFile: paths.serverKey }, cookieSecure: false } });
    username = (await createUser(t)).user.username;
  });
  afterAll(() => t.close());

  it('logging in over http works and the session cookie is NOT Secure (a Secure cookie would be dropped on http)', async () => {
    const { setCookie } = await login(t, username);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).not.toMatch(/;\s*Secure/i);
    // and the cookie works: an authenticated call over http
    const agent = t.agent();
    await agent.post('/api/auth/login').send({ username, password: TEST_PASSWORD }).expect(200);
    expect((await agent.get('/api/auth/me')).status).toBe(200);
  });

  it('the same app over HTTPS marks the cookie Secure (decided per request, not by the config)', async () => {
    const certs = ensureCertificates({ certsDir: join(root, 'https-certs'), ips: ['127.0.0.1'] });
    const secure = https.createServer({ cert: readFileSync(certs.paths.serverCert), key: readFileSync(certs.paths.serverKey) }, t.app);
    await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', () => resolve()));
    const port = (secure.address() as AddressInfo).port;
    try {
      const body = JSON.stringify({ username, password: TEST_PASSWORD });
      const result = await new Promise<{ status: number; setCookie: string[]; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const req = https.request(
          { host: '127.0.0.1', port, path: '/api/auth/login', method: 'POST', ca: readFileSync(certs.paths.caCert), headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
          (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode ?? 0, setCookie: res.headers['set-cookie'] ?? [], headers: res.headers }));
          },
        );
        req.on('error', reject);
        req.end(body);
      });
      expect(result.status).toBe(200);
      expect(result.setCookie.join(';')).toMatch(/;\s*Secure/i);
      // HSTS must not appear even over HTTPS: it is remembered per HOST and would lock the http port out afterwards
      expect(result.headers['strict-transport-security']).toBeUndefined();
    } finally {
      secure.closeAllConnections();
      await new Promise<void>((resolve) => secure.close(() => resolve()));
    }
  });

  it('never sends HSTS or upgrade-insecure-requests (API, errors, with HTTPS configured)', async () => {
    for (const path of ['/api/health', '/api/nothing-here', '/api/auth/me']) {
      const res = await request(t.baseUrl).get(path);
      expect(res.headers['strict-transport-security'], path).toBeUndefined();
      const csp = String(res.headers['content-security-policy'] ?? '');
      expect(csp, path).not.toMatch(/upgrade-insecure-requests/);
      expect(csp, path).toContain("'wasm-unsafe-eval'"); // the barcode decoder runs as WASM
      expect(csp, path).toContain("connect-src 'self'");
      expect(String(res.headers['permissions-policy'])).toContain('camera=(self)');
    }
  });

  it('a scan works end to end over http with the cookie', async () => {
    const { cookie } = await login(t, username);
    const owner = await createUser(t);
    const session = await createCountSession(t, owner.user.id);
    await createProduct(t, { countSessionId: session.id, userId: owner.user.id, barcode: '5901234123457' });
    const scan = await request(t.baseUrl).post('/api/scan').set('Cookie', cookie).send({ clientOpId: opId('plain-http'), barcode: '5901234123457', method: 'CAMERA' });
    expect(scan.status).toBe(200);
    expect(scan.body.status).toBe('FOUND');
  });
});

describe('Socket.IO over plain HTTP: WebSocket first, long-polling as the fallback', () => {
  let t: TestApp;
  let cookie: string;
  beforeAll(async () => {
    t = await createTestApp({ socket: true });
    const { user } = await createUser(t);
    await createCountSession(t, user.id);
    cookie = (await login(t, user.username)).cookie;
  });
  afterAll(() => t.close());

  it('connects over WebSocket with the page origin (http://host:port)', async () => {
    const socket = await connectSocket(t.baseUrl, ['websocket'], { cookie, origin: t.baseUrl });
    expect(socket.io.engine.transport.name).toBe('websocket');
  });

  it('connects over LONG-POLLING without an Origin header (browsers send none on same-origin polling) and receives live events', async () => {
    const socket = await connectSocket(t.baseUrl, ['polling'], { cookie });
    expect(socket.io.engine.transport.name).toBe('polling');
    const activity = new Promise<{ event: { action: string; barcode: string | null } }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no activity:new over polling')), 5000);
      socket.once('activity:new', (payload: { event: { action: string; barcode: string | null } }) => {
        clearTimeout(timer);
        resolve(payload);
      });
    });
    const res = await request(t.baseUrl).post('/api/scan').set('Cookie', cookie).send({ clientOpId: opId('poll'), barcode: '7290000000099', method: 'MANUAL' });
    expect(res.status).toBe(200);
    expect((await activity).event).toMatchObject({ action: 'BARCODE_SCAN', barcode: '7290000000099' });
  });

  it('the DEFAULT web-client transports (polling first, then an upgrade to WebSocket) connect and upgrade', async () => {
    const socket = await connectSocket(t.baseUrl, ['polling', 'websocket'], { cookie, origin: t.baseUrl });
    await vi.waitFor(() => expect(socket.io.engine.transport.name).toBe('websocket'), { timeout: 4000 });
    expect(socket.connected).toBe(true);
  });

  it('still refuses what must be refused: no cookie, a foreign Origin, a cross-site polling request, a WebSocket without Origin', async () => {
    await expect(connectSocket(t.baseUrl, ['polling'], {})).rejects.toThrow(/UNAUTHENTICATED/);
    await expect(connectSocket(t.baseUrl, ['polling'], { cookie, origin: 'http://evil.example' })).rejects.toThrow(/./);
    await expect(connectSocket(t.baseUrl, ['polling'], { cookie, 'sec-fetch-site': 'cross-site' })).rejects.toThrow(/./);
    await expect(connectSocket(t.baseUrl, ['websocket'], { cookie })).rejects.toThrow(/./);
  });

  it('isSameOriginPolling: only a polling request with no Origin that is not cross-site', () => {
    const req = (url: string, headers: Record<string, string> = {}) => ({ url, headers }) as Pick<http.IncomingMessage, 'url' | 'headers'>;
    expect(isSameOriginPolling(req('/socket.io/?EIO=4&transport=polling'))).toBe(true);
    expect(isSameOriginPolling(req('/socket.io/?EIO=4&transport=polling', { 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(isSameOriginPolling(req('/socket.io/?EIO=4&transport=polling', { 'sec-fetch-site': 'none' }))).toBe(true);
    expect(isSameOriginPolling(req('/socket.io/?EIO=4&transport=polling', { 'sec-fetch-site': 'cross-site' }))).toBe(false);
    expect(isSameOriginPolling(req('/socket.io/?EIO=4&transport=polling', { 'sec-fetch-site': 'same-site' }))).toBe(false);
    expect(isSameOriginPolling(req('/socket.io/?EIO=4&transport=polling', { origin: 'http://x' }))).toBe(false);
    expect(isSameOriginPolling(req('/socket.io/?EIO=4&transport=websocket'))).toBe(false);
    expect(isSameOriginPolling(req('/socket.io/'))).toBe(false);
  });
});
