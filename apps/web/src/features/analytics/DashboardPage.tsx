import { useTranslation } from 'react-i18next';
import { useErrorMessage } from '../../api/useErrorMessage';
import { usePreferences } from '../../app/preferences';
import { Button } from '../../components/ui/Button';
import { Spinner } from '../../components/Spinner';
import { useCharts, useKpis, useUserComparison } from './api';
import { ChartsPanel } from './ChartsPanel';
import { ComparisonTable } from './ComparisonTable';
import { ExportButtons } from './ExportButtons';
import { FilterBar } from './FilterBar';
import { useAnalyticsFilter } from './filter';
import { KpiCards } from './KpiCards';

/**
 * Admin analytics (SPEC §11A, B, F, G): the shared filter, the KPI cards, the five charts, the user comparison table
 * and the Excel exports. One filter in the URL feeds all of it, so every number and chart follows the same selection.
 */
export default function DashboardPage() {
  const { t } = useTranslation('analytics');
  const { locale } = usePreferences();
  const errorMessage = useErrorMessage();
  const state = useAnalyticsFilter();
  const kpis = useKpis(state.query);
  const charts = useCharts(state.query);
  const comparison = useUserComparison(state.query);
  const failed = [kpis, charts, comparison].find((q) => q.isError);
  const timezone = kpis.data?.range.timezone ?? 'Asia/Jerusalem';

  return (
    <section className="mx-auto max-w-7xl space-y-5 px-4 py-6">
      <header>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-50">{t('title')}</h1>
        <p className="mt-1 text-slate-600 dark:text-slate-300">{t('description')}</p>
      </header>

      <FilterBar state={state} />

      {failed?.error ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-300 bg-red-50 p-4 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
          <span>{errorMessage(failed.error)}</span>
          <Button variant="secondary" onClick={() => void Promise.all([kpis.refetch(), charts.refetch(), comparison.refetch()])}>
            {t('retry')}
          </Button>
        </div>
      ) : null}

      {kpis.data ? (
        <KpiCards data={kpis.data} locale={locale} />
      ) : kpis.isPending ? (
        <div className="flex justify-center py-6">
          <Spinner />
        </div>
      ) : null}

      {charts.data ? <ChartsPanel charts={charts.data.charts} variant="global" locale={locale} /> : null}

      <section aria-labelledby="comparison-title" className="space-y-3">
        <div>
          <h2 id="comparison-title" className="text-lg font-bold text-slate-900 dark:text-slate-50">
            {t('table.title')}
          </h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t('table.hint')}</p>
        </div>
        <ComparisonTable rows={comparison.data?.rows ?? []} locale={locale} timezone={timezone} loading={comparison.isPending} search={state.search()} />
      </section>

      <section aria-labelledby="export-title" className="space-y-2">
        <h2 id="export-title" className="text-lg font-bold text-slate-900 dark:text-slate-50">
          {t('export.title')}
        </h2>
        <p className="text-sm text-slate-500 dark:text-slate-400">{t('export.hint')}</p>
        <ExportButtons reports={['user-comparison', 'audit-log', 'daily-scans', 'inventory-summary']} query={state.query} lang={locale} />
      </section>
    </section>
  );
}
