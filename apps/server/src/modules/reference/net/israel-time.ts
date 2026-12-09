/**
 * Wall-clock helpers in a named time zone (default Asia/Jerusalem) without a date library:
 * the day a WizStore daily budget belongs to, and "the next 15:00" for its cache boundary.
 */

export const ISRAEL_TZ = 'Asia/Jerusalem';

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function localParts(date: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const read = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return { year: read('year'), month: read('month'), day: read('day'), hour: read('hour'), minute: read('minute') };
}

/** `YYYY-MM-DD` of `date` on the wall clock of `timeZone`. */
export function localDay(date: Date, timeZone: string = ISRAEL_TZ): string {
  const p = localParts(date, timeZone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** Offset of `timeZone` from UTC at `date`, in milliseconds (positive east of Greenwich). */
function offsetMs(date: Date, timeZone: string): number {
  const p = localParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  const truncated = Math.floor(date.getTime() / 60_000) * 60_000;
  return asUtc - truncated;
}

/** The first instant strictly after `from` at which the wall clock of `timeZone` shows `hour:minute`. */
export function nextLocalTime(from: Date, hour: number, minute: number, timeZone: string = ISRAEL_TZ): Date {
  const start = localParts(from, timeZone);
  const atLocal = (dayOffset: number, guess: Date): Date => {
    const naive = Date.UTC(start.year, start.month - 1, start.day + dayOffset, hour, minute);
    // The offset can differ between `from` and the target day (daylight saving): settle it in two passes.
    const first = new Date(naive - offsetMs(guess, timeZone));
    return new Date(naive - offsetMs(first, timeZone));
  };
  let candidate = atLocal(0, from);
  if (candidate.getTime() <= from.getTime()) candidate = atLocal(1, new Date(from.getTime() + 24 * 3_600_000));
  return candidate;
}
