import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { AnalyticsCharts, Locale } from '@stockcounter/shared';
import { useTheme } from '../../app/theme';
import { EChart } from './EChart';
import { actionItems, dailyScansOption, donutOption, heatmapOption, hourOfDayOption, scansPerUserOption, unitsStackedOption } from './chartOptions';
import type { ChartEnv } from './chartOptions';

function ChartCard({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <h3 className="text-base font-semibold text-slate-900 dark:text-slate-50">{title}</h3>
      {hint ? <p className="mb-2 text-xs text-slate-500 dark:text-slate-400">{hint}</p> : <div className="mb-2" />}
      {children}
    </section>
  );
}

/**
 * Every chart of the analytics screens. All of them are drawn from the SAME response, which the caller fetched with
 * the current filter, so they cannot disagree with each other or with the cards.
 *   global: scans per user (bar), daily scans (line), units added vs removed (stacked bar), action types (donut),
 *           weekday × hour (heatmap), scans per hour of the day (bar).
 *   user:   scans per day (line), scans per hour (bar), units per day (stacked bar), actions by category (donut),
 *           weekday × hour (heatmap).
 */
export function ChartsPanel({ charts, variant, locale }: { charts: AnalyticsCharts; variant: 'global' | 'user'; locale: Locale }) {
  const { t } = useTranslation('analytics');
  const { resolved } = useTheme();
  const env = useMemo<ChartEnv>(() => ({ dark: resolved === 'dark', rtl: locale === 'he', locale }), [resolved, locale]);

  const options = useMemo(() => {
    const labels = {
      scans: t('charts.scans'),
      actions: t('charts.actions'),
      added: t('charts.added'),
      removed: t('charts.removed'),
    };
    return {
      scansPerUser: scansPerUserOption(charts.scansPerUser, env, labels),
      daily: dailyScansOption(charts.daily, env, labels),
      units: unitsStackedOption(charts.daily, env, labels),
      donut: donutOption(
        variant === 'global'
          ? actionItems(charts.actions, (action) => t(`actions.${action}`))
          : charts.categories.map((c) => ({ name: t(`categories.${c.category}`), value: c.count })),
        env,
      ),
      heatmap: heatmapOption(charts.heatmap, env, labels),
      hours: hourOfDayOption(charts.hourOfDay, env, labels),
    };
  }, [charts, env, t, variant]);

  const empty = charts.actions.length === 0;
  if (empty) {
    return (
      <p className="rounded-2xl border border-dashed border-slate-300 p-8 text-center text-slate-500 dark:border-slate-700 dark:text-slate-400">
        {t('charts.empty')}
      </p>
    );
  }

  const totalScans = charts.daily.reduce((n, d) => n + d.scans, 0);
  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="charts">
      {variant === 'global' ? (
        <ChartCard title={t('charts.scansPerUser')}>
          <EChart option={options.scansPerUser} height={Math.max(220, charts.scansPerUser.length * 38 + 24)} ariaLabel={t('charts.scansPerUser')} />
        </ChartCard>
      ) : null}
      <ChartCard title={variant === 'global' ? t('charts.dailyScans') : t('charts.scansPerDay')} hint={t('charts.dailyHint', { count: totalScans })}>
        <EChart option={options.daily} ariaLabel={t('charts.dailyScans')} />
      </ChartCard>
      <ChartCard title={t('charts.unitsAddedRemoved')} hint={t('charts.unitsHint')}>
        <EChart option={options.units} ariaLabel={t('charts.unitsAddedRemoved')} />
      </ChartCard>
      <ChartCard title={variant === 'global' ? t('charts.actionTypes') : t('charts.actionsByCategory')}>
        <EChart option={options.donut} height={300} ariaLabel={t('charts.actionTypes')} />
      </ChartCard>
      <ChartCard title={t('charts.heatmap')} hint={t('charts.heatmapHint')}>
        <EChart option={options.heatmap} height={300} ariaLabel={t('charts.heatmap')} />
      </ChartCard>
      <ChartCard title={t('charts.scansPerHour')} hint={t('charts.scansPerHourHint')}>
        <EChart option={options.hours} ariaLabel={t('charts.scansPerHour')} />
      </ChartCard>
    </div>
  );
}
