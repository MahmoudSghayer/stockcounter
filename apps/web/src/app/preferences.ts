import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { Locale, Theme } from '@stockcounter/shared';
import { useAuth } from '../features/auth/AuthContext';
import { LOCALE_STORAGE_KEY } from '../i18n/languages';
import { useTheme } from './theme';

/**
 * Language and theme in one hook. Changes apply immediately, are remembered in this browser,
 * and (when logged in) are saved on the user's account so they follow the user between devices.
 */
export function usePreferences() {
  const { i18n } = useTranslation();
  const { theme, resolved, setTheme } = useTheme();
  const { user, savePreferences } = useAuth();
  const locale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';

  const setLocale = useCallback(
    (next: Locale) => {
      void i18n.changeLanguage(next);
      try {
        localStorage.setItem(LOCALE_STORAGE_KEY, next);
      } catch {
        // storage unavailable
      }
      if (user) void savePreferences({ locale: next });
    },
    [i18n, user, savePreferences],
  );

  const changeTheme = useCallback(
    (next: Theme) => {
      setTheme(next);
      if (user) void savePreferences({ theme: next });
    },
    [setTheme, user, savePreferences],
  );

  return { locale, setLocale, theme, resolvedTheme: resolved, setTheme: changeTheme };
}
