import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { liveWorkerStatus } from '@stockcounter/shared';
import { useErrorMessage } from '../../api/useErrorMessage';
import { usePreferences } from '../../app/preferences';
import { Spinner } from '../../components/Spinner';
import { Button } from '../../components/ui/Button';
import { cn } from '../../components/ui/cn';
import { subscribeProductEvents } from '../../realtime/socket';
import { useActivityStream } from '../activity/stream';
import { formatDateTime, formatNumber } from '../analytics/format';
import { useLive } from './api';
import { useThrottledCallback } from './throttle';
import { WorkerCard } from './WorkerCard';

/** Live updates arrive as `activity:new`; a burst of scans is ONE refetch per this many milliseconds. */
export const LIVE_REFETCH_THROTTLE_MS = 3_000;
/** How often the clock of the page ticks (elapsed time, "X min ago", active/idle between refetches). */
const TICK_MS = 5_000;

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** `H:MM` from seconds. */
function formatElapsed(totalSeconds: number): string {
  const minutes = Math.floor(Math.max(0, totalSeconds) / 60);
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

function Kpi({ id, label, value, hint, big, title }: { id: string; label: string; value: string; hint?: string | undefined; big: boolean; title?: string | undefined }) {
  return (
    <div
      data-testid={`kpi-${id}`}
      title={title}
      className={cn('rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900', big && 'p-6')}
    >
      <dt className={cn('font-medium text-slate-500 dark:text-slate-400', big ? 'text-xl' : 'text-sm')}>{label}</dt>
      <dd className={cn('mt-1 font-bold tabular-nums text-slate-900 dark:text-slate-50', big ? 'text-7xl' : 'text-3xl')}>
        <span className="ltr-isolate">{value}</span>
      </dd>
      {hint ? <p className={cn('mt-0.5 text-slate-500 dark:text-slate-400', big ? 'text-lg' : 'text-xs')}>{hint}</p> : null}
    </div>
  );
}

/**
 * The count-day dashboard (admins only): the ACTIVE inventory session, live. KPIs on top, one card per worker below.
 * Everything comes from `GET /api/analytics/live` (audit events). The socket's `activity:new` only TRIGGERS a throttled
 * refetch (at most one per 3 s); the numbers themselves are never patched on the client. "Big screen" is a fullscreen
 * mode with large type for a laptop or a TV.
 */
export default function LivePage() {
  const { t } = useTranslation('live');
  const { locale } = usePreferences();
  const errorMessage = useErrorMessage();
  const live = useLive();
  const nowMs = useNow(TICK_MS);
  const rootRef = useRef<HTMLDivElement>(null);
  const [big, setBig] = useState(false);

  const { refetch } = live;
  const refresh = useThrottledCallback(() => void refetch(), LIVE_REFETCH_THROTTLE_MS);
  const sessionId = live.data?.session?.id ?? null;
  const sessionRef = useRef<string | null>(sessionId);
  useEffect(() => {
    sessionRef.current = sessionId;
  });

  // Events of this session (or any event while there is no session to compare with) trigger a refetch.
  useActivityStream(
    (event) => {
      if (sessionRef.current === null || event.countSessionId === sessionRef.current) refresh();
    },
    { onReconnect: refresh },
  );
  // A session opened, completed or trashed changes what this page shows.
  useEffect(() => subscribeProductEvents(() => undefined, refresh), [refresh]);

  const enterBig = useCallback(() => {
    setBig(true);
    const element = rootRef.current;
    if (element && typeof element.requestFullscreen === 'function') {
      void element.requestFullscreen().catch(() => undefined);
    }
  }, []);
  const exitBig = useCallback(() => {
    setBig(false);
    if (typeof document.exitFullscreen === 'function' && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
  }, []);
  useEffect(() => {
    // Esc leaves the browser's fullscreen on its own: the big layout must follow.
    const onChange = () => {
      if (!document.fullscreenElement) setBig(false);
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const data = live.data;
  const session = data?.session ?? null;
  const n = (value: number) => formatNumber(value, locale);

  const workersActive = data ? data.workers.filter((w) => liveWorkerStatus(w.lastScanAt, nowMs) === 'active').length : 0;
  const elapsedSeconds = session
    ? Math.floor(((session.endedAt ? Date.parse(session.endedAt) : nowMs) - Date.parse(session.startedAt)) / 1000)
    : 0;

  return (
    <div
      ref={rootRef}
      data-testid="live-root"
      data-big={big ? 'true' : 'false'}
      className={cn(big ? 'fixed inset-0 z-[60] overflow-auto bg-slate-50 p-6 dark:bg-slate-950' : '')}
    >
      <section className={cn('mx-auto space-y-5', big ? 'max-w-[110rem]' : 'max-w-7xl px-4 py-6')}>
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className={cn('font-bold text-slate-900 dark:text-slate-50', big ? 'text-5xl' : 'text-2xl')}>{t('title')}</h1>
            {session ? (
              <p className={cn('mt-1 text-slate-600 dark:text-slate-300', big ? 'text-2xl' : 'text-base')} data-testid="session-line">
                {t('sessionName', { name: session.name })} · {t('startedAt', { time: formatDateTime(session.startedAt, locale, data?.timezone) })}
              </p>
            ) : (
              <p className="mt-1 text-slate-600 dark:text-slate-300">{t('description')}</p>
            )}
          </div>
          <Button variant="secondary" onClick={big ? exitBig : enterBig} aria-pressed={big}>
            {big ? t('bigScreen.exit') : t('bigScreen.enter')}
          </Button>
        </header>

        {live.isError && !data ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-300 bg-red-50 p-4 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
            <span>{errorMessage(live.error)}</span>
            <Button variant="secondary" onClick={() => void refetch()}>
              {t('retry')}
            </Button>
          </div>
        ) : null}

        {!data && live.isPending ? (
          <div className="flex items-center justify-center gap-3 py-16 text-slate-500" role="status">
            <Spinner className="size-6" />
            <span>{t('loading')}</span>
          </div>
        ) : null}

        {data && !session ? (
          <div data-testid="live-empty" className="rounded-2xl border border-dashed border-slate-300 p-10 text-center dark:border-slate-700">
            <h2 className={cn('font-semibold text-slate-900 dark:text-slate-50', big ? 'text-4xl' : 'text-xl')}>{t('empty.title')}</h2>
            <p className={cn('mt-2 text-slate-600 dark:text-slate-300', big ? 'text-2xl' : 'text-base')}>{t('empty.description')}</p>
          </div>
        ) : null}

        {data && session ? (
          <>
            <dl className={cn('grid grid-cols-2 gap-3 xl:grid-cols-5', big && 'gap-5')}>
              <Kpi id="lines" label={t('kpi.lines')} value={n(data.kpis.lines)} big={big} title={t('definitions.lines')} />
              <Kpi id="units" label={t('kpi.units')} value={n(data.kpis.units)} big={big} title={t('definitions.units')} />
              <Kpi id="workersActive" label={t('kpi.workersActive')} value={n(workersActive)} hint={t('kpi.workersActiveHint', { total: n(data.kpis.workersTotal) })} big={big} title={t('definitions.active')} />
              <Kpi id="scansRecent" label={t('kpi.scansRecent')} value={n(data.kpis.scansLast10Min)} hint={t('kpi.scansTotal', { count: data.kpis.scans })} big={big} />
              <Kpi id="elapsed" label={t('kpi.elapsed')} value={formatElapsed(elapsedSeconds)} hint={t('kpi.elapsedHint')} big={big} />
            </dl>

            <h2 className={cn('font-semibold text-slate-900 dark:text-slate-50', big ? 'text-3xl' : 'text-lg')}>{t('workers.title')}</h2>
            {data.workers.length === 0 ? (
              <p data-testid="no-workers" className="rounded-2xl border border-dashed border-slate-300 p-8 text-center text-slate-500 dark:border-slate-700 dark:text-slate-400">
                {t('workers.none')}
              </p>
            ) : (
              <div className={cn('grid gap-4', big ? 'grid-cols-1 gap-6 xl:grid-cols-2 2xl:grid-cols-3' : 'md:grid-cols-2 xl:grid-cols-3')} data-testid="workers">
                {data.workers.map((worker, index) => (
                  <WorkerCard key={worker.user.id} worker={worker} buckets={data.buckets} locale={locale} nowMs={nowMs} index={index} big={big} />
                ))}
              </div>
            )}
          </>
        ) : null}
      </section>
    </div>
  );
}
