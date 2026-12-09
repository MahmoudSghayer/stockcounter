import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { io as connect } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { certificateIps, checkCertificate, missingIps, startCertificateWatcher } from '../src/certs/follow-ip.js';
import { certPaths, ensureCertificates } from '../src/certs/store.js';
import { setSetting } from '../src/db/app-settings.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { TEST_PASSWORD, createCountSession, createProduct, createUser } from './helpers/fixtures.js';

/**
 * Phones get a LIVE in-page camera scanner only on a secure page: the plain-HTTP address sends PAGES on to the HTTPS address (the
 * local CA, one warning tap per phone), the certificate follows the PC's IP, and everything keeps working over that HTTPS.
 */

const root = mkdtempSync(join(tmpdir(), 'sc-https-phone-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sockets: Socket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
});

const PHONE = '172.20.10.3';
const TLS_STUB = { certFile: 'unused.pem', keyFile: 'unused-key.pem' };

describe('HTTP → HTTPS redirect of pages', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ config: { tls: TLS_STUB, httpsPort: 8443 } });
  });
  afterAll(async () => {
    await t.close();
  });
  const get = (path: string, host: string) => request(t.app).get(path).set('Host', host);

  it('a page opened on the plain-HTTP address is sent (302) to the same host on the HTTPS port, path and query kept', async () => {
    const res = await get('/scanner', PHONE);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`https://${PHONE}:8443/scanner`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await get('/products?q=milk&page=2', `${PHONE}:80`)).headers.location).toBe(`https://${PHONE}:8443/products?q=milk&page=2`);
    expect((await get('/', `${PHONE}:3030`)).headers.location).toBe(`https://${PHONE}:8443/`);
    expect((await get('/login', 'stock.local')).headers.location).toBe('https://stock.local:8443/login');
    const head = await request(t.app).head('/scanner').set('Host', PHONE);
    expect(head.status).toBe(302);
  });

  it('the API and the live-update channel stay on HTTP: /api/health (which says where HTTPS is), /api/auth, /socket.io', async () => {
    const health = await get('/api/health', PHONE);
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: 'ok', https: { port: 8443 } });
    expect((await get('/api/auth/me', PHONE)).status).toBe(401); // reached the API (no login), not redirected
    expect((await get('/socket.io/?EIO=4&transport=polling', PHONE)).status).not.toBe(302);
    expect((await get('/api', PHONE)).status).not.toBe(302);
  });

  it('the first-time help screen and static files stay on HTTP: a phone that does not trust the certificate yet must be able to read the help', async () => {
    for (const path of ['/help/https', '/help', '/assets/index-abc123.js', '/theme-boot.js', '/favicon.ico', '/rootCA.crt']) {
      expect((await get(path, PHONE)).status, path).not.toBe(302);
    }
    expect((await get('/scanner', PHONE)).status).toBe(302); // pages still go to HTTPS
  });

  it('only page navigations: a POST is never redirected', async () => {
    const res = await request(t.app).post('/anything').set('Host', PHONE).send({});
    expect(res.status).not.toBe(302);
  });

  it('this PC itself (localhost, 127.x, ::1) is never redirected', async () => {
    for (const host of ['localhost', 'localhost:3030', '127.0.0.1', '127.0.0.1:80', '[::1]:3030', 'app.localhost']) {
      expect((await get('/scanner', host)).status, host).not.toBe(302);
    }
  });

  it('a Host header that is not a plain host name or IP address is never put into a redirect', async () => {
    for (const host of ['evil.com/x', 'a b', 'x@y.com', 'ex"ample.com']) {
      const res = await get('/scanner', host);
      expect(res.status, host).not.toBe(302);
    }
  });

  it('the owner can switch it off (setting network.redirectToHttps) and on again, without a restart', async () => {
    expect((await get('/scanner', PHONE)).status).toBe(302); // on by default
    await setSetting(t.prisma, 'network.redirectToHttps', false, null);
    expect((await get('/scanner', PHONE)).status).not.toBe(302);
    expect((await get('/api/health', PHONE)).status).toBe(200);
    await setSetting(t.prisma, 'network.redirectToHttps', true, null);
    expect((await get('/scanner', PHONE)).status).toBe(302);
  });

  it('without HTTPS configured nothing is redirected and health has no https field', async () => {
    const plain = await createTestApp();
    try {
      expect((await request(plain.app).get('/scanner').set('Host', PHONE)).status).not.toBe(302);
      expect((await request(plain.app).get('/api/health').set('Host', PHONE)).body).toEqual({ status: 'ok' });
    } finally {
      await plain.close();
    }
  });

  it('no HSTS is ever sent (it is remembered per host and would lock the plain-HTTP address out)', async () => {
    const res = await get('/api/health', PHONE);
    expect(res.headers['strict-transport-security']).toBeUndefined();
    expect(String(res.headers['content-security-policy'])).not.toContain('upgrade-insecure-requests');
  });
});

