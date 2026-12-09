import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { createCertHelperApp } from '../src/certs/helper-server.js';
import { listLanIPv4 } from '../src/certs/lan.js';
import type { InterfaceMap } from '../src/certs/lan.js';
import { SERVER_CERT_DAYS, fingerprintSha256 } from '../src/certs/pki.js';
import { certPaths, ensureCertificates } from '../src/certs/store.js';

const root = mkdtempSync(join(tmpdir(), 'sc-certs-test-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function iface(address: string, mac = 'a4:c3:f0:11:22:33', overrides: Partial<NetworkInterfaceInfo> = {}): NetworkInterfaceInfo {
  return { address, netmask: '255.255.255.0', family: 'IPv4', mac, internal: false, cidr: `${address}/24`, ...overrides } as NetworkInterfaceInfo;
}

describe('listLanIPv4 (which addresses go into the certificate)', () => {
  const adapters: InterfaceMap = {
    'Wi-Fi': [iface('192.168.1.210'), iface('fe80::1', 'a4:c3:f0:11:22:33', { family: 'IPv6' })],
    Ethernet: [iface('10.0.0.5', 'b8:ca:3a:00:00:01')],
    'vEthernet (WSL (Hyper-V firewall))': [iface('172.21.176.1', '00:15:5d:aa:bb:cc')],
    'vEthernet (Default Switch)': [iface('172.19.96.1', '00:15:5d:dd:ee:ff')],
    'Ethernet 2': [iface('169.254.137.181')],
    'Ethernet 3': [iface('192.168.56.1', '08:00:27:12:34:56')],
    'Bluetooth Network Connection': [iface('169.254.131.252')],
    'Loopback Pseudo-Interface 1': [iface('127.0.0.1', '00:00:00:00:00:00', { internal: true })],
    Tailscale: [iface('100.101.102.103', 'aa:bb:cc:dd:ee:ff')],
  };

  it('keeps Wi-Fi and Ethernet, drops WSL/Hyper-V, VMs, VPNs, link-local, loopback and IPv6', () => {
    expect(listLanIPv4(adapters)).toEqual([
      { name: 'Wi-Fi', address: '192.168.1.210' },
      { name: 'Ethernet', address: '10.0.0.5' },
    ]);
  });

  it('accepts the numeric family older Node versions report', () => {
    const old: InterfaceMap = { 'Wi-Fi': [iface('192.168.1.7', 'a4:c3:f0:11:22:33', { family: 4 as unknown as 'IPv4' })] };
    expect(listLanIPv4(old)).toEqual([{ name: 'Wi-Fi', address: '192.168.1.7' }]);
  });
});

describe('npm run certs: root CA + server certificate', () => {
  const dir = join(root, 'certs');
  let first: ReturnType<typeof ensureCertificates>;
  beforeAll(() => {
    first = ensureCertificates({ certsDir: dir, ips: ['192.168.1.210'], dnsNames: ['shop-pc'] });
  });

  it('writes the CA (PEM + DER), the server pair and an info file', () => {
    const paths = certPaths(dir);
    for (const file of [paths.caCert, paths.caCertDer, paths.caKey, paths.serverCert, paths.serverKey, paths.info]) {
      expect(readFileSync(file).length).toBeGreaterThan(0);
    }
    expect(first.caCreated).toBe(true);
    expect(readFileSync(paths.caCertDer)).toEqual(new X509Certificate(readFileSync(paths.caCert)).raw);
  });

  it('puts the LAN IP, loopback, host names and localhost in the leaf SAN', () => {
    const leaf = new X509Certificate(readFileSync(certPaths(dir).serverCert));
    const san = leaf.subjectAltName ?? '';
    expect(san).toContain('IP Address:192.168.1.210');
    expect(san).toContain('IP Address:127.0.0.1');
    expect(san).toContain('DNS:localhost');
    expect(san).toContain('DNS:shop-pc');
    expect(first.info.ips).toContain('192.168.1.210');
  });

  it('chains to the CA: signed by it, a leaf (not a CA), the CA is a self-signed CA', () => {
    const ca = new X509Certificate(readFileSync(certPaths(dir).caCert));
    const leaf = new X509Certificate(readFileSync(certPaths(dir).serverCert));
    expect(leaf.checkIssued(ca)).toBe(true);
    expect(leaf.verify(ca.publicKey)).toBe(true);
    expect(ca.verify(ca.publicKey)).toBe(true);
    expect(ca.ca).toBe(true);
    expect(leaf.ca).toBe(false);
    expect(leaf.keyUsage).toContain('1.3.6.1.5.5.7.3.1'); // serverAuth
  });

  it('keeps the leaf under Apple\'s 825-day limit', () => {
    const leaf = new X509Certificate(readFileSync(certPaths(dir).serverCert));
    const days = (new Date(leaf.validTo).getTime() - new Date(leaf.validFrom).getTime()) / 86_400_000;
    expect(days).toBeLessThanOrEqual(825);
    expect(SERVER_CERT_DAYS).toBeLessThanOrEqual(825);
  });

  it('a real TLS handshake succeeds with the CA as the only trust anchor, and fails without it', async () => {
    const paths = certPaths(dir);
    const server = https.createServer({ cert: readFileSync(paths.serverCert), key: readFileSync(paths.serverKey) }, (_req, res) => {
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    try {
      const body = await new Promise<string>((resolve, reject) => {
        https
          .get({ host: '127.0.0.1', port, ca: readFileSync(paths.caCert), path: '/' }, (res) => {
            let text = '';
            res.on('data', (chunk: Buffer) => (text += chunk.toString()));
            res.on('end', () => resolve(text));
          })
          .on('error', reject);
      });
      expect(body).toBe('ok');

      await expect(
        new Promise((resolve, reject) => {
          https.get({ host: '127.0.0.1', port, path: '/' }, resolve).on('error', reject);
        }),
      ).rejects.toThrow(/self[- ]signed|unable to verify|certificate/i);

      // The phone connects by IP: the certificate must match that exact address.
      const leaf = await new Promise<tls.PeerCertificate>((resolve, reject) => {
        const socket = tls.connect({ host: '127.0.0.1', port, ca: readFileSync(paths.caCert) }, () => {
          const cert = socket.getPeerCertificate();
          socket.end();
          resolve(cert);
        });
        socket.on('error', reject);
      });
      expect(tls.checkServerIdentity('192.168.1.210', leaf)).toBeUndefined();
      expect(tls.checkServerIdentity('192.168.1.99', leaf)).toBeInstanceOf(Error);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('re-running keeps the CA, issues a new leaf, and follows an IP change', () => {
    const second = ensureCertificates({ certsDir: dir, ips: ['192.168.1.99'] });
    expect(second.caCreated).toBe(false);
    expect(second.info.caSha256).toBe(first.info.caSha256);
    const san = new X509Certificate(readFileSync(certPaths(dir).serverCert)).subjectAltName ?? '';
    expect(san).toContain('IP Address:192.168.1.99');
    expect(san).not.toContain('192.168.1.210');
    const ca = new X509Certificate(readFileSync(certPaths(dir).caCert));
    expect(new X509Certificate(readFileSync(certPaths(dir).serverCert)).verify(ca.publicKey)).toBe(true);
  });

  it('--force-new-ca creates another CA; an incomplete CA is an error, not a silent replacement', () => {
    const own = join(root, 'certs-force');
    const a = ensureCertificates({ certsDir: own, ips: ['192.168.1.1'] });
    const b = ensureCertificates({ certsDir: own, ips: ['192.168.1.1'], forceNewCa: true });
    expect(b.caCreated).toBe(true);
    expect(b.info.caSha256).not.toBe(a.info.caSha256);

    unlinkSync(certPaths(own).caKey);
    expect(() => ensureCertificates({ certsDir: own, ips: [] })).toThrow(/incomplete/);
  });

  it('replaces a CA that has expired (and says so)', () => {
    const own = join(root, 'certs-expired');
    ensureCertificates({ certsDir: own, ips: ['192.168.1.1'] });
    const later = ensureCertificates({ certsDir: own, ips: ['192.168.1.1'], now: new Date(Date.now() + 11 * 365 * 86_400_000) });
    expect(later.caCreated).toBe(true);
    expect(later.caReplacedExpired).toBe(true);
  });

  it('config: the certs live in <DATA_DIR>/certs and the helper is OPT-IN (off by default, a port turns it on)', () => {
    const base = loadConfig({ DATA_DIR: join(root, 'data') });
    expect(base.certsDir).toBe(join(root, 'data', 'certs'));
    expect(base.certHelperPort).toBe(0); // nothing listens on 8080 unless asked
    expect(loadConfig({ DATA_DIR: root, HTTP_HELPER_PORT: '8080' }).certHelperPort).toBe(8080);
    expect(loadConfig({ DATA_DIR: root, HTTP_HELPER_PORT: '9090' }).certHelperPort).toBe(9090);
    expect(loadConfig({ DATA_DIR: root, HTTP_HELPER_PORT: '0' }).certHelperPort).toBe(0);
  });
});

describe('the plain-HTTP helper (port 8080)', () => {
  const dir = join(root, 'helper-certs');
  let app: ReturnType<typeof createCertHelperApp>;
  beforeAll(() => {
    ensureCertificates({ certsDir: dir, ips: ['192.168.1.210'] });
    app = createCertHelperApp({ certsDir: dir, httpsPort: 8443 });
  });

  it('/ is a bilingual page with the Android and iPhone steps, the CA fingerprint and the HTTPS app link', async () => {
    const res = await request(app).get('/').set('Host', '192.168.1.210:8080');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    const html = res.text;
    expect(html).toContain('התקנת תעודת האבטחה בטלפון');
    expect(html).toContain('Install the security certificate on your phone');
    expect(html).toContain('CA certificate'); // Android
    expect(html).toContain('Certificate Trust Settings'); // iPhone
    expect(html).toContain('href="/rootCA.crt"');
    expect(html).toContain('href="https://192.168.1.210:8443/"');
    const ca = readFileSync(certPaths(dir).caCert, 'utf8');
    expect(html).toContain(fingerprintSha256(ca));
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('/rootCA.crt is the DER certificate, /rootCA.pem the PEM one', async () => {
    const paths = certPaths(dir);
    const der = await request(app).get('/rootCA.crt').buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(der.status).toBe(200);
    expect(der.headers['content-type']).toContain('application/x-x509-ca-cert');
    expect(der.body).toEqual(readFileSync(paths.caCertDer));

    const pem = await request(app).get('/rootCA.pem');
    expect(pem.status).toBe(200);
    expect(pem.headers['content-type']).toContain('application/x-pem-file');
    expect(pem.text).toBe(readFileSync(paths.caCert, 'utf8'));
    expect(pem.text).toContain('BEGIN CERTIFICATE');
    expect(pem.text).not.toContain('PRIVATE KEY');
  });

  it('every other path redirects to HTTPS (path and query kept, method kept with 307)', async () => {
    const res = await request(app).get('/login?next=%2Fscanner').set('Host', '192.168.1.210:8080');
    expect(res.status).toBe(307);
    expect(res.headers.location).toBe('https://192.168.1.210:8443/login?next=%2Fscanner');
    const post = await request(app).post('/api/auth/login').set('Host', 'desktop-pc:8080');
    expect(post.status).toBe(307);
    expect(post.headers.location).toBe('https://desktop-pc:8443/api/auth/login');
  });

  it('never serves a private key, and a forged Host header cannot steer the redirect', async () => {
    for (const path of ['/rootCA-key.pem', '/server-key.pem', '/server.pem', '/info.json', '/..%2fserver-key.pem', '/%2e%2e/rootCA-key.pem']) {
      const res = await request(app).get(path).set('Host', '192.168.1.210:8080');
      expect(res.status, path).toBe(307);
      expect(res.text).not.toContain('PRIVATE KEY');
    }
    const forged = await request(app).get('/x').set('Host', 'evil.example.com/@attacker.test');
    expect(forged.headers.location).toBe('https://localhost:8443/x');
  });

  it('says what to do when `npm run certs` has not run yet', async () => {
    const empty = createCertHelperApp({ certsDir: join(root, 'nothing-here'), httpsPort: 8443 });
    const page = await request(empty).get('/');
    expect(page.status).toBe(200);
    expect(page.text).toContain('npm run certs');
    const crt = await request(empty).get('/rootCA.crt');
    expect(crt.status).toBe(404);
  });
});
