import { useTranslation } from 'react-i18next';
import type { ReferenceSourceDto, StoredReferenceSource } from '@stockcounter/shared';
import { Button } from '../../components/ui/Button';
import { cn } from '../../components/ui/cn';
import { Switch } from './Switch';

type StatusKey = 'OK' | 'ERROR' | 'RUNNING' | 'QUEUED' | 'NEVER' | 'NOT_CONFIGURED';

export function sourceStatus(source: ReferenceSourceDto): StatusKey {
  if (source.progress) return source.progress.phase === 'QUEUED' ? 'QUEUED' : 'RUNNING';
  if (!source.configured) return 'NOT_CONFIGURED';
  if (source.lastSyncStatus === 'OK') return 'OK';
  if (source.lastSyncStatus === 'ERROR') return 'ERROR';
  if (source.lastSyncStatus === 'RUNNING') return 'RUNNING';
  return 'NEVER';
}

const BADGE: Record<StatusKey, string> = {
  OK: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  ERROR: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
  RUNNING: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300',
  QUEUED: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
  NEVER: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  NOT_CONFIGURED: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
};

export function useFormatDateTime() {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage === 'en' ? 'en-IL' : 'he-IL';
  return (iso: string): string => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  };
}

/** One stored source: switch, status, counts, progress while it runs, "Update now". */
export function SourceCard({
  source,
  onToggle,
  onSync,
  syncPending,
  togglePending,
}: {
  source: ReferenceSourceDto;
  onToggle: (id: StoredReferenceSource, enabled: boolean) => void;
  onSync: (id: StoredReferenceSource) => void;
  syncPending: boolean;
  togglePending: boolean;
}) {
  const { t } = useTranslation('reference-data');
  const formatDateTime = useFormatDateTime();
  const status = sourceStatus(source);
  const running = source.progress !== null;
  const progress = source.progress;
  const percent =
    progress && progress.total !== null && progress.total > 0
      ? Math.min(100, Math.round((progress.processed / progress.total) * 100))
      : null;
  const canSync = source.enabled && source.configured && !running && !syncPending;

  return (
    <li
      className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-slate-900"
      data-testid={`source-${source.id}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-50">{t(`sources.${source.id}.name`)}</h3>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{t(`sources.${source.id}.description`)}</p>
        </div>
        <Switch
          checked={source.enabled}
          onChange={(next) => onToggle(source.id, next)}
          label={`${t('sources.enabled')}: ${t(`sources.${source.id}.name`)}`}
          disabled={togglePending}
        />
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
        <div>
          <dt className="text-slate-500 dark:text-slate-400">{t('sources.items')}</dt>
          <dd className="ltr-isolate font-semibold text-slate-900 dark:text-slate-100">{source.itemCount.toLocaleString()}</dd>
        </div>
        <div>
          <dt className="text-slate-500 dark:text-slate-400">{t('sources.lastSync')}</dt>
          <dd className="font-semibold text-slate-900 dark:text-slate-100">
            {source.lastSyncAt ? formatDateTime(source.lastSyncAt) : t('sources.never')}
          </dd>
        </div>
      </dl>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className={cn('inline-flex items-center rounded-full px-3 py-1 text-sm font-medium', BADGE[status])} data-testid={`status-${source.id}`}>
          {t(`sources.status.${status}`)}
        </span>
        {progress ? (
          <span className="text-sm text-slate-600 dark:text-slate-300">
            {t(`sources.phase.${progress.phase}`)}
            {progress.message ? <span className="ltr-isolate"> · {progress.message}</span> : null}
            {progress.imported > 0 ? ` · ${t('sources.written', { count: progress.imported })}` : ''}
          </span>
        ) : null}
      </div>

      {running && progress?.phase !== 'QUEUED' ? (
        <div
          className="mt-3 h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          {...(percent !== null ? { 'aria-valuenow': percent } : {})}
        >
          <div
            className={cn('h-full rounded-full bg-indigo-600', percent === null && 'w-1/3 animate-pulse')}
            style={percent !== null ? { width: `${percent}%` } : undefined}
          />
        </div>
      ) : null}

      {source.lastError ? (
        <p role="alert" className="mt-3 rounded-xl bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
          <span className="font-semibold">{t('sources.lastError')}: </span>
          {source.lastError}
        </p>
      ) : null}

      {source.meta !== null && source.meta !== undefined ? (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer text-slate-600 dark:text-slate-300">{t('sources.details')}</summary>
          <pre className="ltr-isolate mt-2 max-h-48 overflow-auto rounded-xl bg-slate-100 p-3 text-xs text-slate-800 dark:bg-slate-800 dark:text-slate-200" dir="ltr">
            {JSON.stringify(source.meta, null, 2)}
          </pre>
        </details>
      ) : null}

      <div className="mt-4">
        <Button variant="secondary" fullWidth onClick={() => onSync(source.id)} disabled={!canSync} loading={running || syncPending}>
          {running ? t('updating') : t('updateNow')}
        </Button>
      </div>
    </li>
  );
}
