import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { liveWorkerStatus } from '@stockcounter/shared';
import type { LiveBucket, LiveWorker, Locale } from '@stockcounter/shared';
import { useTheme } from '../../app/theme';
import { cn } from '../../components/ui/cn';
import { EChart } from '../analytics/EChart';
import type { ChartEnv } from '../analytics/chartOptions';
import { formatNumber } from '../analytics/format';
import { workerScansOption } from './liveChart';

interface WorkerCardProps {
  worker: LiveWorker;
  buckets: LiveBucket[];
  locale: Locale;
  /** The page's clock (ticks every few seconds), so "X min ago" and active/idle stay right between refetches. */
  nowMs: number;
  /** Position in the list: picks the chart colour. */
  index: number;
  big: boolean;
}

/** "Last scan 4 min ago" / "just now" / "has not scanned yet". */
function lastScanText(t: ReturnType<typeof useTranslation<'live'>>['t'], lastScanAt: string | null, nowMs: number): string {
  if (!lastScanAt) return t('worker.noScans');
  const minutes = Math.floor(Math.max(0, nowMs - Date.parse(lastScanAt)) / 60_000);
  return minutes < 1 ? t('worker.lastScanNow') : t('worker.lastScan', { minutes });
}

function Stat({ id, label, value, big, title }: { id: string; label: string; value: string; big: boolean; title?: string | undefined }) {
  return (
    <div data-testid={`stat-${id}`} title={title}>
      <dt className={cn('text-slate-500 dark:text-slate-400', big ? 'text-base' : 'text-xs')}>{label}</dt>
      <dd className={cn('font-bold tabular-nums text-slate-900 dark:text-slate-50', big ? 'text-4xl' : 'text-xl')}>
        <span className="ltr-isolate">{value}</span>
      </dd>
    </div>
  );
}

/** One worker: status, last scan, lines / units / pace, the scans-per-10-minutes chart and the last three products. */
export function WorkerCard({ worker, buckets, locale, nowMs, index, big }: WorkerCardProps) {
  const { t } = useTranslation('live');
  const { resolved } = useTheme();
  const status = liveWorkerStatus(worker.lastScanAt, nowMs);
  const active = status === 'active';
  const n = (value: number | null, digits = 0) => formatNumber(value, locale, digits);
  const env = useMemo<ChartEnv>(() => ({ dark: resolved === 'dark', rtl: locale === 'he', locale }), [resolved, locale]);
  const option = useMemo(
    () => workerScansOption(worker.series, buckets, env, { name: t('worker.chartSeries'), colorIndex: index, big }),
    [worker.series, buckets, env, t, index, big],
  );

  return (
    <article
      data-testid={`worker-${worker.user.username}`}
      data-status={status}
      className={cn(
        'flex flex-col gap-3 rounded-2xl border bg-white p-4 dark:bg-slate-900',
        active ? 'border-emerald-300 dark:border-emerald-800' : 'border-slate-200 dark:border-slate-800',
        big && 'gap-5 p-6',
      )}
    >
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className={cn('truncate font-semibold text-slate-900 dark:text-slate-50', big ? 'text-3xl' : 'text-lg')}>{worker.user.displayName}</h3>
          <p className={cn('text-slate-500 dark:text-slate-400', big ? 'text-xl' : 'text-sm')} data-testid="last-scan">
            {lastScanText(t, worker.lastScanAt, nowMs)}
          </p>
        </div>
        <span
          data-testid="status"
          title={t('definitions.active')}
          className={cn(
            'inline-flex shrink-0 items-center gap-2 rounded-full px-3 py-1 font-semibold',
            big ? 'text-xl' : 'text-sm',
            active
              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
              : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300',
          )}
        >
          <span aria-hidden="true" className={cn('inline-block rounded-full', big ? 'size-3' : 'size-2', active ? 'bg-emerald-500' : 'bg-slate-400')} />
          {active ? t('worker.active') : t('worker.idle')}
        </span>
      </header>

      <dl className="grid grid-cols-3 gap-3">
        <Stat id="lines" label={t('worker.lines')} value={n(worker.lines)} big={big} title={t('definitions.lines')} />
        <Stat id="units" label={t('worker.units')} value={n(worker.units)} big={big} title={t('definitions.units')} />
        <Stat id="scans" label={t('worker.scans')} value={n(worker.scans)} big={big} />
        <Stat id="perHourSession" label={t('worker.perHourSession')} value={n(worker.scansPerHourSession, 1)} big={big} title={t('definitions.perHourSession')} />
        <Stat id="perHourLast30" label={t('worker.perHourLast30')} value={n(worker.scansPerHourLast30, 1)} big={big} />
      </dl>

      <div>
        <p className={cn('mb-1 text-slate-500 dark:text-slate-400', big ? 'text-base' : 'text-xs')}>{t('worker.chart')}</p>
        <EChart option={option} height={big ? 170 : 110} ariaLabel={`${worker.user.displayName}: ${t('worker.chart')}`} />
      </div>

      <div>
        <p className={cn('mb-1 font-medium text-slate-600 dark:text-slate-300', big ? 'text-lg' : 'text-sm')}>{t('worker.lastProducts')}</p>
        {worker.lastProducts.length === 0 ? (
          <p className={cn('text-slate-500 dark:text-slate-400', big ? 'text-lg' : 'text-sm')}>{t('worker.noProducts')}</p>
        ) : (
          <ol className="space-y-1" data-testid="last-products">
            {worker.lastProducts.map((product) => (
              <li key={product.productId} className={cn('flex items-baseline justify-between gap-3', big ? 'text-xl' : 'text-sm')}>
                <span className="truncate text-slate-900 dark:text-slate-100">{product.name}</span>
                <span className="ltr-isolate shrink-0 tabular-nums text-slate-500 dark:text-slate-400">{product.barcode}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </article>
  );
}
