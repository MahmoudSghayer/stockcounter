import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import { DEFAULT_LOCALE } from '@stockcounter/shared';
import type { Locale } from '@stockcounter/shared';
import { LOCALE_STORAGE_KEY } from './languages';
import { defaultNS, namespaces, resources, supportedLanguages } from './resources';

export function readSavedLocale(): Locale {
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'he' || saved === 'en') return saved;
  } catch {
    // storage unavailable (private mode): fall through to the default
  }
  return DEFAULT_LOCALE;
}

/** Keep <html lang dir> in sync with the language (RTL for Hebrew). Registered BEFORE init so the first language is applied too. */
i18n.on('languageChanged', (lng) => {
  document.documentElement.lang = lng;
  document.documentElement.dir = i18n.dir(lng);
});

// Resources are bundled, so initialisation is synchronous (no flash of untranslated text, works offline).
void i18n.use(initReactI18next).init({
  resources,
  lng: readSavedLocale(),
  fallbackLng: 'en',
  supportedLngs: [...supportedLanguages],
  defaultNS,
  ns: [...namespaces],
  interpolation: { escapeValue: false },
  initAsync: false,
});

export default i18n;
