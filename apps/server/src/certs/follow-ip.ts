import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config/env.js';
import { listLanIPv4 } from './lan.js';
import { certPaths, ensureCertificates } from './store.js';

/** How often the certificate is compared with the PC's current addresses (a hotspot or a router can hand out a new one any time). */
export const CERT_CHECK_INTERVAL_MS = 5 * 60_000;

/** The IP addresses a certificate names (its subject alternative names), in the form `os.networkInterfaces()` reports them. */
export function certificateIps(certPem: string): string[] {
  const san = new X509Certificate(certPem).subjectAltName ?? '';
  return san
    .split(/,\s*/)
    .filter((entry) => entry.startsWith('IP Address:'))
    .map((entry) => entry.slice('IP Address:'.length).trim());
}

/** The current addresses the certificate does not name yet. */
export function missingIps(certPem: string, current: readonly string[]): string[] {
  const named = new Set(certificateIps(certPem));
  return current.filter((ip) => !named.has(ip));
}

export interface CertificateFollowOptions {
  config: Pick<AppConfig, 'tls' | 'certsDir'>;
  /** The addresses phones can reach this PC on. Default: the real adapters. */
  listIps?: () => string[];
  now?: () => Date;
  log: (message: string) => void;
  /** Called with the NEW certificate and key (PEM) after a re-issue: `server.setSecureContext({ cert, key })`. */
  reload: (cert: string, key: string) => void;
}

export interface CertificateCheck {
  /** The leaf was re-issued (and `reload` called). */
  reissued: boolean;
  /** The addresses that were missing from the old certificate. */
  added: string[];
}

/**
 * The certificate follows the IP. When the PC has an address the server certificate does not name (a new Wi-Fi, an iPhone hotspot,
 * a router that handed out another address), a phone would see a SECOND, different warning. So the leaf is re-issued from the
 * EXISTING local CA (the CA is never touched: phones that trust it keep trusting it) with the current addresses, and handed to the
 * running HTTPS server to use from the next connection on: no restart.
 */
export function checkCertificate(options: CertificateFollowOptions): CertificateCheck {
  const { config, log } = options;
  const none: CertificateCheck = { reissued: false, added: [] };
  if (!config.tls) return none;
  const current = (options.listIps ?? (() => listLanIPv4().map((a) => a.address)))();
  if (current.length === 0) return none; // no network at the moment: nothing to name

  let added: string[];
  try {
    added = missingIps(readFileSync(config.tls.certFile, 'utf8'), current);
  } catch (error) {
    log(`[certs] cannot read the server certificate ${config.tls.certFile}: ${error instanceof Error ? error.message : String(error)}`);
    return none;
  }
  if (added.length === 0) return none;

  // Only the pair `npm run certs` keeps in <DATA_DIR>/certs is re-issued: a certificate somewhere else is the owner's own.
  const paths = certPaths(config.certsDir);
  if (resolve(config.tls.certFile).toLowerCase() !== resolve(paths.serverCert).toLowerCase() || resolve(config.tls.keyFile).toLowerCase() !== resolve(paths.serverKey).toLowerCase()) {
    log(`[certs] the certificate does not name ${added.join(', ')}, but it is not the one in ${paths.dir}: not touched (run npm run certs, or point TLS_CERT_FILE there)`);
    return none;
  }

  try {
    const result = ensureCertificates({ certsDir: config.certsDir, ips: current, ...(options.now ? { now: options.now() } : {}) });
    options.reload(readFileSync(paths.serverCert, 'utf8'), readFileSync(paths.serverKey, 'utf8'));
    log(`[certs] the certificate did not name ${added.join(', ')}: re-issued from the existing local CA and loaded without a restart`);
    if (result.caCreated) log('[certs] WARNING: the local CA was missing or expired and was replaced: phones must trust the new one');
    return { reissued: true, added };
  } catch (error) {
    log(`[certs] could not re-issue the certificate for ${added.join(', ')}: ${error instanceof Error ? error.message : String(error)}`);
    return none;
  }
}

/** Check now and then every `CERT_CHECK_INTERVAL_MS`. The timer never keeps the process alive. */
export function startCertificateWatcher(options: CertificateFollowOptions & { intervalMs?: number }): { stop: () => void; checkNow: () => CertificateCheck } {
  const checkNow = (): CertificateCheck => checkCertificate(options);
  const timer = setInterval(checkNow, options.intervalMs ?? CERT_CHECK_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer), checkNow };
}
