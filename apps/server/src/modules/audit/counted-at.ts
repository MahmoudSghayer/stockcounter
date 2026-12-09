/**
 * `countedAt` is when the worker's phone read or counted something (a count may wait offline for hours before it is sent).
 * It is audit information only: it goes into the event's `meta`, the event's own `createdAt` stays the moment the server
 * applied it, so no existing metric, filter or export changes. The phone's clock can be wrong, so a value far from now is
 * kept as text under `countedAtRejected` instead of being trusted (the count itself is still applied).
 */
const MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 10 * 60 * 1000;

export function countedAtMeta(now: Date, raw: string | undefined): Record<string, string> {
  if (raw === undefined) return {};
  const at = new Date(raw);
  const delta = at.getTime() - now.getTime();
  if (Number.isNaN(delta) || delta > MAX_FUTURE_MS || delta < -MAX_AGE_MS) return { countedAtRejected: raw };
  return { countedAt: at.toISOString() };
}
