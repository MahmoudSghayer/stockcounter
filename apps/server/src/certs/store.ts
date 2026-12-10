import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { defaultSettings, mdnsHostname } from '@stockcounter/shared';
import { createRootCa, fingerprintSha256, issueServerCertificate, pemToDer } from './pki.js';

/** Files `npm run certs` keeps in `<DATA_DIR>/certs`. Only the two `server*` files and `rootCA.pem/.crt` are ever served or used. */
export interface CertPaths {
  dir: string;
  /** Root CA certificate (PEM) and its DER copy (`.crt`): what a phone installs. Public. */
  caCert: string;
  caCertDer: string;
  /** Root CA PRIVATE key. It never leaves this folder and is never served. */
  caKey: string;
  serverCert: string;
  serverKey: string;
  info: string;
}

export function certPaths(dir: string): CertPaths {
  return {
    dir,
    caCert: join(dir, 'rootCA.pem'),
    caCertDer: join(dir, 'rootCA.crt'),
    caKey: join(dir, 'rootCA-key.pem'),
    serverCert: join(dir, 'server.pem'),
    serverKey: join(dir, 'server-key.pem'),
    info: join(dir, 'info.json'),
  };
}

export interface CertInfo {
  issuedAt: string;
  ips: string[];
  dnsNames: string[];
  serverNotAfter: string;
  caNotAfter: string;
  caSha256: string;
}

export interface EnsureCertificatesOptions {
  certsDir: string;
  /** LAN addresses of this PC (the loopback addresses are always added). */
  ips: string[];
  /** Extra host names (this PC's name, `<name>.local` and `localhost` are always added). */
  dnsNames?: string[];
  now?: Date;
  /** Create a NEW root CA even though one exists (phones must install it again). */
  forceNewCa?: boolean;
}

export interface EnsureCertificatesResult {
  paths: CertPaths;
  caCreated: boolean;
  /** Set when an existing CA had to be replaced because it expired. */
  caReplacedExpired: boolean;
  info: CertInfo;
}

export function defaultDnsNames(): string[] {
  const host = hostname().toLowerCase();
  // `extramarket.local`: the fixed phone name (the server adds the configured one when the owner picks another).
  return [host, `${host}.local`, mdnsHostname(defaultSettings()['network.name']), 'localhost'];
}

/** Write through a temp file + rename, so a server restarting at the same moment never reads half a PEM. */
function writeFileAtomic(file: string, data: string | Buffer): void {
  const temp = `${file}.tmp`;
  writeFileSync(temp, data);
  renameSync(temp, file);
}

export function readCertInfo(certsDir: string): CertInfo | null {
  try {
    return JSON.parse(readFileSync(certPaths(certsDir).info, 'utf8')) as CertInfo;
  } catch {
    return null;
  }
}

/**
 * Create the local root CA once and (re-)issue the server certificate signed by it.
 * - The CA is kept between runs (phones keep trusting it); `forceNewCa` replaces it.
 * - The server certificate is ALWAYS re-issued, so a changed Wi-Fi address is covered by simply running it again.
 */
export function ensureCertificates(options: EnsureCertificatesOptions): EnsureCertificatesResult {
  const now = options.now ?? new Date();
  const paths = certPaths(options.certsDir);
  mkdirSync(paths.dir, { recursive: true });

  const haveCert = existsSync(paths.caCert);
  const haveKey = existsSync(paths.caKey);
  if (haveCert !== haveKey && !options.forceNewCa) {
    throw new Error(
      `The root CA in ${paths.dir} is incomplete (${haveCert ? 'rootCA-key.pem' : 'rootCA.pem'} is missing). ` +
        'Restore the missing file, or run with --force-new-ca (phones will have to install the new certificate).',
    );
  }

  let caReplacedExpired = false;
  let ca: { certPem: string; keyPem: string } | null = null;
  if (haveCert && haveKey && !options.forceNewCa) {
    const certPem = readFileSync(paths.caCert, 'utf8');
    if (new Date(new X509Certificate(certPem).validTo).getTime() > now.getTime()) {
      ca = { certPem, keyPem: readFileSync(paths.caKey, 'utf8') };
    } else {
      caReplacedExpired = true;
    }
  }
  const caCreated = ca === null;
  if (ca === null) {
    const stamp = now.toISOString().slice(0, 10);
    ca = createRootCa({ commonName: `StockCounter Local CA ${stamp}`, now });
    writeFileAtomic(paths.caKey, ca.keyPem);
    writeFileAtomic(paths.caCert, ca.certPem);
    writeFileAtomic(paths.caCertDer, pemToDer(ca.certPem));
  } else if (!existsSync(paths.caCertDer)) {
    writeFileAtomic(paths.caCertDer, pemToDer(ca.certPem));
  }

  const ips = [...new Set(['127.0.0.1', '::1', ...options.ips])];
  const dnsNames = [...new Set([...defaultDnsNames(), ...(options.dnsNames ?? [])].map((n) => n.toLowerCase()))];
  const server = issueServerCertificate({ ca, ips, dnsNames, now });
  writeFileAtomic(paths.serverKey, server.keyPem);
  writeFileAtomic(paths.serverCert, server.certPem);

  const info: CertInfo = {
    issuedAt: now.toISOString(),
    ips,
    dnsNames,
    serverNotAfter: new Date(new X509Certificate(server.certPem).validTo).toISOString(),
    caNotAfter: new Date(new X509Certificate(ca.certPem).validTo).toISOString(),
    caSha256: fingerprintSha256(ca.certPem),
  };
  writeFileAtomic(paths.info, `${JSON.stringify(info, null, 2)}\n`);
  return { paths, caCreated, caReplacedExpired, info };
}
