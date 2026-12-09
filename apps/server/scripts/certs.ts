import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, loadConfig, loadDotEnv } from '../src/config/env.js';
import { listLanIPv4 } from '../src/certs/lan.js';
import { ensureCertificates } from '../src/certs/store.js';

/**
 * `npm run certs` - create the local root CA once and (re)issue the server certificate for this PC.
 *   --ip <address>    add an address (repeatable), e.g. a router-reserved one
 *   --host <name>     add a host name (repeatable)
 *   --force-new-ca    replace the root CA (every phone has to install the new one)
 *   --no-env          do not touch .env
 * Run it again whenever the PC's Wi-Fi address changes, then restart the server.
 */
function parseArgs(argv: string[]): { ips: string[]; hosts: string[]; forceNewCa: boolean; writeEnv: boolean } {
  const out = { ips: [] as string[], hosts: [] as string[], forceNewCa: false, writeEnv: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ip' && argv[i + 1]) out.ips.push(argv[(i += 1)] as string);
    else if (arg === '--host' && argv[i + 1]) out.hosts.push(argv[(i += 1)] as string);
    else if (arg === '--force-new-ca') out.forceNewCa = true;
    else if (arg === '--no-env') out.writeEnv = false;
    else throw new Error(`Unknown argument: ${String(arg)}`);
  }
  return out;
}

/** Fill TLS_CERT_FILE / TLS_KEY_FILE in `.env` when they are empty or missing. Never overwrites a value the owner set. */
function updateEnvFile(envFile: string, entries: Record<string, string>): string[] {
  if (!existsSync(envFile)) return [];
  let text = readFileSync(envFile, 'utf8');
  const changed: string[] = [];
  for (const [key, value] of Object.entries(entries)) {
    const line = new RegExp(`^${key}=(.*)$`, 'm');
    const found = line.exec(text);
    if (found === null) {
      text = `${text.replace(/\s*$/, '')}\n${key}=${value}\n`;
      changed.push(key);
    } else if ((found[1] ?? '').trim() === '') {
      text = text.replace(line, `${key}=${value}`);
      changed.push(key);
    }
  }
  if (changed.length > 0) writeFileSync(envFile, text);
  return changed;
}

function main(): void {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const lan = listLanIPv4();
  if (lan.length === 0 && args.ips.length === 0) {
    console.warn('[certs] No Wi-Fi/Ethernet address found: the certificate will only cover this PC. Use --ip <address> to add one.');
  }

  const result = ensureCertificates({
    certsDir: config.certsDir,
    ips: [...lan.map((a) => a.address), ...args.ips],
    dnsNames: args.hosts,
    forceNewCa: args.forceNewCa,
  });

  console.log(`\n[certs] folder: ${result.paths.dir}`);
  console.log(
    result.caCreated
      ? result.caReplacedExpired
        ? '[certs] The old root CA had expired: a NEW root CA was created. Every phone must install it again.'
        : '[certs] Created the local root CA. Every phone installs it once (see docs/PHONE-SETUP.md).'
      : '[certs] Kept the existing root CA (phones that already installed it keep working).',
  );
  console.log(`[certs] Issued a server certificate valid until ${result.info.serverNotAfter.slice(0, 10)} for:`);
  for (const ip of result.info.ips) {
    const adapter = lan.find((a) => a.address === ip);
    console.log(`          IP    ${ip}${adapter ? `   (${adapter.name})` : ''}`);
  }
  for (const name of result.info.dnsNames) console.log(`          name  ${name}`);
  console.log(`[certs] Root CA SHA-256 fingerprint:\n          ${result.info.caSha256}`);

  if (args.writeEnv) {
    const changed = updateEnvFile(join(REPO_ROOT, '.env'), {
      TLS_CERT_FILE: result.paths.serverCert.replaceAll('\\', '/'),
      TLS_KEY_FILE: result.paths.serverKey.replaceAll('\\', '/'),
    });
    console.log(
      changed.length > 0
        ? `[certs] Updated .env: ${changed.join(', ')}.`
        : '[certs] .env already has TLS_CERT_FILE / TLS_KEY_FILE (or does not exist): not changed.',
    );
  }

  const primary = lan[0]?.address ?? args.ips[0] ?? 'localhost';
  console.log('\nNext steps (certificates are OPTIONAL: phones already work on plain http, see docs/PHONE-SETUP.md):');
  console.log('  1. Restart the server (npm run dev:https, or npm start) so it picks up the new certificate.');
  console.log(`  2. To let phones trust it, start the install page (off by default): set HTTP_HELPER_PORT=8080 in .env, restart,`);
  console.log(`     then on each phone (once) open  http://${primary}:${config.certHelperPort || 8080}  and follow the steps.`);
  console.log(`  3. Then open the app:           https://${primary}:${config.httpsPort}  (dev server: https://${primary}:5173)\n`);
}

try {
  main();
} catch (error) {
  console.error('[certs] failed:', error instanceof Error ? error.message : error);
  process.exit(1);
}
