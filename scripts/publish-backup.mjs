#!/usr/bin/env node
// `npm run backup:github`: publish a CLEAN, scrubbed snapshot of the committed `main` branch to the PUBLIC GitHub
// backup repo. Local `main` is never pushed and never modified.
//
//   1. Export `main`'s committed tree (git objects only; no working-tree files) into a scratch dir outside the repo,
//      leaving out .env*, data/, node_modules, dist, certs, keys, DBs, backups and logs.
//   2. Scrub the copy: the dev admin password, the owner's business number and the four counters' names are replaced
//      with placeholders (the real values are read from the committed files at run time, so they are never written
//      in this script). Add README-BACKUP.md.
//   3. Safety scan of the scrubbed copy (including inside .xlsx / .zip contents). Any hit aborts BEFORE anything is
//      committed or pushed. Only the rule and the file path are printed, never the matched value.
//   4. Commit the scrubbed tree onto the local `public-backup` branch (root commit on the first run, one more commit
//      per run after that, using plumbing only, so your checkout, index and branches are untouched) and push it as
//      branch `main` of remote `github`. Plain push: never forced, never tags, never any other branch.
//
// Usage: npm run backup:github [-- --dry-run] [-- --keep]
//   --dry-run  export, scrub and scan only; commit and push nothing
//   --keep     keep the scratch dir (printed at the end) for inspection
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_REF = 'main';
const LOCAL_BRANCH = 'public-backup';
const REMOTE_NAME = 'github';
const REMOTE_URL = 'https://github.com/MahmoudSghayer/stockcounter.git';
const REMOTE_BRANCH = 'main';

const TEMPLATE_PATH = 'apps/server/templates/stock-count-template.xlsx';
const SEED_PATH = 'apps/server/scripts/seed-dev.ts';
const TEMPLATE_TEST_PATH = 'apps/server/test/template-export.test.ts';
const HARDENING_TEST_PATH = 'apps/server/test/hardening.test.ts';
const NAMES_LABEL = 'שמות הסופרים';
const NUMBER_PLACEHOLDER = 'XXXXXXXXX';
const namePlaceholder = (i) => `סופר ${i + 1}`;
const PASSWORD_ENV = 'DEV_ADMIN_PASSWORD';

// ---------------------------------------------------------------------------------------------- git helpers

