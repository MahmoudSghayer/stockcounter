import type { Locale } from '@stockcounter/shared';

export const LANGUAGE_LABELS: Record<Locale, { native: string; short: string }> = {
  he: { native: 'עברית', short: 'עב' },
  en: { native: 'English', short: 'EN' },
};

/** Text direction per language. `i18n.dir(lng)` gives the same answer; this is for code outside React. */
export const LANGUAGE_DIR: Record<Locale, 'rtl' | 'ltr'> = { he: 'rtl', en: 'ltr' };

export const LOCALE_STORAGE_KEY = 'sc.locale';
