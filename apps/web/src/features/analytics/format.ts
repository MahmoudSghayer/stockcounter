import { DEFAULT_TIMEZONE } from '@stockcounter/shared';
import type { Locale } from '@stockcounter/shared';

const tag = (locale: Locale): string => (locale === 'he' ? 'he-IL' : 'en-IL');

/** `—` for "no value", else the number with the locale's grouping (1,234 / 1,234.5). */
export function formatNumber(value: number | null | undefined, locale: Locale, maximumFractionDigits = 0): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  return new Intl.NumberFormat(tag(locale), { maximumFractionDigits }).format(value);
}

/** An ISO instant as a date and time in the business timezone (the server's timezone, Asia/Jerusalem by default). */
export function formatDateTime(iso: string | null | undefined, locale: Locale, timeZone: string = DEFAULT_TIMEZONE): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(tag(locale), { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** A local calendar day (`YYYY-MM-DD`) as a short date: `10 Mar` / `10 במרץ`. */
export function formatDay(day: string, locale: Locale, style: 'short' | 'long' = 'short'): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Intl.DateTimeFormat(tag(locale), {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    ...(style === 'long' ? { year: 'numeric', weekday: 'short' } : {}),
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

/** Weekday name for 0 = Sunday .. 6 = Saturday. */
export function weekdayName(weekday: number, locale: Locale, width: 'short' | 'long' = 'short'): string {
  // 2026-03-01 is a Sunday.
  return new Intl.DateTimeFormat(tag(locale), { timeZone: 'UTC', weekday: width }).format(new Date(Date.UTC(2026, 2, 1 + weekday)));
}

export function formatHour(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}
