import { useMemo } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useErrorMessage } from '../../api/useErrorMessage';
import { usePreferences } from '../../app/preferences';
import { Spinner } from '../../components/Spinner';
import { useUserDetail } from './api';
import { ChartsPanel } from './ChartsPanel';
import { ExportButtons } from './ExportButtons';
import { FilterBar } from './FilterBar';
import { useAnalyticsFilter } from './filter';
import { UserKpiCards } from './KpiCards';
import { Timeline } from './Timeline';

/**
 * One user's page (SPEC §11C and §11E): metrics, charts and the chronological timeline, under the same filter as the
 * dashboard (the user is fixed by the address, so the filter bar has no user box here).
 */
export default function UserDetailPage() {
  const { t } = useTranslation('analytics');
  const { userId = '' } = useParams();
  const { locale } = usePreferences();
  const errorMessage = useErrorMessage();
  const state = useAnalyticsFilter();
  // The path decides the user: a stray `userId` in the filter must not leak into these queries.
  const query = useMemo(() => {
    const { userId: _ignored, ...rest } = state.query;
    return rest;
  }, [state.query]);
  const detail = useUserDetail(userId, query);
  const data = detail.data;

  return (
    <section className="mx-auto max-w-7xl space-y-5 px-4 py-6">
      <Link to={`/analytics${state.search()}`} className="inline-flex min-h-11 items-center gap-1 text-indigo-700 hover:underline dark:text-indigo-300">
        <span aria-hidden="true" className="rtl:rotate-180">
          ←
        </span>
        {t('detail.back')}
      </Link>

      {detail.isError ? (
        <p role="alert" className="rounded-xl border border-red-300 bg-red-50 p-4 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          {errorMessage(detail.error)}
        </p>
      ) : null}

      {data ? (
        <>
          <header className="flex flex-wrap items-center gap-3">
            <div>
              <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-50">{data.user.displayName}</h1>
              <p className="text-slate-500 dark:text-slate-400">
                <span className="ltr-isolate">{data.user.username}</span>
              </p>
            </div>
            <span className={data.user.isActive ? 'rounded-full bg-emerald-100 px-3 py-1 text-sm font-semibold text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'rounded-full bg-slate-200 px-3 py-1 text-sm font-semibold text-slate-700 dark:bg-slate-700 dark:text-slate-200'}>
              {data.user.isActive ? t('detail.active') : t('table.inactive')}
            </span>
            <Link to={`/users/${userId}`} className="ms-auto inline-flex min-h-11 items-center text-indigo-700 hover:underline dark:text-indigo-300">
              {t('detail.manage')}
            </Link>
          </header>

          <FilterBar state={state} hideUser />
          <UserKpiCards metrics={data.metrics} locale={locale} timezone={data.range.timezone} />
          <ChartsPanel charts={data.charts} variant="user" locale={locale} />
          <Timeline key={JSON.stringify(query)} userId={userId} query={query} locale={locale} />
          <section aria-labelledby="user-export-title" className="space-y-2">
            <h2 id="user-export-title" className="text-lg font-bold text-slate-900 dark:text-slate-50">
              {t('export.title')}
            </h2>
            <ExportButtons reports={['user-activity']} query={query} lang={locale} userId={userId} />
          </section>
        </>
      ) : detail.isPending ? (
        <div className="flex justify-center py-12">
          <Spinner className="size-8" />
        </div>
      ) : null}
    </section>
  );
}
