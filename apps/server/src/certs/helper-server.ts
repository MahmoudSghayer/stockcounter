import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import express from 'express';
import type { Express, Request } from 'express';
import { fingerprintSha256, pemToDer } from './pki.js';
import { certPaths } from './store.js';

export interface CertHelperOptions {
  certsDir: string;
  httpsPort: number;
}

/** Only plain host names and IP addresses may end up in a redirect or in the page. */
function safeHostname(req: Request): string {
  const raw = (req.headers.host ?? '').trim().toLowerCase();
  const host = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0];
  return host && /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)$/.test(host) ? host : 'localhost';
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

function page(appUrl: string, fingerprint: string | null): string {
  const url = escapeHtml(appUrl);
  const fp = fingerprint ? escapeHtml(fingerprint) : null;
  const fpBlock = (label: string): string =>
    fp
      ? `<p class="fp"><strong>${label}</strong><br><code dir="ltr">${fp}</code></p>`
      : '<p class="warn">The certificate files were not found. Run <code dir="ltr">npm run certs</code> on the PC. / הקבצים לא נמצאו. הריצו <code dir="ltr">npm run certs</code> במחשב.</p>';
  return `<!doctype html>
<html lang="he">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>StockCounter - התקנת תעודה / Install certificate</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 17px/1.55 system-ui, 'Segoe UI', Roboto, 'Noto Sans Hebrew', Arial, sans-serif; margin: 0; padding: 20px 16px 40px; background: #f8fafc; color: #0f172a; }
  @media (prefers-color-scheme: dark) { body { background: #020617; color: #f1f5f9; } a.btn.alt { background: #1e293b; color: #f1f5f9; } .card { background: #0f172a; border-color: #334155; } code { background: #1e293b; } }
  main { max-width: 640px; margin: 0 auto; }
  h1 { font-size: 1.5rem; margin: 0 0 4px; }
  h2 { font-size: 1.15rem; margin: 22px 0 6px; }
  .card { background: #fff; border: 1px solid #cbd5e1; border-radius: 16px; padding: 14px 18px; margin: 14px 0; }
  a.btn { display: flex; align-items: center; justify-content: center; min-height: 56px; border-radius: 14px; background: #4f46e5; color: #fff; font-weight: 700; text-decoration: none; margin: 10px 0; padding: 0 16px; text-align: center; }
  a.btn.alt { background: #e2e8f0; color: #0f172a; }
  ol { padding-inline-start: 1.3em; margin: 6px 0; }
  li { margin: 5px 0; }
  code { background: #e2e8f0; padding: 1px 6px; border-radius: 6px; font-size: .95em; word-break: break-all; }
  .fp code { display: inline-block; margin-top: 4px; }
  .warn { color: #b91c1c; font-weight: 600; }
  .lang { margin-top: 28px; }
  small { color: #64748b; }
</style>
</head>
<body>
<main>
<section dir="rtl" lang="he" class="lang">
  <h1>התקנת תעודת האבטחה בטלפון</h1>
  <p>כדי שהמצלמה תעבוד, הטלפון צריך לסמוך על התעודה של המחשב הזה. עושים את זה פעם אחת בכל טלפון.</p>
  <a class="btn" href="/rootCA.crt">הורדת התעודה (rootCA.crt)</a>
  <div class="card">
    <h2>אנדרואיד</h2>
    <ol>
      <li>לחצו על "הורדת התעודה" ושמרו את הקובץ.</li>
      <li>הגדרות ← אבטחה (ופרטיות) ← אבטחה נוספת ← הצפנה ופרטי כניסה.</li>
      <li>התקנת אישור ← <strong>אישור CA</strong> ← "התקן בכל זאת" ← בחרו את הקובץ שהורד.</li>
      <li>פתחו מחדש את הדפדפן והיכנסו לכתובת האפליקציה.</li>
    </ol>
    <small>בכמה דגמים (סמסונג וכו') הנתיב מעט שונה: חפשו "התקנת אישור" בהגדרות.</small>
  </div>
  <div class="card">
    <h2>אייפון</h2>
    <ol>
      <li>פתחו את הדף הזה ב-<strong>Safari</strong> ולחצו על "הורדת התעודה" ← "אפשר".</li>
      <li>הגדרות ← <strong>פרופיל הורד</strong> (בראש ההגדרות) ← התקנה ← הזינו קוד ← התקנה.</li>
      <li>הגדרות ← כללי ← מידע ← <strong>הגדרות אמון בתעודה</strong> (Certificate Trust Settings).</li>
      <li>הפעילו את המתג של "StockCounter Local CA" (אמון מלא) ← המשך.</li>
    </ol>
  </div>
  ${fpBlock('טביעת אצבע SHA-256 של התעודה (השוו למה שמוצג בחלון הפקודה):')}
  <a class="btn alt" href="${url}">פתיחת האפליקציה</a>
  <small>הקובץ rootCA.pem זמין גם הוא: <a href="/rootCA.pem">rootCA.pem</a></small>
</section>
<section dir="ltr" lang="en" class="lang">
  <h1>Install the security certificate on your phone</h1>
  <p>The camera only works on a secure page, so the phone must trust this PC's certificate. Do this once per phone.</p>
  <a class="btn" href="/rootCA.crt">Download certificate (rootCA.crt)</a>
  <div class="card">
    <h2>Android</h2>
    <ol>
      <li>Tap "Download certificate" and save the file.</li>
      <li>Settings → Security (and privacy) → More security settings → Encryption &amp; credentials.</li>
      <li>Install a certificate → <strong>CA certificate</strong> → "Install anyway" → pick the downloaded file.</li>
      <li>Restart the browser and open the app address.</li>
    </ol>
    <small>The menu names differ a little between phone brands: search Settings for "install certificate".</small>
  </div>
  <div class="card">
    <h2>iPhone</h2>
    <ol>
      <li>Open this page in <strong>Safari</strong>, tap "Download certificate" → Allow.</li>
      <li>Settings → <strong>Profile Downloaded</strong> (top of Settings) → Install → enter your passcode → Install.</li>
      <li>Settings → General → About → <strong>Certificate Trust Settings</strong>.</li>
      <li>Turn ON full trust for "StockCounter Local CA" → Continue.</li>
    </ol>
  </div>
  ${fpBlock('Certificate SHA-256 fingerprint (compare with the PC console):')}
  <a class="btn alt" href="${url}">Open the app</a>
  <small>The PEM version is also available: <a href="/rootCA.pem">rootCA.pem</a></small>
</section>
</main>
</body>
</html>`;
}

