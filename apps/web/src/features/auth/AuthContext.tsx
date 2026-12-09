import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { LoginResponse, MeResponse, UpdatePreferencesInput, UserDto } from '@stockcounter/shared';
import { api, onUnauthorized } from '../../api/client';
import { useTheme } from '../../app/theme';
import { LOCALE_STORAGE_KEY } from '../../i18n/languages';

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

interface AuthContextValue {
  status: AuthStatus;
  user: UserDto | null;
  /** Throws `ApiError` (INVALID_CREDENTIALS, ACCOUNT_DISABLED, RATE_LIMITED…) on failure. */
  login: (username: string, password: string) => Promise<UserDto>;
  logout: () => Promise<void>;
  /** Save language/theme on the server (per user). Best effort: never throws. */
  savePreferences: (preferences: UpdatePreferencesInput) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * Session state comes from the SERVER (`GET /api/auth/me`, httpOnly cookie): the browser never
 * holds a token. A 401 anywhere in the app logs the user out and clears the query cache.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { i18n } = useTranslation();
  const { setTheme } = useTheme();
  const [state, setState] = useState<{ status: AuthStatus; user: UserDto | null }>({ status: 'loading', user: null });

  const applyUserPreferences = useCallback(
    (user: UserDto) => {
      void i18n.changeLanguage(user.locale);
      try {
        localStorage.setItem(LOCALE_STORAGE_KEY, user.locale);
      } catch {
        // storage unavailable
      }
      setTheme(user.theme);
    },
    [i18n, setTheme],
  );

  useEffect(() => {
    let cancelled = false;
    api
      .get<MeResponse>('/auth/me')
      .then((res) => {
        if (cancelled) return;
        applyUserPreferences(res.user);
        setState({ status: 'authenticated', user: res.user });
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'anonymous', user: null });
      });
    return () => {
      cancelled = true;
    };
  }, [applyUserPreferences]);

  useEffect(
    () =>
      onUnauthorized(() => {
        setState({ status: 'anonymous', user: null });
        queryClient.clear();
      }),
    [queryClient],
  );

  const login = useCallback(
    async (username: string, password: string) => {
      const res = await api.post<LoginResponse>('/auth/login', { username, password });
      applyUserPreferences(res.user);
      setState({ status: 'authenticated', user: res.user });
      return res.user;
    },
    [applyUserPreferences],
  );

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      // the local state is cleared either way
    }
    queryClient.clear();
    setState({ status: 'anonymous', user: null });
  }, [queryClient]);

  const savePreferences = useCallback(async (preferences: UpdatePreferencesInput) => {
    try {
      const res = await api.patch<{ user: UserDto }>('/auth/preferences', preferences);
      setState((prev) => (prev.user ? { ...prev, user: res.user } : prev));
    } catch {
      // the preference still applies locally; it will be saved on the next change
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ status: state.status, user: state.user, login, logout, savePreferences }),
    [state, login, logout, savePreferences],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