function git(args, { input, env, cwd, inherit } = {}) {
  const result = spawnSync('git', args, {
    cwd: cwd ?? REPO_ROOT,
    input,
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: 1 << 30,
    stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['pipe', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error(`git ${args[0]} could not run: ${result.error.message}`);
  return { status: result.status, stdout: result.stdout ?? Buffer.alloc(0), stderr: result.stderr ?? Buffer.alloc(0) };
}

function gitOk(args, opts) {
  const r = git(args, opts);
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString('utf8').trim()}`);
  return r.stdout;
}

const gitText = (args, opts) => gitOk(args, opts).toString('utf8').trim();

// ------------------------------------------------------------------------------------------ minimal zip I/O
// (so the script needs no npm dependency: it runs from a bare checkout with just Node)

const isZip = (buf) => buf.length > 30 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

/** Parse a zip into entries ({ nameBuf, name, flags, method, time, date, crc, usize, madeBy, extAttr, raw }). Throws if unsupported. */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central directory');
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const local = buf.readUInt32LE(p + 42);
    if (csize === 0xffffffff || usize === 0xffffffff || local === 0xffffffff) throw new Error('zip64 is not supported');
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const nameBuf = Buffer.from(buf.subarray(p + 46, p + 46 + nameLen));
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('zip: bad local header');
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    entries.push({
      nameBuf,
      name: nameBuf.toString('utf8'),
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      time: buf.readUInt16LE(p + 12),
      date: buf.readUInt16LE(p + 14),
      crc: buf.readUInt32LE(p + 16),
      usize,
      madeBy: buf.readUInt16LE(p + 4),
      extAttr: buf.readUInt32LE(p + 38),
      raw: Buffer.from(buf.subarray(dataStart, dataStart + csize)),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function zipEntryData(entry) {
  if (entry.method === 0) return entry.raw;
  if (entry.method === 8) return zlib.inflateRawSync(entry.raw, { maxOutputLength: 512 * 1024 * 1024 });
  throw new Error(`zip: unsupported compression method ${entry.method}`);
}

function writeZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const flags = e.flags & 0x0800; // keep only the UTF-8 name flag; sizes are written in the header (no data descriptor)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt16LE(e.time, 10);
    local.writeUInt16LE(e.date, 12);
    local.writeUInt32LE(e.crc, 14);
    local.writeUInt32LE(e.raw.length, 18);
    local.writeUInt32LE(e.usize, 22);
    local.writeUInt16LE(e.nameBuf.length, 26);
    parts.push(local, e.nameBuf, e.raw);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(e.madeBy, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(e.method, 10);
    cd.writeUInt16LE(e.time, 12);
    cd.writeUInt16LE(e.date, 14);
    cd.writeUInt32LE(e.crc, 16);
    cd.writeUInt32LE(e.raw.length, 20);
    cd.writeUInt32LE(e.usize, 24);
    cd.writeUInt16LE(e.nameBuf.length, 28);
    cd.writeUInt32LE(e.extAttr, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, e.nameBuf);
    offset += 30 + e.nameBuf.length + e.raw.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, eocd]);
}

/** Apply `transform(name, data) -> Buffer | null` to every entry. Returns the original buffer untouched if nothing changed. */
export function transformZip(buf, transform) {
  const entries = readZip(buf);
  let changed = false;
  for (const e of entries) {
    if (e.nameBuf[e.nameBuf.length - 1] === 0x2f) continue; // directory entry
    const next = transform(e.name, zipEntryData(e));
    if (next === null) continue;
    changed = true;
    e.raw = zlib.deflateRawSync(next, { level: 9 });
    e.method = 8;
    e.crc = zlib.crc32(next);
    e.usize = next.length;
  }
  return changed ? writeZip(entries) : buf;
}

// ------------------------------------------------------------------------------------- secrets (read at run time)

const xmlUnescape = (s) =>
  s.replace(/&(lt|gt|quot|apos|amp);/g, (_, k) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[k]);
const xmlEscape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function sharedStringsOf(templateBuf) {
  const entry = readZip(templateBuf).find((e) => e.name === 'xl/sharedStrings.xml');
  if (!entry) throw new Error(`${TEMPLATE_PATH}: xl/sharedStrings.xml not found`);
  const xml = zipEntryData(entry).toString('utf8');
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    xmlUnescape([...m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')),
  );
}

/** The values to scrub, read from the committed real files. Never printed. */
export function readRealSecrets(readCommitted) {
  const strings = sharedStringsOf(readCommitted(TEMPLATE_PATH));

  const namesRow = strings.filter((s) => s.includes(NAMES_LABEL));
  if (namesRow.length !== 1) throw new Error(`template: expected exactly one "${NAMES_LABEL}" row, found ${namesRow.length}`);
  const afterLabel = namesRow[0].slice(namesRow[0].indexOf(NAMES_LABEL) + NAMES_LABEL.length);
  const names = [...afterLabel.matchAll(/(\d+)\.\s*(.+?)(?=\s{2,}\d+\.|\s*$)/g)].map((m) => m[2].trim()).filter(Boolean);
  if (names.length !== 4) throw new Error(`template: expected 4 names in the "${NAMES_LABEL}" row, found ${names.length}; update scripts/publish-backup.mjs`);

  const numbers = new Set();
  for (const s of strings) for (const m of s.matchAll(/(?<!\d)\d{9}(?!\d)/g)) numbers.add(m[0]);
  if (numbers.size !== 1) throw new Error(`template: expected exactly one 9-digit business number, found ${numbers.size}; update scripts/publish-backup.mjs`);

  const seed = readCommitted(SEED_PATH).toString('utf8');
  const pwMatch = seed.match(/password:\s*'([^']+)'/);
  let password = null;
  if (pwMatch) password = pwMatch[1];
  else if (!seed.includes(PASSWORD_ENV)) throw new Error(`${SEED_PATH}: could not find the dev password literal; update scripts/publish-backup.mjs`);

  return { names, businessNumber: [...numbers][0], password };
}

// ----------------------------------------------------------------------------------------------------- export

const EXCLUDED_SEGMENTS = new Set(['node_modules', 'dist', 'backups', 'coverage', 'playwright-report', 'test-results', '.git', '.claude']);
const KEY_FILE_RE = /\.(pem|key|crt|cer|p12|pfx|jks|keystore)$/i;
const DB_FILE_RE = /\.(db|sqlite3?|db-journal|db-wal|db-shm)$/i;
const LOG_FILE_RE = /\.log$/i;
const ENV_ALLOWED = new Set(['.env.example']);

function exclusionReason(p) {
  const parts = p.split('/');
  const base = parts[parts.length - 1];
  if (parts[0] === 'data') return 'data/';
  if (parts[0] === 'certs') return 'certs/';
  for (const seg of parts.slice(0, -1)) if (EXCLUDED_SEGMENTS.has(seg)) return `${seg}/`;
  if (/^\.env(\.|$)/.test(base) && !ENV_ALLOWED.has(base)) return '.env file';
  if (KEY_FILE_RE.test(base)) return 'key/certificate file';
  if (DB_FILE_RE.test(base)) return 'database file';
  if (LOG_FILE_RE.test(base)) return 'log file';
  return null;
}

function exportCommittedTree(ref) {
  const listing = gitOk(['ls-tree', '-r', '-z', '--full-tree', ref]).toString('utf8').split('\0').filter(Boolean);
  const wanted = [];
  const skipped = [];
  for (const line of listing) {
    const tab = line.indexOf('\t');
    const [mode, type, sha] = line.slice(0, tab).split(' ');
    const p = line.slice(tab + 1);
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) { skipped.push([p, `${type} mode ${mode}`]); continue; }
    const reason = exclusionReason(p);
    if (reason) { skipped.push([p, reason]); continue; }
    wanted.push({ path: p, mode, sha });
  }
  // One `git cat-file --batch` process reads every blob.
  const out = gitOk(['cat-file', '--batch'], { input: wanted.map((w) => w.sha).join('\n') + '\n' });
  const files = new Map();
  let pos = 0;
  for (const w of wanted) {
    const nl = out.indexOf(0x0a, pos);
    const [sha, type, size] = out.subarray(pos, nl).toString('utf8').split(' ');
    if (sha !== w.sha || type !== 'blob') throw new Error(`cat-file returned unexpected object for ${w.path}`);
    const len = Number(size);
    files.set(w.path, { mode: w.mode, data: Buffer.from(out.subarray(nl + 1, nl + 1 + len)) });
    pos = nl + 1 + len + 1;
  }
  return { files, skipped };
}

// ------------------------------------------------------------------------------------------------------ scrub

const WZS_RE = () => new RegExp('wzs' + '_[A-Za-z0-9_-]{4,}', 'g'); // key-shaped strings (kept split so this file never matches itself)

function makeTextReplacer(secrets) {
  const pairs = [];
  secrets.names.forEach((n, i) => {
    pairs.push([n, namePlaceholder(i)]);
    if (xmlEscape(n) !== n) pairs.push([xmlEscape(n), namePlaceholder(i)]);
  });
  pairs.sort((a, b) => b[0].length - a[0].length);
  pairs.push([secrets.businessNumber, NUMBER_PLACEHOLDER]);
  return function replaceText(text) {
    let out = text;
    for (const [from, to] of pairs) out = out.split(from).join(to);
    out = out.replace(new RegExp('wzs' + '_(?=[A-Za-z0-9_-]{4,})', 'g'), 'fake_'); // opaque fake test keys stay usable, just not key-shaped
    return out;
  };
}

function replaceOnceRequired(text, from, to, what) {
  const first = text.indexOf(from);
  if (first < 0 || text.indexOf(from, first + 1) >= 0) throw new Error(`${SEED_PATH}: expected exactly one ${what}; update scripts/publish-backup.mjs`);
  return text.replace(from, () => to);
}

/** Deterministic text transform: the public copy reads the dev password from DEV_ADMIN_PASSWORD. */
function scrubSeedDev(text, password) {
  if (password === null) return text; // already env-based
  let out = text;
  out = replaceOnceRequired(out, `password: '${password}'`, `get password(): string { return process.env.${PASSWORD_ENV} ?? ''; }`, 'dev password literal');
  out = replaceOnceRequired(
    out,
    '  ensureDatabaseMigrated(config.databaseUrl);\n',
    `  if (!process.env.${PASSWORD_ENV}) {\n    console.error('Set ${PASSWORD_ENV} (environment variable or .env) to the dev admin password you want, then run this again.');\n    process.exit(1);\n  }\n  ensureDatabaseMigrated(config.databaseUrl);\n`,
    'ensureDatabaseMigrated() call',
  );
  const soft = [
    ['(password is in apps/server/scripts/seed-dev.ts)', `(password from ${PASSWORD_ENV})`],
    ['The dev credentials live here on purpose (not in docs or chat); never use them in production.', `The dev admin password comes from the ${PASSWORD_ENV} environment variable (public backup copy); never use dev credentials in production.`],
  ];
  for (const [from, to] of soft) if (out.includes(from)) out = out.replace(from, () => to);
  return out;
}

/** hardening.test.ts runs the real seed-dev script; the public copy needs the password env var in that child process. */
function scrubHardeningTest(text) {
  const from = 'env: { ...process.env, DATA_DIR: dataDir,';
  if (!text.includes(from)) return text;
  return text.replace(from, () => `env: { ...process.env, ${PASSWORD_ENV}: 'test-only-password-1', DATA_DIR: dataDir,`);
}

function scrubFile(relPath, entry, replaceText, secrets) {
  let data = entry.data;
  if (relPath === HARDENING_TEST_PATH) data = Buffer.from(scrubHardeningTest(data.toString('utf8')), 'utf8');
  if (relPath === SEED_PATH) data = Buffer.from(scrubSeedDev(data.toString('utf8'), secrets.password), 'utf8');
  if (isZip(data)) {
    try {
      return transformZip(data, (_name, bytes) => {
        if (bytes.includes(0)) return null;
        const before = bytes.toString('utf8');
        const after = replaceText(before);
        return after === before ? null : Buffer.from(after, 'utf8');
      });
    } catch {
      return data; // unreadable zip: left as is, the scan will decide
    }
  }
  if (data.includes(0)) return data; // binary
  const before = data.toString('utf8');
  const after = replaceText(before);
  return after === before ? data : Buffer.from(after, 'utf8');
}

/**
 * template-export.test.ts pins the real template's byte length and sha256. The placeholder template is a different
 * file, so the copy's test pins the placeholder file's values instead (the test then still checks "unchanged").
 * Returns null when the test no longer has the expected shape (the caller warns; the copy stays safe either way).
 */
function pinTemplateFingerprint(testText, templateBuf) {
  const lengthRe = /expect\(template\.length\)\.toBe\(([0-9_]+)\)/;
  const shaRe = /(const TEMPLATE_SHA256 = ')([0-9a-f]{64})(')/;
  if (!lengthRe.test(testText) || !shaRe.test(testText)) return null;
  const grouped = String(templateBuf.length).replace(/\B(?=(\d{3})+(?!\d))/g, '_');
  return testText
    .replace(lengthRe, () => `expect(template.length).toBe(${grouped})`)
    .replace(shaRe, (_m, a, _h, c) => `${a}${createHash('sha256').update(templateBuf).digest('hex')}${c}`);
}

const README_BACKUP = `# StockCounter: clean public backup

This is a clean public backup of StockCounter. Sensitive values were replaced with placeholders:

- the owner's business number is \`${NUMBER_PLACEHOLDER}\`
- the counters' names in the printable template are \`${namePlaceholder(0)}\` ... \`${namePlaceholder(3)}\`
- the dev admin password comes from the \`${PASSWORD_ENV}\` environment variable (\`apps/server/scripts/seed-dev.ts\`)

No database, backups, certificates, keys or \`.env\` files are included. See \`README.md\` for the project itself.
`;

// -------------------------------------------------------------------------------------------------------- scan

function* walk(dir, rel = '') {
  for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) yield* walk(dir, r);
    else yield r;
  }
}

/** Returns findings as [rule, location]; never the matched value. */
export function scanBuffer(buf, location, secrets, findings, depth = 0) {
  const asLatin = buf.toString('latin1');
  const asUtf16 = buf.length > 1 && buf.includes(0) ? buf.toString('utf16le') : '';
  const hit = (rule) => findings.push([rule, location]);

  if (buf.includes(secrets.businessNumber)) hit('business number');
  else if (asUtf16.includes(secrets.businessNumber)) hit('business number');
  const short = secrets.businessNumber.replace(/^0+/, '');
  if (short !== secrets.businessNumber && new RegExp(`(?<!\\d)${short}(?!\\d)`).test(asLatin)) hit('business number (without leading zero)');

  for (const name of secrets.names) {
    const variants = [name, xmlEscape(name), name.replace(/\s+/g, ' ')];
    if (variants.some((v) => buf.includes(v)) || (asUtf16 && variants.some((v) => asUtf16.includes(v)))) hit('counter name');
  }
  if (secrets.password !== null && (buf.includes(secrets.password) || (asUtf16 && asUtf16.includes(secrets.password)))) hit('dev admin password');

  if (WZS_RE().test(asLatin) || (asUtf16 && WZS_RE().test(asUtf16))) hit('WizStore-style API key');
  const beginMarker = '-----' + 'BEGIN';
  if (asLatin.includes(beginMarker) || (asUtf16 && asUtf16.includes(beginMarker))) hit('private key / PEM block');

  if (isZip(buf)) {
    if (depth >= 4) { hit('zip nested too deeply to scan'); return; }
    let entries;
    try { entries = readZip(buf); } catch { hit('zip could not be parsed for scanning'); return; }
    for (const e of entries) {
      const inner = `${location}!${e.name}`;
      scanPath(e.name, inner, secrets, findings);
      if (e.nameBuf[e.nameBuf.length - 1] === 0x2f) continue;
      try { scanBuffer(zipEntryData(e), inner, secrets, findings, depth + 1); } catch { hit('zip entry could not be read for scanning'); }
    }
  }
}

function scanPath(relPath, location, secrets, findings) {
  const base = relPath.split('/').pop();
  if (/^\.env(\.|$)/.test(base) && !ENV_ALLOWED.has(base)) findings.push(['.env file', location]);
  if (DB_FILE_RE.test(base)) findings.push(['database file', location]);
  if (KEY_FILE_RE.test(base)) findings.push(['key/certificate file', location]);
  if (relPath.includes(secrets.businessNumber) || secrets.names.some((n) => relPath.includes(n)) || (secrets.password !== null && relPath.includes(secrets.password))) {
    findings.push(['secret value in a file name', location]);
  }
}

export function scanDirectory(dir, secrets) {
  const findings = [];
  let count = 0;
  for (const rel of walk(dir)) {
    count++;
    scanPath(rel, rel, secrets, findings);
    scanBuffer(fs.readFileSync(path.join(dir, rel)), rel, secrets, findings);
  }
  return { findings, count };
}

// ---------------------------------------------------------------------------------------------------- publish

const blobSha = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const pad2 = (n) => String(n).padStart(2, '0');

function buildTree(treeDir, modes, scratch) {
  const paths = [...walk(treeDir)].sort();
  const gitDir = gitText(['rev-parse', '--absolute-git-dir']);
  const shas = gitText(['hash-object', '-w', '--no-filters', '--stdin-paths'], { cwd: treeDir, env: { GIT_DIR: gitDir }, input: paths.join('\n') + '\n' }).split('\n');
  if (shas.length !== paths.length) throw new Error('hash-object returned an unexpected number of objects');
  paths.forEach((p, i) => {
    if (shas[i] !== blobSha(fs.readFileSync(path.join(treeDir, p)))) throw new Error('blob hash mismatch (a git filter altered a file)');
  });
  const indexFile = path.join(scratch, 'index').replace(/\\/g, '/');
  const env = { GIT_INDEX_FILE: indexFile };
  const lines = paths.map((p, i) => `${modes.get(p) ?? '100644'} ${shas[i]}\t${p}\n`).join('');
  gitOk(['update-index', '--add', '--index-info'], { input: lines, env });
  return { tree: gitText(['write-tree'], { env }), count: paths.length };
}

function ensureRemote() {
  const current = git(['remote', 'get-url', REMOTE_NAME]);
  if (current.status !== 0) {
    gitOk(['remote', 'add', REMOTE_NAME, REMOTE_URL]);
    console.log(`Added git remote "${REMOTE_NAME}" -> ${REMOTE_URL}`);
    return;
  }
  const norm = (u) => u.trim().replace(/\.git$/, '').replace(/\/$/, '').toLowerCase();
  if (norm(current.stdout.toString('utf8')) !== norm(REMOTE_URL)) {
    throw new Error(`git remote "${REMOTE_NAME}" points somewhere else than ${REMOTE_URL}; refusing to push. Fix it with: git remote set-url ${REMOTE_NAME} ${REMOTE_URL}`);
  }
}

function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const keep = args.has('--keep');

  const mainSha = gitText(['rev-parse', '--verify', `refs/heads/${SOURCE_REF}^{commit}`]);
  const short = gitText(['rev-parse', '--short', mainSha]);
  const readCommitted = (p) => gitOk(['cat-file', 'blob', `${mainSha}:${p}`]);
  console.log(`Backing up committed ${SOURCE_REF} @ ${short}${dryRun ? ' (dry run)' : ''}`);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stockcounter-backup-'));
  const treeDir = path.join(scratch, 'tree');
  try {
    // 1. export
    const secrets = readRealSecrets(readCommitted);
    const { files, skipped } = exportCommittedTree(mainSha);
    console.log(`Exported ${files.size} committed files; left out ${skipped.length}${skipped.length ? ':' : ''}`);
    for (const [p, why] of skipped) console.log(`  - ${p} (${why})`);

    // 2. scrub
    const replaceText = makeTextReplacer(secrets);
    const modes = new Map();
    const changed = [];
    const scrubbed = new Map();
    for (const [p, entry] of files) {
      const next = scrubFile(p, entry, replaceText, secrets);
      if (next !== entry.data) changed.push(p);
      modes.set(p, entry.mode);
      scrubbed.set(p, next);
    }
    if (scrubbed.has(TEMPLATE_TEST_PATH) && scrubbed.has(TEMPLATE_PATH)) {
      const pinned = pinTemplateFingerprint(scrubbed.get(TEMPLATE_TEST_PATH).toString('utf8'), scrubbed.get(TEMPLATE_PATH));
      if (pinned === null) console.warn(`WARNING: ${TEMPLATE_TEST_PATH} no longer pins the template length/hash in the expected shape; that test will fail in the public copy.`);
      else {
        scrubbed.set(TEMPLATE_TEST_PATH, Buffer.from(pinned, 'utf8'));
        if (!changed.includes(TEMPLATE_TEST_PATH)) changed.push(TEMPLATE_TEST_PATH);
      }
    }
    for (const [p, data] of scrubbed) {
      const dest = path.join(treeDir, p);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
    }
    fs.writeFileSync(path.join(treeDir, 'README-BACKUP.md'), README_BACKUP);
    console.log(`Scrubbed ${changed.length} file(s):`);
    for (const p of changed) console.log(`  - ${p}`);

    // the placeholder template must actually carry the placeholders
    const scrubbedStrings = sharedStringsOf(fs.readFileSync(path.join(treeDir, TEMPLATE_PATH))).join('\n');
    const expected = [NUMBER_PLACEHOLDER, NAMES_LABEL, ...secrets.names.map((_, i) => namePlaceholder(i))];
    if (!expected.every((s) => scrubbedStrings.includes(s))) throw new Error('the scrubbed template does not contain the expected placeholders');

    // 3. safety scan
    const { findings, count } = scanDirectory(treeDir, secrets);
    if (findings.length) {
      console.error(`\nSAFETY SCAN FAILED: nothing was committed or pushed. ${findings.length} finding(s):`);
      for (const [rule, where] of findings) console.error(`  [${rule}] ${where}`);
      process.exitCode = 2;
      return;
    }
    console.log(`Safety scan passed on ${count} files (zip contents included).`);
    if (dryRun) { console.log('Dry run: nothing committed or pushed.'); return; }

    // 4. commit (plumbing only: no checkout, index or working-tree changes) and push
    const { tree, count: committed } = buildTree(treeDir, modes, scratch);
    const prevRef = git(['rev-parse', '--verify', '-q', `refs/heads/${LOCAL_BRANCH}^{commit}`]);
    const prev = prevRef.status === 0 ? prevRef.stdout.toString('utf8').trim() : null;
    let commit = prev;
    if (prev && gitText(['rev-parse', `${prev}^{tree}`]) === tree) {
      console.log(`Scrubbed snapshot is identical to the last backup commit (${prev.slice(0, 7)}); not adding a new commit.`);
    } else {
      const now = new Date();
      const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
      const message = `Backup ${stamp} from main ${short}`;
      commit = gitText(['commit-tree', tree, ...(prev ? ['-p', prev] : []), '-m', message]);
      gitOk(['update-ref', '-m', message, `refs/heads/${LOCAL_BRANCH}`, commit, prev ?? '0000000000000000000000000000000000000000']);
      console.log(`Committed ${commit.slice(0, 7)} on ${LOCAL_BRANCH} (${prev ? 'parent ' + prev.slice(0, 7) : 'root commit'}, ${committed} files): ${message}`);
    }

    ensureRemote();
    console.log(`Pushing ${LOCAL_BRANCH} -> ${REMOTE_NAME}/${REMOTE_BRANCH} ...`);
    const push = git(['push', '--no-follow-tags', REMOTE_NAME, `refs/heads/${LOCAL_BRANCH}:refs/heads/${REMOTE_BRANCH}`], { inherit: true });
    if (push.status !== 0) {
      console.error(`\nPush failed (git exit ${push.status}). Nothing was forced. If it was a non-fast-forward, the GitHub repo has history this machine does not know about: stop and check before doing anything else.`);
      process.exitCode = 3;
      return;
    }
    const remoteHead = gitText(['ls-remote', REMOTE_NAME, `refs/heads/${REMOTE_BRANCH}`]).split(/\s+/)[0];
    if (remoteHead !== commit) throw new Error(`pushed, but GitHub's ${REMOTE_BRANCH} (${remoteHead}) is not ${commit}`);
    console.log(`\nDone. GitHub ${REMOTE_BRANCH} = ${commit}`);
    if (keep) console.log(`Scratch dir kept: ${scratch}`);
  } finally {
    if (!keep) fs.rmSync(scratch, { recursive: true, force: true });
    else console.log(`Scratch dir kept: ${scratch}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`backup:github failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