describe('everything works over the HTTPS address with the local-CA certificate', () => {
  let t: TestApp;
  let server: https.Server;
  let port: number;
  let ca: string;
  const certsDir = join(root, 'certs-live');

  beforeAll(async () => {
    const issued = ensureCertificates({ certsDir, ips: ['127.0.0.1', PHONE] });
    ca = readFileSync(issued.paths.caCert, 'utf8');
    t = await createTestApp({ socket: true, config: { tls: { certFile: issued.paths.serverCert, keyFile: issued.paths.serverKey }, certsDir, httpsPort: 8443 } });
    server = https.createServer({ cert: readFileSync(issued.paths.serverCert), key: readFileSync(issued.paths.serverKey) }, t.app);
    t.socketRealtime?.attach(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await t.close();
  });

  interface Reply {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
  }
  const secure = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = https.request(
        { host: '127.0.0.1', port, method, path, ca, servername: '127.0.0.1', headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}), ...headers } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  const json = (reply: Reply): unknown => JSON.parse(reply.body.toString('utf8'));
  const sessionCookie = (reply: Reply): string => ((reply.headers['set-cookie'] as string[]).find((c) => c.startsWith('sc_session=')) ?? '').split(';')[0] ?? '';

  it('the page is not redirected on HTTPS (no loop) and the headers are right: CSP for self, no HSTS', async () => {
    const health = await secure('GET', '/api/health', { Host: `${PHONE}:${port}` });
    expect(health.status).toBe(200);
    expect(json(health)).toEqual({ status: 'ok', https: { port: 8443 } });
    expect(String(health.headers['content-security-policy'])).toContain("connect-src 'self'");
    expect(health.headers['strict-transport-security']).toBeUndefined();
    expect(health.headers['permissions-policy']).toContain('camera=(self)');
    const page = await secure('GET', '/scanner', { Host: `${PHONE}:${port}` });
    expect(page.status).not.toBe(302);
  });

  it('login over HTTPS sets a Secure, HttpOnly, SameSite=Strict cookie', async () => {
    const { user } = await createUser(t, { username: 'phoneadmin' });
    const login = await secure('POST', '/api/auth/login', {}, { username: user.username, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    const cookie = (login.headers['set-cookie'] as string[]).find((c) => c.startsWith('sc_session=')) ?? '';
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Strict/i);
    const me = await secure('GET', '/api/auth/me', { Cookie: cookie.split(';')[0] ?? '' });
    expect(me.status).toBe(200);
  });

  it('a login made over plain HTTP still works over HTTPS (continuity: the cookie value is the same session)', async () => {
    const { user } = await createUser(t, { username: 'continuity' });
    const login = await request(t.app).post('/api/auth/login').send({ username: user.username, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    const httpCookie = ((login.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sc_session=')) ?? '').split(';')[0] ?? '';
    expect((await request(t.app).get('/api/auth/me').set('Cookie', httpCookie)).status).toBe(200);
    expect(login.headers['set-cookie']?.toString()).not.toMatch(/;\s*Secure/i); // over HTTP: no Secure flag (the phone can still log in)
    expect((await secure('GET', '/api/auth/me', { Cookie: httpCookie })).status).toBe(200);
  });

  it('Socket.IO works over HTTPS with the WEBSOCKET transport disabled (long-polling only, as when an iPhone refuses wss with an untrusted certificate)', async () => {
    const { user } = await createUser(t, { username: 'polling' });
    const cookie = sessionCookie(await secure('POST', '/api/auth/login', {}, { username: user.username, password: TEST_PASSWORD }));
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = connect(`https://127.0.0.1:${port}`, { transports: ['polling'], extraHeaders: { Cookie: cookie }, ca, forceNew: true, reconnection: false });
      sockets.push(s);
      s.once('connect', () => resolve(s));
      s.once('connect_error', reject);
    });
    expect(socket.connected).toBe(true);
    expect(socket.io.engine.transport.name).toBe('polling');
    // and a live event really arrives on it
    const received = new Promise<unknown>((resolve) => socket.once('session:status', resolve));
    t.ctx.realtime.emitSessionStatus({ session: { id: 's', name: 'x', status: 'ACTIVE' } as never });
    expect(await received).toBeTruthy();
  });

  it('Socket.IO over HTTPS with the websocket transport too (wss, when the browser allows it)', async () => {
    const { user } = await createUser(t, { username: 'ws' });
    const cookie = sessionCookie(await secure('POST', '/api/auth/login', {}, { username: user.username, password: TEST_PASSWORD }));
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = connect(`https://127.0.0.1:${port}`, { transports: ['websocket'], extraHeaders: { Cookie: cookie, Origin: `https://127.0.0.1:${port}` }, ca, forceNew: true, reconnection: false });
      sockets.push(s);
      s.once('connect', () => resolve(s));
      s.once('connect_error', reject);
    });
    expect(socket.io.engine.transport.name).toBe('websocket');
  });

  it('an Excel download over HTTPS: the filled count notebook and the four-sheet export', async () => {
    const { user } = await createUser(t, { username: 'excelman' });
    const cookie = sessionCookie(await secure('POST', '/api/auth/login', {}, { username: user.username, password: TEST_PASSWORD }));
    const session = await createCountSession(t, user.id, { name: 'HTTPS count' });
    await createProduct(t, { countSessionId: session.id, userId: user.id, name: 'Milk', quantity: 3 });
    for (const path of [`/api/excel/export/template?countSessionId=${session.id}`, `/api/excel/export?countSessionId=${session.id}&lang=he`]) {
      const res = await secure('GET', path, { Cookie: cookie });
      expect(res.status, path).toBe(200);
      expect(String(res.headers['content-type'])).toContain('spreadsheetml.sheet');
      expect(res.body.subarray(0, 2).toString()).toBe('PK'); // a real .xlsx (zip)
      expect(String(res.headers['content-disposition'])).toContain('attachment');
    }
  });
});

describe('the certificate follows the IP', () => {
  const make = (name: string, ips: string[]) => {
    const certsDir = join(root, name);
    const issued = ensureCertificates({ certsDir, ips });
    return { certsDir, paths: issued.paths, config: { certsDir, tls: { certFile: issued.paths.serverCert, keyFile: issued.paths.serverKey } } };
  };
  const read = (file: string) => readFileSync(file, 'utf8');

  it('reads the IP addresses a certificate names, and which current ones are missing', () => {
    const { paths } = make('san', ['192.168.1.199']);
    const pem = read(paths.serverCert);
    expect(certificateIps(pem)).toEqual(expect.arrayContaining(['127.0.0.1', '192.168.1.199']));
    expect(missingIps(pem, ['192.168.1.199', PHONE])).toEqual([PHONE]);
    expect(missingIps(pem, ['192.168.1.199'])).toEqual([]);
  });

  it('nothing to do while the certificate names every current address (no re-issue, no reload)', () => {
    const { config, paths } = make('same', ['192.168.1.199']);
    const before = read(paths.serverCert);
    const reloads: string[] = [];
    const logs: string[] = [];
    const result = checkCertificate({ config, listIps: () => ['192.168.1.199'], log: (m) => logs.push(m), reload: (c) => reloads.push(c) });
    expect(result).toEqual({ reissued: false, added: [] });
    expect(reloads).toHaveLength(0);
    expect(logs).toHaveLength(0);
    expect(read(paths.serverCert)).toBe(before);
  });

  it('a new address (the iPhone hotspot): the leaf is re-issued from the SAME CA, loaded with no restart, and logged', () => {
    const { config, paths } = make('newip', ['192.168.1.199']);
    const caBefore = read(paths.caCert);
    const caKeyBefore = read(paths.caKey);
    const leafBefore = read(paths.serverCert);
    const reloads: Array<{ cert: string; key: string }> = [];
    const logs: string[] = [];

    const result = checkCertificate({ config, listIps: () => [PHONE], log: (m) => logs.push(m), reload: (cert, key) => reloads.push({ cert, key }) });

    expect(result).toEqual({ reissued: true, added: [PHONE] });
    expect(reloads).toHaveLength(1);
    expect(reloads[0]?.cert).toBe(read(paths.serverCert));
    expect(reloads[0]?.cert).not.toBe(leafBefore);
    expect(certificateIps(reloads[0]?.cert ?? '')).toEqual(expect.arrayContaining(['127.0.0.1', PHONE]));
    // the CA is untouched (phones that trust it keep trusting it) and still signs the new leaf
    expect(read(paths.caCert)).toBe(caBefore);
    expect(read(paths.caKey)).toBe(caKeyBefore);
    const leaf = new X509Certificate(reloads[0]?.cert ?? '');
    const caCert = new X509Certificate(caBefore);
    expect(leaf.verify(caCert.publicKey)).toBe(true);
    expect(leaf.checkIssued(caCert)).toBe(true);
    expect(logs.join('\n')).toMatch(new RegExp(`\\[certs\\].*${PHONE.replaceAll('.', '\\.')}.*re-issued.*without a restart`));
    expect(logs.join('\n')).not.toMatch(/WARNING/);
  });

  it('with no network at all nothing is changed', () => {
    const { config } = make('offline', ['192.168.1.199']);
    expect(checkCertificate({ config, listIps: () => [], log: () => undefined, reload: () => undefined })).toEqual({ reissued: false, added: [] });
  });

  it("a certificate that is not the one in DATA_DIR/certs (the owner's own) is never overwritten", () => {
    const { paths, certsDir } = make('own', ['192.168.1.199']);
    const other = make('own-elsewhere', ['192.168.1.199']);
    const logs: string[] = [];
    const before = read(other.paths.serverCert);
    const result = checkCertificate({
      config: { certsDir, tls: { certFile: other.paths.serverCert, keyFile: other.paths.serverKey } },
      listIps: () => [PHONE],
      log: (m) => logs.push(m),
      reload: () => {
        throw new Error('must not reload');
      },
    });
    expect(result.reissued).toBe(false);
    expect(read(other.paths.serverCert)).toBe(before);
    expect(read(paths.serverCert)).toBeTruthy();
    expect(logs.join('\n')).toMatch(/not touched/);
  });

  it('without TLS configured it does nothing at all', () => {
    expect(checkCertificate({ config: { certsDir: root, tls: null }, listIps: () => [PHONE], log: () => undefined, reload: () => undefined })).toEqual({ reissued: false, added: [] });
  });

  it('a RUNNING https server serves the new certificate to the next connection (setSecureContext, no restart)', async () => {
    const { config, paths } = make('hot', ['192.168.1.199']);
    const server = https.createServer({ cert: read(paths.serverCert), key: read(paths.serverKey) }, (_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const ca = read(paths.caCert);
    const peerIps = (): Promise<string[]> =>
      new Promise((resolve, reject) => {
        const socket = tls.connect({ host: '127.0.0.1', port, ca, servername: '127.0.0.1' }, () => {
          const san = socket.getPeerCertificate().subjectaltname ?? '';
          socket.end();
          resolve(san.split(', ').filter((e) => e.startsWith('IP Address:')).map((e) => e.slice('IP Address:'.length)));
        });
        socket.on('error', reject);
      });
    try {
      expect(await peerIps()).not.toContain(PHONE);
      const result = checkCertificate({ config, listIps: () => [PHONE], log: () => undefined, reload: (cert, key) => server.setSecureContext({ cert, key }) });
      expect(result.reissued).toBe(true);
      expect(await peerIps()).toContain(PHONE); // the SAME running server, a new certificate, no restart
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('the watcher checks again and again: an address that appears later is picked up', async () => {
    const { config } = make('watch', ['192.168.1.199']);
    let ips = ['192.168.1.199'];
    const reloads: string[] = [];
    const watcher = startCertificateWatcher({ config, listIps: () => ips, log: () => undefined, reload: (c) => reloads.push(c), intervalMs: 20 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(reloads).toHaveLength(0); // nothing changed
      ips = ['192.168.1.199', PHONE];
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(reloads).toHaveLength(1); // re-issued once, then the certificate names it and the next checks do nothing
      expect(certificateIps(reloads[0] ?? '')).toContain(PHONE);
    } finally {
      watcher.stop();
    }
    expect(certPaths(config.certsDir).serverCert).toBeTruthy();
  });
});