/**
 * The plain-HTTP helper (default port 8080). It serves ONLY:
 *   `/`            a small bilingual page with the phone install steps,
 *   `/rootCA.crt`  the root CA certificate (DER), `/rootCA.pem` (PEM): both PUBLIC, the private key is never touched,
 * and redirects every other path to the HTTPS app. A phone cannot open the HTTPS app until it trusts the CA, which is
 * why this one page has to be reachable over plain HTTP.
 */
export function createCertHelperApp(options: CertHelperOptions): Express {
  const paths = certPaths(options.certsDir);
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    next();
  });

  app.get('/', (req, res) => {
    const caPem = existsSync(paths.caCert) ? readFileSync(paths.caCert, 'utf8') : null;
    const appUrl = `https://${safeHostname(req)}:${options.httpsPort}/`;
    res.type('html').send(page(appUrl, caPem ? fingerprintSha256(caPem) : null));
  });

  app.get('/rootCA.crt', (_req, res) => {
    if (!existsSync(paths.caCert)) {
      res.status(404).type('text/plain').send('Run "npm run certs" on the PC first.');
      return;
    }
    res
      .status(200)
      .set({ 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'inline; filename="StockCounter-rootCA.crt"' })
      .send(pemToDer(readFileSync(paths.caCert, 'utf8')));
  });

  app.get('/rootCA.pem', (_req, res) => {
    if (!existsSync(paths.caCert)) {
      res.status(404).type('text/plain').send('Run "npm run certs" on the PC first.');
      return;
    }
    res
      .status(200)
      .set({ 'Content-Type': 'application/x-pem-file', 'Content-Disposition': 'inline; filename="StockCounter-rootCA.pem"' })
      .send(readFileSync(paths.caCert, 'utf8'));
  });

  // Everything else goes to the HTTPS app (307 keeps the method; the path and query are kept as they were).
  app.use((req, res) => {
    const target = req.originalUrl.startsWith('/') ? req.originalUrl : '/';
    res.redirect(307, `https://${safeHostname(req)}:${options.httpsPort}${target}`);
  });
  return app;
}

/** Start the helper on `port`. Rejects when the port is taken (the caller decides whether that is fatal). */
export function startCertHelper(options: CertHelperOptions & { port: number; host: string }): Promise<http.Server> {
  const server = http.createServer(createCertHelperApp(options));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}
