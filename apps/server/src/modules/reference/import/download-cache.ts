import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Resumable syncs: a file downloaded completely is kept in `<tmp>/cache` until its sync ends, so a sync cut short
 * (server restart, power) does not fetch it again. A half-written file ends in `.part` and is never reused.
 */

const CACHE_DIR = 'cache';
/** Price files are republished daily: an older leftover is not worth keeping. */
const MAX_AGE_MS = 20 * 3_600_000;

export function downloadPath(tmpDir: string, owner: string, fileName: string): string {
  return join(tmpDir, CACHE_DIR, `${owner}__${fileName.replace(/[^\w.-]+/g, '_')}`);
}

async function isFresh(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0 && Date.now() - info.mtimeMs < MAX_AGE_MS;
  } catch {
    return false;
  }
}

/** Make sure `path` holds the file: reuse a recent complete one, else `download` into `.part` and rename. */
export async function cachedDownload(path: string, download: (partPath: string) => Promise<void>): Promise<void> {
  if (await isFresh(path)) return;
  await mkdir(join(path, '..'), { recursive: true });
  const part = `${path}.part`;
  try {
    await download(part);
    await rm(path, { force: true });
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
}

export function clearDownloads(tmpDir: string): Promise<void> {
  return rm(join(tmpDir, CACHE_DIR), { recursive: true, force: true });
}

/** Server start: drop every leftover except complete, recent downloads (an interrupted sync resumes from them). */
export async function pruneDownloads(tmpDir: string): Promise<void> {
  const cache = join(tmpDir, CACHE_DIR);
  let kept = 0;
  for (const name of await readdir(cache).catch(() => [] as string[])) {
    const path = join(cache, name);
    if (!name.endsWith('.part') && (await isFresh(path))) kept += 1;
    else await rm(path, { recursive: true, force: true });
  }
  if (kept === 0) {
    await rm(tmpDir, { recursive: true, force: true });
    return;
  }
  for (const name of await readdir(tmpDir)) {
    if (name !== CACHE_DIR) await rm(join(tmpDir, name), { recursive: true, force: true });
  }
}
