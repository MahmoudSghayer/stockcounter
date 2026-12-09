import { DEFAULT_TIMEZONE, localDateSchema } from '@stockcounter/shared';
import type { AnalyticsPreset, AnalyticsRangeDto } from '@stockcounter/shared';
import { Errors } from '../../errors.js';

/**
 * Timezone maths for analytics. SQL buckets events by UTC hour; everything that needs a LOCAL day, weekday or hour
 * (presets, daily series, the heatmap) is converted here with `Intl`, which knows the daylight-saving rules of the
 * IANA zone (Asia/Jerusalem by default). Israeli offsets are whole hours (UTC+2 / UTC+3), so a UTC hour bucket is
 * always exactly one local hour, even on the two days a year the clocks change.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** A valid IANA timezone, else the default. */
export function resolveTimezone(candidate: string | null | undefined): string {
  if (!candidate) return DEFAULT_TIMEZONE;
  try {
    formatterFor(candidate);
    return candidate;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday .. 6 = Saturday. */
  weekday: number;
  /** `YYYY-MM-DD`. */
  date: string;
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDateKey(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

/** The wall-clock parts of an instant in the zone. */
export function localParts(instant: Date, timeZone: string): LocalParts {
  const values: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(instant)) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  const year = values.year ?? 1970;
  const month = values.month ?? 1;
  const day = values.day ?? 1;
  return {
    year,
    month,
    day,
    hour: (values.hour ?? 0) % 24,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    date: formatDateKey(year, month, day),
  };
}

/** Offset of the zone from UTC at an instant, in milliseconds (east positive). */
function offsetMs(instant: Date, timeZone: string): number {
  const p = localParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The UTC instant of 00:00:00 on a local calendar day. (Israel's clocks change at 02:00, never at midnight.) */
export function startOfLocalDay(date: string, timeZone: string): Date {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(year, month - 1, day, 0, 0, 0);
  let result = guess - offsetMs(new Date(guess), timeZone);
  // Re-check with the offset that applies at the candidate instant (a day that starts before a transition).
  result = guess - offsetMs(new Date(result), timeZone);
  return new Date(result);
}

/** Calendar arithmetic on a `YYYY-MM-DD` key (timezone independent). */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const moved = new Date(Date.UTC(year, month - 1, day + days));
  return formatDateKey(moved.getUTCFullYear(), moved.getUTCMonth() + 1, moved.getUTCDate());
}

/** Every day from `from` to `to`, inclusive. */
export function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to && days.length < 4000; day = addDays(day, 1)) days.push(day);
  return days;
}

/** A resolved, absolute range. `from` inclusive, `to` exclusive; `null` = unbounded. */
export interface ResolvedRange {
  preset: AnalyticsPreset | null;
  from: Date | null;
  to: Date | null;
  timezone: string;
}

const PRESET_DAYS_BACK: Record<AnalyticsPreset, number> = { today: 0, yesterday: 1, last7: 6, last30: 29 };

interface RangeInput {
  preset?: AnalyticsPreset | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

/**
 * Turn the filter's date part into an absolute range.
 *
 * - `today`     = [00:00 today, 00:00 tomorrow)            (local calendar day)
 * - `yesterday` = [00:00 yesterday, 00:00 today)
 * - `last7`     = [00:00 six days ago, 00:00 tomorrow)     (7 calendar days, today included)
 * - `last30`    = [00:00 29 days ago, 00:00 tomorrow)
 * - custom `YYYY-MM-DD` bounds cover whole local days; ISO instants are exact (`from` inclusive, `to` exclusive).
 *
 * Boundaries are real local midnights, so a 23-hour (spring) or 25-hour (autumn) day is covered exactly.
 */
export function resolveRange(input: RangeInput, now: Date, timeZone: string): ResolvedRange {
  if (input.preset) {
    const today = localParts(now, timeZone).date;
    const first = input.preset === 'yesterday' ? addDays(today, -1) : addDays(today, -PRESET_DAYS_BACK[input.preset]);
    const endExclusive = input.preset === 'yesterday' ? today : addDays(today, 1);
    return {
      preset: input.preset,
      from: startOfLocalDay(first, timeZone),
      to: startOfLocalDay(endExclusive, timeZone),
      timezone: timeZone,
    };
  }
  const bound = (value: string | undefined, upper: boolean): Date | null => {
    if (!value) return null;
    if (localDateSchema.safeParse(value).success) return startOfLocalDay(upper ? addDays(value, 1) : value, timeZone);
    const instant = new Date(value);
    if (Number.isNaN(instant.getTime())) throw Errors.validation('Invalid date', { value });
    return instant;
  };
  const from = bound(input.from, false);
  const to = bound(input.to, true);
  if (from && to && from.getTime() >= to.getTime()) throw Errors.validation('from must be before to');
  return { preset: null, from, to, timezone: timeZone };
}

/** The range as the API reports it (with the local first/last day). */
export function toRangeDto(range: ResolvedRange): AnalyticsRangeDto {
  const { timezone } = range;
  return {
    preset: range.preset,
    from: range.from ? range.from.toISOString() : null,
    to: range.to ? range.to.toISOString() : null,
    fromDate: range.from ? localParts(range.from, timezone).date : null,
    // `to` is exclusive: the last covered day is the one containing the instant just before it.
    toDate: range.to ? localParts(new Date(range.to.getTime() - 1), timezone).date : null,
    timezone,
  };
}

/** Wall-clock time of an instant as an Excel "floating" date (its UTC fields hold the local wall time). */
export function toExcelLocalDate(instant: Date, timeZone: string): Date {
  const p = localParts(instant, timeZone);
  return new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second));
}

export function localTimeString(instant: Date, timeZone: string): string {
  const p = localParts(instant, timeZone);
  return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}
