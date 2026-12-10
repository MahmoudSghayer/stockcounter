/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io as connect } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { certificateDnsNames, checkCertificate, missingDnsNames } from '../src/certs/follow-ip.js';
import type { InterfaceMap } from '../src/certs/lan.js';
import { defaultDnsNames, ensureCertificates } from '../src/certs/store.js';
import { setSetting } from '../src/db/app-settings.js';
import { NetworkNameService } from '../src/network/name-service.js';
import type { MdnsStatus } from '../src/network/mdns-responder.js';
import { isAllowedSocketOrigin } from '../src/realtime/socket.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createUserAndLogin } from './helpers/fixtures.js';

/**
 * The fixed phone name `extramarket.local`: the certificate names it, the HTTP → HTTPS redirect keeps whichever host the phone used,
 * the Socket.IO origin check and the CSP accept it, and the Settings page can see and change it.
 */

const root = mkdtempSync(join(tmpdir(), 'sc-fixed-name-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TLS_STUB = { certFile: 'unused.pem', keyFile: 'unused-key.pem' };
const WIFI: InterfaceMap = {
  'Wi-Fi': [{ address: '192.168.1.217', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:00:00:01', internal: false, cidr: '192.168.1.217/24' }],
};

/** A responder that records what the service asks of it. */
function fakeResponder(state: MdnsStatus = { state: 'running', hostname: 'extramarket.local', detail: null, conflictWith: null }) {
  const status = { ...state };
  return {
    status: vi.fn(() => ({ ...status })),
    configure: vi.fn((hostname: string | null) => {
      status.hostname = hostname;
      status.state = hostname ? 'running' : 'off';
      return Promise.resolve();
    }),
    refresh: vi.fn(() => Promise.resolve()),
    stop: vi.fn(() => Promise.resolve()),
    addresses: vi.fn(() => ['192.168.1.217']),
    set(next: Partial<MdnsStatus>) {
      Object.assign(status, next);
    },
  };
}

describe('the certificate names extramarket.local', () => {
  it('the SAN of a freshly issued certificate has the name next to the IP addresses', () => {
    const issued = ensureCertificates({ certsDir: join(root, 'certs-a'), ips: ['192.168.1.217'] });
    const pem = readFileSync(issued.paths.serverCert, 'utf8');
    expect(certificateDnsNames(pem)).toContain('extramarket.local');
    const san = new X509Certificate(pem).subjectAltName ?? '';
    expect(san).toContain('IP Address:192.168.1.217');
    expect(san).toContain('DNS:extramarket.local');
    expect(defaultDnsNames()).toContain('extramarket.local');
  });

  it('a changed name is added and the certificate is re-issued from the same CA and hot-reloaded; an unchanged name does nothing', () => {
    const certsDir = join(root, 'certs-b');
    const issued = ensureCertificates({ certsDir, ips: ['192.168.1.217'] });
    const config = { tls: { certFile: issued.paths.serverCert, keyFile: issued.paths.serverKey }, certsDir };
    const caBefore = readFileSync(issued.paths.caCert, 'utf8');
    const log = vi.fn();
    const reload = vi.fn();
    const base = { config, listIps: () => ['192.168.1.217'], log, reload };

    expect(checkCertificate({ ...base, dnsNames: () => ['extramarket.local'] })).toEqual({ reissued: false, added: [] });
    expect(reload).not.toHaveBeenCalled();

    const result = checkCertificate({ ...base, dnsNames: () => ['shop.local'] });
    expect(result).toEqual({ reissued: true, added: ['shop.local'] });
    expect(reload).toHaveBeenCalledTimes(1);
    const [cert] = reload.mock.calls[0] as [string, string];
    expect(certificateDnsNames(cert)).toEqual(expect.arrayContaining(['shop.local', 'extramarket.local']));
    expect(readFileSync(issued.paths.caCert, 'utf8')).toBe(caBefore); // the CA is never touched: phones that trust it keep trusting it
    expect(new X509Certificate(cert).verify(new X509Certificate(caBefore).publicKey)).toBe(true);
    expect(log.mock.calls.join(' ')).toContain('shop.local');

    expect(checkCertificate({ ...base, dnsNames: () => ['shop.local'] }).reissued).toBe(false);
    expect(missingDnsNames(cert, ['SHOP.local', 'other.local'])).toEqual(['other.local']);
  });
});

describe('HTTP → HTTPS redirect keeps the host the phone used (the name or the IP)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ config: { tls: TLS_STUB, httpsPort: 8443 } });
  });
  afterAll(async () => {
    await t.close();
  });
  const get = (path: string, host: string) => request(t.app).get(path).set('Host', host);

  it('http://extramarket.local → https://extramarket.local:8443, path and query kept; an IP stays an IP', async () => {
    for (const host of ['extramarket.local', 'extramarket.local:80', 'EXTRAMARKET.local']) {
      const res = await get('/scanner?x=1', host);
      expect(res.status, host).toBe(302);
      expect(res.headers.location).toBe('https://extramarket.local:8443/scanner?x=1');
    }
    expect((await get('/login', '192.168.1.217')).headers.location).toBe('https://192.168.1.217:8443/login');
  });

  it('the name is not "this PC itself": it is redirected like any phone address, while the API and the help screen stay on HTTP', async () => {
    expect((await get('/', 'extramarket.local')).status).toBe(302);
    expect((await get('/api/health', 'extramarket.local')).status).toBe(200);
    expect((await get('/help/https', 'extramarket.local')).status).not.toBe(302);
  });
});

describe('the origin check accepts the fixed name', () => {
  const origins = ['https://extramarket.local:8443', 'http://extramarket.local'];

  it('isAllowedSocketOrigin: the name origins pass whatever Host says, others do not', () => {
    expect(isAllowedSocketOrigin('https://extramarket.local:8443', '192.168.1.217:8443', origins)).toBe(true);
    expect(isAllowedSocketOrigin('http://extramarket.local', '192.168.1.217', origins)).toBe(true);
    expect(isAllowedSocketOrigin('http://extramarket.local', '192.168.1.217', [])).toBe(false);
    expect(isAllowedSocketOrigin('http://evil.example', 'extramarket.local', origins)).toBe(false);
    expect(isAllowedSocketOrigin('https://extramarket.local:9999', '192.168.1.217', origins)).toBe(false);
    expect(isAllowedSocketOrigin(undefined, 'extramarket.local', origins)).toBe(false);
    // and the normal same-host rule: a page opened on the name talks to the name
    expect(isAllowedSocketOrigin('http://extramarket.local', 'extramarket.local', [])).toBe(true);
  });

  describe('on a real Socket.IO handshake', () => {
    let t: TestApp;
    let cookie = '';
    const sockets: Socket[] = [];
    beforeAll(async () => {
      const network = { origins: () => origins } as unknown as NetworkNameService;
      t = await createTestApp({ socket: true, network });
      const user = await createUserAndLogin(t, { role: 'COUNTER' });
      const login = await request(t.app).post('/api/auth/login').send({ username: user.user.username, password: user.password });
      cookie = ((login.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sc_session=')) ?? '').split(';')[0] ?? '';
    });
    afterEach(() => {
      for (const s of sockets.splice(0)) s.close();
    });
    afterAll(async () => {
      await t.close();
    });
    const handshake = (origin: string) =>
      new Promise<Socket>((resolve, reject) => {
        const s = connect(t.baseUrl, { transports: ['websocket'], extraHeaders: { cookie, origin }, forceNew: true, reconnection: false });
        sockets.push(s);
        s.once('connect', () => resolve(s));
        s.once('connect_error', reject);
      });

    it('the page origins of the name connect (Host is the IP here, as behind a proxy); a foreign origin does not', async () => {
      expect((await handshake('http://extramarket.local')).connected).toBe(true);
      expect((await handshake('https://extramarket.local:8443')).connected).toBe(true);
      await expect(handshake('http://evil.example')).rejects.toBeTruthy();
    });
  });
});

describe('NetworkNameService (the name, its settings and the responder)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ config: { tls: TLS_STUB, httpsPort: 8443 } });
  });
  afterAll(async () => {
    await t.close();
  });
  afterEach(async () => {
    await setSetting(t.prisma, 'network.name', 'extramarket', null);
    await setSetting(t.prisma, 'network.mdnsEnabled', true, null);
  });

  function service(responder = fakeResponder()) {
    const onNameChanged = vi.fn();
    const svc = new NetworkNameService({ db: t.prisma, httpsPort: 8443, log: () => undefined, onNameChanged, interfaces: () => WIFI, responder });
    return { svc, responder, onNameChanged };
  }

  it('defaults: extramarket.local, on; the origins, the phone addresses (name first, IP as the fallback) and the health info', async () => {
    const { svc } = service();
    await svc.load();
    expect(svc.hostname()).toBe('extramarket.local');
    expect(svc.isEnabled()).toBe(true);
    svc.setPhonePort(80);
    expect(svc.origins()).toEqual(['https://extramarket.local:8443', 'http://extramarket.local']);
    expect(svc.phoneUrls()).toEqual({ name: 'http://extramarket.local', ips: ['http://192.168.1.217'] });
    expect(svc.healthInfo()).toEqual({ host: 'extramarket.local', ips: ['192.168.1.217'], httpPort: 80 });

    svc.setPhonePort(8000); // port 80 was taken: the name needs the port
    expect(svc.origins()).toContain('http://extramarket.local:8000');
    expect(svc.phoneUrls()).toEqual({ name: 'http://extramarket.local:8000', ips: ['http://192.168.1.217:8000'] });
  });

  it('a conflict or an error means the name is not offered (the IP is the only address to open)', async () => {
    const { svc, responder } = service();
    await svc.load();
    svc.setPhonePort(80);
    responder.set({ state: 'conflict', conflictWith: '192.168.1.50' });
    expect(svc.phoneUrls().name).toBeNull();
    expect(svc.healthInfo().host).toBeNull();
    expect(svc.healthInfo().ips).toEqual(['192.168.1.217']);
  });

  it('refresh() applies a changed name (certificate callback, responder reconfigured) and the on/off switch', async () => {
    const { svc, responder, onNameChanged } = service();
    await svc.start();
    expect(responder.configure).toHaveBeenLastCalledWith('extramarket.local');
    expect(onNameChanged).not.toHaveBeenCalled();

    await setSetting(t.prisma, 'network.name', 'shop', null);
    await svc.refresh();
    expect(onNameChanged).toHaveBeenCalledWith('shop.local');
    expect(responder.configure).toHaveBeenLastCalledWith('shop.local');
    expect(svc.origins()).toContain('https://shop.local:8443');

    await setSetting(t.prisma, 'network.mdnsEnabled', false, null);
    await svc.refresh();
    expect(responder.configure).toHaveBeenLastCalledWith(null);
    expect(svc.phoneUrls().name).toBeNull();
    expect(onNameChanged).toHaveBeenCalledTimes(1); // switching off does not change the name
    await svc.stop();
    expect(responder.stop).toHaveBeenCalled();
  });

  describe('the Settings API', () => {
    it('is admin-only', async () => {
      const counter = await createUserAndLogin(t, { role: 'COUNTER' });
      expect((await counter.agent.get('/api/settings/network')).status).toBe(403);
      expect((await t.agent().get('/api/settings/network')).status).toBe(401);
    });

    it('GET /network: the name, its status, the current addresses and what phones open', async () => {
      const { svc, responder } = service();
      t.ctx.network = svc;
      try {
        await svc.load();
        svc.setPhonePort(80);
        const { agent } = await createUserAndLogin(t);
        const res = await agent.get('/api/settings/network');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          name: 'extramarket',
          hostname: 'extramarket.local',
          enabled: true,
          mdns: { state: 'running', detail: null, conflictWith: null },
          ips: [{ name: 'Wi-Fi', address: '192.168.1.217' }],
          phoneUrls: { name: 'http://extramarket.local', ips: ['http://192.168.1.217'] },
          httpsPort: 8443,
        });

        responder.set({ state: 'conflict', detail: 'Another device (192.168.1.50) already answers extramarket.local.', conflictWith: '192.168.1.50' });
        const conflict = await agent.get('/api/settings/network');
        expect(conflict.body.mdns).toEqual({ state: 'conflict', detail: expect.stringContaining('192.168.1.50'), conflictWith: '192.168.1.50' });
        expect(conflict.body.phoneUrls.name).toBeNull();
      } finally {
        delete t.ctx.network;
      }
    });

    it('PATCH: the name is trimmed and lower-cased, bad names are refused, and the service is refreshed right away', async () => {
      const { svc, responder, onNameChanged } = service();
      t.ctx.network = svc;
      try {
        await svc.load();
        const { agent } = await createUserAndLogin(t);
        const ok = await agent.patch('/api/settings').send({ changes: { 'network.name': '  Shop-2 ' } });
        expect(ok.status).toBe(200);
        expect(ok.body.values['network.name']).toBe('shop-2');
        expect(ok.body.changed).toEqual(['network.name']);
        expect(onNameChanged).toHaveBeenCalledWith('shop-2.local');
        expect(responder.configure).toHaveBeenLastCalledWith('shop-2.local');
        expect((await agent.get('/api/settings/network')).body.hostname).toBe('shop-2.local');

        for (const bad of ['', 'two words', 'a.b', '-lead', 'trail-', 'x'.repeat(64), 'localhost', 'café']) {
          const res = await agent.patch('/api/settings').send({ changes: { 'network.name': bad } });
          expect(res.status, JSON.stringify(bad)).toBe(400);
        }

        const off = await agent.patch('/api/settings').send({ changes: { 'network.mdnsEnabled': false } });
        expect(off.status).toBe(200);
        expect(responder.configure).toHaveBeenLastCalledWith(null);
        const status = (await agent.get('/api/settings/network')).body;
        expect(status).toMatchObject({ enabled: false, mdns: { state: 'off' } });
        expect(status.phoneUrls.name).toBeNull();
      } finally {
        delete t.ctx.network;
      }
    });

    it('/api/health tells the help screen the name and the IP fallback; without the service it is unchanged', async () => {
      expect((await request(t.app).get('/api/health')).body).toEqual({ status: 'ok', https: { port: 8443 } });
      const { svc } = service();
      t.ctx.network = svc;
      try {
        await svc.load();
        svc.setPhonePort(80);
        const res = await request(t.app).get('/api/health').set('Host', '192.168.1.217');
        expect(res.body).toEqual({ status: 'ok', https: { port: 8443 }, network: { host: 'extramarket.local', ips: ['192.168.1.217'], httpPort: 80 } });
      } finally {
        delete t.ctx.network;
      }
    });

    it('the CSP allows the https and http origins of the name (and their ws/wss forms) for connections', async () => {
      const { svc } = service();
      t.ctx.network = svc;
      try {
        await svc.load();
        svc.setPhonePort(80);
        const csp = String((await request(t.app).get('/api/health')).headers['content-security-policy']);
        const connectSrc = /connect-src ([^;]*)/.exec(csp)?.[1] ?? '';
        for (const source of ["'self'", 'https://extramarket.local:8443', 'http://extramarket.local', 'wss://extramarket.local:8443', 'ws://extramarket.local']) {
          expect(connectSrc, source).toContain(source);
        }
      } finally {
        delete t.ctx.network;
      }
    });
  });
});
