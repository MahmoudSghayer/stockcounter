import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { DEFAULT_TIMEZONE, formatILS } from '@stockcounter/shared';
import type { Locale } from '@stockcounter/shared';

/** Locale-aware formatting for the inventory screens (money, numbers, dates in the business timezone). */
export interface Formatters {
  locale: Locale;
  /** `null`/`undefined` → an em dash. */
  money: (agorot: number | null | undefined) => string;
  number: (value: number) => string;
  dateTime: (value: string | Date) => string;
  date: (value: string | Date) => string;
  time: (value: string | Date) => string;
}

export function createFormatters(locale: Locale): Formatters {
  const tag = locale === 'he' ? 'he-IL' : 'en-GB';
  const numberFormat = new Intl.NumberFormat(locale === 'he' ? 'he-IL' : 'en-US');
  const base = { timeZone: DEFAULT_TIMEZONE, hourCycle: 'h23' } as const;
  const dateTimeFormat = new Intl.DateTimeFormat(tag, {
    ...base,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  const dateFormat = new Intl.DateTimeFormat(tag, { ...base, day: '2-digit', month: '2-digit', year: 'numeric' });
  const timeFormat = new Intl.DateTimeFormat(tag, { ...base, hour: '2-digit', minute: '2-digit' });
  const toDate = (value: string | Date): Date => (value instanceof Date ? value : new Date(value));
  const safe = (format: Intl.DateTimeFormat, value: string | Date): string => {
    const date = toDate(value);
    return Number.isNaN(date.getTime()) ? '—' : format.format(date);
  };
  return {
    locale,
    money: (agorot) => (agorot === null || agorot === undefined || !Number.isSafeInteger(agorot) ? '—' : formatILS(agorot, locale)),
    number: (value) => numberFormat.format(value),
    dateTime: (value) => safe(dateTimeFormat, value),
    date: (value) => safe(dateFormat, value),
    time: (value) => safe(timeFormat, value),
  };
}

export function useLocale(): Locale {
  const { i18n } = useTranslation();
  return i18n.resolvedLanguage === 'en' ? 'en' : 'he';
}

export function useFormatters(): Formatters {
  const locale = useLocale();
  return useMemo(() => createFormatters(locale), [locale]);
}
