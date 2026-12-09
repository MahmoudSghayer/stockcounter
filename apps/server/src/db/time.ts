/**
 * DateTime columns are stored by Prisma + the better-sqlite3 adapter as ISO-8601 TEXT in
 * UTC with a numeric offset, e.g. `2026-12-06T21:51:11.135+00:00` (note `+00:00`, not `Z`).
 *
 * Use this when a RAW SQL statement writes a DateTime column, so it matches the format
 * Prisma writes (mixed formats break text comparison and range filters). For reading,
 * `strftime(...)`, `unixepoch(col)` and `julianday(col)` all work on the stored text.
 * `CURRENT_TIMESTAMP` column defaults only apply to raw inserts that omit the column and
 * produce `2026-12-06 21:51:11` (space, no ms, no zone): always pass the column explicitly.
 */
export function toDbDateTime(date: Date): string {
  return date.toISOString().replace(/Z$/, '+00:00');
}
