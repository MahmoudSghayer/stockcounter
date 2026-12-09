import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BackupKind } from '@stockcounter/shared';

/**
 * `DATA_DIR/backups/backup-index.json`: what each backup file IS (kind, note, who, integrity).
 *
 * Why it exists: the BackupRecord table lives INSIDE the database, so a restore swaps it for the older copy, which
 * does not know the backups taken since (a backup never contains its own record either). The files are the truth,
 * but they cannot say whether they were automatic (to be pruned) or manual (never pruned). This small file lives next
 * to them, outside the database, so the kinds survive any restore. It is only a hint: a missing or damaged manifest
 * degrades to "manual" (the safe side: nothing is deleted).
 */
export interface ManifestEntry {
  kind: BackupKind;
  note: string | null;
  createdById: string | null;
  integrityOk: boolean | null;
}

const MANIFEST_FILE = 'backup-index.json';

export function readManifest(dir: string): Record<string, ManifestEntry> {
  try {
    const path = join(dir, MANIFEST_FILE);
    if (!existsSync(path)) return {};
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return parsed as Record<string, ManifestEntry>;
  } catch {
    return {};
  }
}

function writeManifest(dir: string, manifest: Record<string, ManifestEntry>): void {
  const path = join(dir, MANIFEST_FILE);
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(manifest, null, 2), 'utf8');
  renameSync(temporary, path);
}

/** Remember one backup. Best effort: a failure here never fails a backup. */
export function rememberBackup(dir: string, file: string, entry: ManifestEntry): void {
  try {
    writeManifest(dir, { ...readManifest(dir), [file]: entry });
  } catch (error) {
    console.error('[backup] could not update the backup index', error);
  }
}

/** Forget deleted backups. */
export function forgetBackups(dir: string, files: readonly string[]): void {
  if (files.length === 0) return;
  try {
    const manifest = readManifest(dir);
    for (const file of files) delete manifest[file];
    writeManifest(dir, manifest);
  } catch (error) {
    console.error('[backup] could not update the backup index', error);
    rmSync(join(dir, `${MANIFEST_FILE}.tmp`), { force: true });
  }
}
