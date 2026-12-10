import { lazy } from 'react';
import { Link, Route, Routes } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import LoginPage from '../features/auth/LoginPage';
import HttpsHelpPage from '../features/help/HttpsHelpPage';
import { RequireAdmin, RequireAuth } from '../features/auth/RequireAuth';
import { AppLayout } from './AppLayout';

// One lazy chunk per feature. Each page owns everything below its path (`/products/*` …),
// so Wave 2 adds sub-routes inside its own feature folder and never edits this file.
const DashboardPage = lazy(() => import('../features/dashboard/DashboardPage'));
const ScannerPage = lazy(() => import('../features/scanner/ScannerPage'));
const ProductsPage = lazy(() => import('../features/products/ProductsPage'));
const CatalogPage = lazy(() => import('../features/catalog/CatalogPage'));
const SessionsPage = lazy(() => import('../features/sessions/SessionsPage'));
const ActivityPage = lazy(() => import('../features/activity/ActivityPage'));
const ExcelPage = lazy(() => import('../features/excel/ExcelPage'));
const AnalyticsPage = lazy(() => import('../features/analytics/AnalyticsPage'));
const LivePage = lazy(() => import('../features/live/LivePage'));
const ReferenceDataPage = lazy(() => import('../features/reference-data/ReferenceDataPage'));
const UsersPage = lazy(() => import('../features/users/UsersPage'));
const SettingsPage = lazy(() => import('../features/settings/SettingsPage'));

function NotFoundPage() {
  const { t } = useTranslation('common');
  return (
    <section className="mx-auto max-w-xl px-4 py-16 text-center">
      <h1 className="text-2xl font-bold">{t('notFound.title')}</h1>
      <p className="mt-2 text-slate-600 dark:text-slate-300">{t('notFound.description')}</p>
      <Link to="/" className="mt-6 inline-flex min-h-12 items-center rounded-xl bg-indigo-600 px-5 font-semibold text-white">
        {t('notFound.home')}
      </Link>
    </section>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      {/* Public and NOT redirected to https by the server: a phone reads it BEFORE it has passed the certificate warning. */}
      <Route path="/help/https" element={<HttpsHelpPage />} />
      <Route
        element={
          <RequireAuth>
            <AppLayout />
          </RequireAuth>
        }
      >
        <Route index element={<DashboardPage />} />
        <Route path="scanner/*" element={<ScannerPage />} />
        <Route path="products/*" element={<ProductsPage />} />
        <Route path="catalog/*" element={<CatalogPage />} />
        <Route path="sessions/*" element={<SessionsPage />} />
        {/* Admin-only screens (the server enforces the same: 403). Workers get the friendly "admins only" page. */}
        <Route element={<RequireAdmin />}>
          <Route path="activity/*" element={<ActivityPage />} />
          <Route path="excel/*" element={<ExcelPage />} />
          <Route path="analytics/*" element={<AnalyticsPage />} />
          <Route path="live/*" element={<LivePage />} />
          <Route path="reference-data/*" element={<ReferenceDataPage />} />
          <Route path="users/*" element={<UsersPage />} />
          <Route path="settings/*" element={<SettingsPage />} />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
