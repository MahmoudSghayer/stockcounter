// Runs after `npm install`: generates the Prisma client once the schema exists.
// Plain Node (no shell syntax) so it behaves the same on Windows and macOS.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const schema = join(root, 'apps', 'server', 'prisma', 'schema.prisma');

if (!existsSync(schema)) {
  console.log('[postinstall] no Prisma schema yet - skipping prisma generate');
  process.exit(0);
}

const args = ['run', 'db:generate', '-w', '@stockcounter/server'];
const npmCli = process.env.npm_execpath;
const result = npmCli
  ? spawnSync(process.execPath, [npmCli, ...args], { cwd: root, stdio: 'inherit' })
  : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });

process.exit(result.status ?? 1);
