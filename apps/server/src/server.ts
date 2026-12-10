import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createApp } from './app.js';
import { startCertHelper } from './certs/helper-server.js';
import { checkCertificate, startCertificateWatcher } from './certs/follow-ip.js';
import { loadConfig, loadDotEnv } from './config/env.js';
import type { AppContext } from './context.js';
import { createPrismaClient } from './db/client.js';
import { ensureDatabaseMigrated } from './db/migrate.js';
import { listenOn, listenOnFirstFree } from './http/listen.js';
import { NetworkNameService } from './network/name-service.js';
import { createGracefulShutdown } from './http/shutdown.js';
import { aiService } from './modules/ai/service.js';
import { openReferenceDatabase } from './modules/reference/data-db.js';
import { createReferenceModule } from './modules/reference/module.js';
import { getWizstoreApiKey } from './modules/settings/service.js';
import { createSocketRealtime } from './realtime/socket.js';

/**
 * Server bootstrap: load config, migrate the database if needed, then listen on:
 *  - PORT (default 3030): plain HTTP, the API port the Vite dev proxy and local tools use;
 *  - the PHONE port: plain HTTP on the first free of HTTP_PORT (default 80, then 8000): `http://<ip>` is the address phones
 *    open. The camera then works through the phone's native camera app (photo scan); live scanning needs a secure context;
 *  - HTTPS_PORT (default 8443) when `TLS_CERT_FILE` + `TLS_KEY_FILE` exist: OPTIONAL, for live camera scanning.
 *    `npm run certs` creates the certificate; HTTP_HELPER_PORT=8080 (opt-in) serves the CA install page.
 * One app and one Socket.IO server behind all of them. See docs/PHONE-SETUP.md.
 */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  ensureDatabaseMigrated(config.databaseUrl);

  const prisma = createPrismaClient(config.databaseUrl);
  const now = (): Date => new Date();
  // The fixed phone name (extramarket.local): its settings are read first, so the certificate and the origin check know it.
  let certWatcher: { stop: () => void; checkNow: () => unknown } | null = null;
  const network = new NetworkNameService({
    db: prisma,
    httpsPort: config.httpsPort,
    log: (message) => console.log(message),
    // A new name must be in the certificate before a phone opens it: re-issue now, not at the next 5-minute check.
    onNameChanged: () => certWatcher?.checkNow(),
  });
  await network.load();
  const realtime = createSocketRealtime({ config, prisma, now, extraOrigins: () => network.origins() });
  // Barcode reference data (session E): the real lookup (local tables + live sources), the sync manager and the scheduled job.
  // Its rows live in a database file of their own. The WizStore key comes from the Settings page's secret storage
  // (session D) first, else WIZSTORE_API_KEY; it is read on every call and never stored by the reference module.
  const referenceData = openReferenceDatabase(config);
  const reference = createReferenceModule({
    prisma,
    data: referenceData,
    config,
    now,
    getWizstoreKey: () => getWizstoreApiKey(prisma, config),
    log: (message) => console.log(`[reference] ${message}`),
  });
  const ctx: AppContext = { config, prisma, realtime, reference, now, state: { maintenance: false }, network };
  const app = createApp(ctx);

  const servers: Array<http.Server | https.Server> = [];
  const data = `data: ${config.dataDir}`;

  if (config.tls) {
    // The certificate follows the IP: before the first connection (a new Wi-Fi, a hotspot) and every 5 minutes after it.
    const log = (message: string): void => console.log(message);
    const dnsNames = (): string[] => [network.hostname()];
    checkCertificate({ config, log, dnsNames, reload: () => undefined });
    const secure = https.createServer({ cert: readFileSync(config.tls.certFile), key: readFileSync(config.tls.keyFile) }, app);
    realtime.attach(secure);
    await listenOn(secure, config.host, config.httpsPort);
    servers.push(secure);
    certWatcher = startCertificateWatcher({ config, log, dnsNames, reload: (cert, key) => secure.setSecureContext({ cert, key }) });
    console.log(`[server] https://${config.host}:${config.httpsPort} (live camera scanning; phones are sent here from the HTTP address) (${config.nodeEnv}); ${data}`);
  }

  const api = http.createServer(app);
  realtime.attach(api);
  await listenOn(api, config.host, config.port);
  servers.push(api);
  console.log(`[server] http://${config.host}:${config.port} (API port) (${config.nodeEnv}); ${data}`);

  // The address phones use. Not fatal when no candidate port can be bound: the other listeners still work.
  let phonePort: number | null = null;
  if (config.httpPorts.length > 0) {
    if (config.httpPorts.includes(config.port)) {
      phonePort = config.port;
    } else {
      const phone = http.createServer(app);
      phonePort = await listenOnFirstFree(phone, config.host, config.httpPorts, (port, error) =>
        console.warn(`[server] phone port ${port} is not available (${(error as NodeJS.ErrnoException).code ?? error.message})`),
      );
      if (phonePort === null) {
        console.warn('[server] no plain-HTTP phone port could be bound: set HTTP_PORT to a free port');
      } else {
        realtime.attach(phone);
        servers.push(phone);
      }
    }
  }
  network.setPhonePort(phonePort);
  // Start answering `<name>.local` now that the ports are listening (the first answer can bring a phone straight in).
  await network.start();
  if (phonePort !== null) {
    const urls = network.phoneUrls();
    const ips = urls.ips.length > 0 ? urls.ips : [`http://localhost${phonePort === 80 ? '' : `:${phonePort}`}`];
    console.log(
      urls.name
        ? `[server] PHONES open: ${urls.name}  (if the name does not open on a phone, use ${ips.join('  or  ')})`
        : `[server] PHONES open: ${ips.join('  or  ')}`,
    );
  }

  // OPT-IN helper (HTTP_HELPER_PORT, off by default): the CA install page for phones that want no certificate warning.
  let certHelper: http.Server | null = null;
  if (config.tls && config.certHelperPort > 0) {
    try {
      certHelper = await startCertHelper({
        certsDir: config.certsDir,
        httpsPort: config.httpsPort,
        port: config.certHelperPort,
        host: config.host,
      });
      console.log(`[server] certificate helper on http://${config.host}:${config.certHelperPort} (CA install page, redirect to https)`);
    } catch (error) {
      console.warn(`[server] certificate helper could not start on port ${config.certHelperPort}:`, error instanceof Error ? error.message : error);
    }
  }

  // The first photo recognition would otherwise wait for the model to load into the GPU (minutes the first time).
  void aiService
    .warmUp(ctx)
    .then((state) => console.log(`[ai] warm-up: ${state}`))
    .catch((error: unknown) => console.warn('[ai] warm-up failed:', error instanceof Error ? error.message : error));

  // Reference data: recover an interrupted sync, check the search index, start the nightly job (after the listeners are up).
  await reference.start();

  const shutdown = createGracefulShutdown({
    servers: () => (certHelper ? [...servers, certHelper] : servers),
    stopReference: () => {
      certWatcher?.stop();
      return Promise.all([network.stop(), reference.stop()]).then(() => undefined);
    },
    closeRealtime: () => realtime.close(),
    disconnectDb: () => Promise.all([referenceData.$disconnect(), prisma.$disconnect()]),
    exit: (code) => process.exit(code),
  });
  process.on('SIGINT', () => shutdown('SIGINT received'));
  process.on('SIGTERM', () => shutdown('SIGTERM received'));
  // "Restart server" on the Settings page. Only offered when a supervisor starts us again (STOCKCOUNTER_SUPERVISED=1).
  ctx.requestRestart = () => shutdown('restart requested from the app');
}

main().catch((error: unknown) => {
  console.error('[server] failed to start', error);
  process.exit(1);
});
