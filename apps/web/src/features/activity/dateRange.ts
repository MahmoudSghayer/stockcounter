import { DEFAULT_TIMEZONE } from '@stockcounter/shared';

/** Date presets of the activity log. Day boundaries are the business timezone's (Asia/Jerusalem), not the phone's. */
export const DATE_PRESETS = ['today', 'yesterday', 'last7', 'last30', 'custom'] as const;
export type DatePreset = (typeof DATE_PRESETS)[number];

interface DayParts {
  y: number;
  m: number;
  d: number;
}

/** The calendar date of `date` in `timeZone`. */
export function dayPartsInZone(date: Date, timeZone: string = DEFAULT_TIMEZONE): DayParts {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const pick = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return { y: pick('year'), m: pick('month'), d: pick('day') };
}

/** Offset (ms) of `timeZone` from UTC at the instant `date` (positive east of Greenwich). */
function zoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const pick = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const asUtc = Date.UTC(pick('year'), pick('month') - 1, pick('day'), pick('hour'), pick('minute'), pick('second'));
  return asUtc - (date.getTime() - date.getMilliseconds());
}

/** The instant 00:00:00 of the calendar day `parts` in `timeZone` (correct across daylight-saving changes). */
export function zonedMidnight({ y, m, d }: DayParts, timeZone: string = DEFAULT_TIMEZONE): Date {
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - zoneOffsetMs(new Date(guess), timeZone);
  const second = guess - zoneOffsetMs(new Date(first), timeZone);
  return new Date(second);
}

export function addDays({ y, m, d }: DayParts, days: number): DayParts {
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

/** Start of the business day containing `now`. */
export function startOfToday(now: Date, timeZone: string = DEFAULT_TIMEZONE): Date {
  return zonedMidnight(dayPartsInZone(now, timeZone), timeZone);
}

/** `YYYY-MM-DD` (the value of `<input type="date">`) for `date` in the business timezone. */
export function toDateInputValue(date: Date, timeZone: string = DEFAULT_TIMEZONE): string {
  const { y, m, d } = dayPartsInZone(date, timeZone);
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function parseDateInput(value: string): DayParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const parts = { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
  const probe = new Date(Date.UTC(parts.y, parts.m - 1, parts.d));
  // Reject 2026-02-31 style dates (Date rolls them over).
  if (probe.getUTCFullYear() !== parts.y || probe.getUTCMonth() + 1 !== parts.m || probe.getUTCDate() !== parts.d) return null;
  return parts;
}

export interface DateRange {
  from?: string;
  to?: string;
}

/**
 * The `from`/`to` ISO timestamps for a preset. `today`, `last7` and `last30` have no `to` (they run up to now),
 * which keeps the query key stable while the page stays open. `custom` takes `YYYY-MM-DD` strings and includes the whole last day.
 */
export function rangeForPreset(
  preset: DatePreset,
  now: Date,
  custom: { from?: string; to?: string } = {},
  timeZone: string = DEFAULT_TIMEZONE,
): DateRange {
  const today = dayPartsInZone(now, timeZone);
  switch (preset) {
    case 'today':
      return { from: zonedMidnight(today, timeZone).toISOString() };
    case 'yesterday':
      return {
        from: zonedMidnight(addDays(today, -1), timeZone).toISOString(),
        to: new Date(zonedMidnight(today, timeZone).getTime() - 1).toISOString(),
      };
    case 'last7':
      return { from: zonedMidnight(addDays(today, -6), timeZone).toISOString() };
    case 'last30':
      return { from: zonedMidnight(addDays(today, -29), timeZone).toISOString() };
    case 'custom': {
      const from = custom.from ? parseDateInput(custom.from) : null;
      const to = custom.to ? parseDateInput(custom.to) : null;
      return {
        ...(from ? { from: zonedMidnight(from, timeZone).toISOString() } : {}),
        ...(to ? { to: new Date(zonedMidnight(addDays(to, 1), timeZone).getTime() - 1).toISOString() } : {}),
      };
    }
  }
}

/** True when a custom range is reversed (`from` after `to`), which would return nothing. */
export function isReversedRange(from: string, to: string): boolean {
  const a = parseDateInput(from);
  const b = parseDateInput(to);
  if (!a || !b) return false;
  return Date.UTC(a.y, a.m - 1, a.d) > Date.UTC(b.y, b.m - 1, b.d);
}
