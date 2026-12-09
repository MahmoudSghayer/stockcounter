/**
 * Backup retention (pure functions, so the rule is unit-tested without files or a database).
 *
 * Rule (ARCHITECTURE "Backups", defaults: every 2 h, keep the last 48 plus 30 dailies):
 * - AUTOMATIC backups are kept when they are among the newest `keepLast`, OR when they are the newest backup of
 *   one of the most recent `keepDaily` calendar days (business time zone). Everything else is pruned.
 * - MANUAL backups (the owner took them on purpose) are NEVER pruned.
 * - PRE_RESTORE backups are the safety net of a restore: the newest 10 are kept.
 * - AUTOMATIC backups that FAILED their integrity check are not counted as backups (they must not push a good one
 *   out), but are kept for inspection: the newest 5.
 */

export interface RetentionRecord {
  file: string;
  kind: string;
  integrityOk: boolean | null;
  createdAt: Date;
}

export interface RetentionRules {
  keepLast: number;
  keepDaily: number;
  timeZone: string;
}

export const KEEP_PRE_RESTORE = 10;
export const KEEP_FAILED = 5;

/** `YYYY-MM-DD` of an instant in a time zone. */
export function localDayKey(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function newestFirst(records: RetentionRecord[]): RetentionRecord[] {
  return [...records].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.file.localeCompare(a.file));
}

/** The file names the retention rule deletes. */
export function selectBackupsToPrune(records: readonly RetentionRecord[], rules: RetentionRules): string[] {
  const doomed: string[] = [];

  const automatic = newestFirst(records.filter((r) => r.kind === 'AUTO'));
  const good = automatic.filter((r) => r.integrityOk !== false);
  const failed = automatic.filter((r) => r.integrityOk === false);

  const keep = new Set<string>(good.slice(0, rules.keepLast).map((r) => r.file));
  const seenDays = new Set<string>();
  for (const record of good) {
    const day = localDayKey(record.createdAt, rules.timeZone);
    if (seenDays.has(day)) continue;
    seenDays.add(day);
    if (seenDays.size <= rules.keepDaily) keep.add(record.file);
  }
  for (const record of good) if (!keep.has(record.file)) doomed.push(record.file);

  for (const record of failed.slice(KEEP_FAILED)) doomed.push(record.file);

  const preRestore = newestFirst(records.filter((r) => r.kind === 'PRE_RESTORE'));
  for (const record of preRestore.slice(KEEP_PRE_RESTORE)) doomed.push(record.file);

  return doomed;
}
