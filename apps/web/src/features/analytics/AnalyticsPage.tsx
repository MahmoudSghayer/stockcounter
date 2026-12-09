import { lazy, Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import { Spinner } from '../../components/Spinner';

// Two screens under /analytics: the dashboard and one user's page. The charts are the heavy part (ECharts), so each
// screen is its own chunk and nothing of it is loaded until an admin opens Analytics.
const DashboardPage = lazy(() => import('./DashboardPage'));
const UserDetailPage = lazy(() => import('./UserDetailPage'));

export default function AnalyticsPage() {
  return (
    <Suspense
      fallback={
        <div className="flex justify-center py-16">
          <Spinner className="size-8" />
        </div>
      }
    >
      <Routes>
        <Route index element={<DashboardPage />} />
        <Route path="users/:userId" element={<UserDetailPage />} />
        <Route path="*" element={<DashboardPage />} />
      </Routes>
    </Suspense>
  );
}
