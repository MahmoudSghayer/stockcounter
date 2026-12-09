import type { ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { FullPageSpinner } from '../../components/Spinner';
import { useAuth } from './AuthContext';

/** Protected-route guard: waits for `/auth/me`, then sends anonymous users to `/login` (remembering where they were going). */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { status } = useAuth();
  const location = useLocation();
  const { t } = useTranslation('common');
  if (status === 'loading') return <FullPageSpinner label={t('loading')} />;
  if (status === 'anonymous') {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }
  return <>{children}</>;
}

/** Nested-route guard for admin-only pages (the server enforces this too: it answers 403). */
export function RequireAdmin() {
  const { user } = useAuth();
  const { t } = useTranslation('common');
  if (user?.role !== 'ADMIN') {
    return (
      <section className="mx-auto max-w-xl px-4 py-16 text-center">
        <h1 className="text-2xl font-bold">{t('forbidden.title')}</h1>
        <p className="mt-2 text-slate-600 dark:text-slate-300">{t('forbidden.description')}</p>
      </section>
    );
  }
  return <Outlet />;
}
