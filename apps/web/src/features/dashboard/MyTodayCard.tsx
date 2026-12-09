import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { QTY_ACTIONS } from '@stockcounter/shared';
import { auditApi, auditKeys } from '../activity/api';
import { startOfToday } from '../activity/dateRange';
import { useActivityStream } from '../activity/stream';
import { useAuth } from '../auth/AuthContext';
import { useFormatters } from '../products/kit/format';
import { ErrorBlock } from '../products/kit/states';

const PAGE = 200;
const MAX_PAGES = 10;
/** Re-read at most this often when the user's own events arrive (a fast counter can make several per second). */
const REFRESH_MS = 3000;

export interface TodayStats {
  scans: number;
  operations: number;
  unitsAdded: number;
  unitsRemoved: number;
  /** True when there were more than MAX_PAGES × PAGE quantity operations: the unit totals are then a lower bound. */
  truncated: boolean;
}

/**
 * Today's numbers of one user, from the audit API (admin only), with the business day starting at local midnight in Asia/Jerusalem.
 * Scans = BARCODE_SCAN events; units added/removed = the positive/negative `qtyDelta` of the QTY_* events.
 */
export async function fetchTodayStats(userId: string, now: Date, signal?: AbortSignal): Promise<TodayStats> {
  const from = startOfToday(now).toISOString();
  // Counting done in a session that was moved to the trash is not part of the dashboard.
  const base = { userId, from, hideDeletedSessions: true } as const;
  const scans = await auditApi.list({ ...base, action: 'BARCODE_SCAN', pageSize: 1 }, signal);
  const stats: TodayStats = { scans: scans.total, operations: 0, unitsAdded: 0, unitsRemoved: 0, truncated: false };
  for (let page = 1; ; page++) {
    const res = await auditApi.list({ ...base, action: QTY_ACTIONS.join(','), page, pageSize: PAGE }, signal);
    for (const event of res.items) {
      stats.operations += 1;
      const delta = event.qtyDelta ?? 0;
      if (delta > 0) stats.unitsAdded += delta;
      else stats.unitsRemoved += -delta;
    }
    if (stats.operations >= res.total || res.items.length < PAGE) break;
    if (page >= MAX_PAGES) {
      stats.truncated = true;
      break;
    }
  }
  return stats;
}

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
      <dt className="text-sm text-slate-500 dark:text-slate-400">{label}</dt>
      <dd className="ltr-isolate mt-1 text-3xl font-extrabold tabular">{value}</dd>
      {hint ? <dd className="mt-1 text-xs text-slate-500 dark:text-slate-400">{hint}</dd> : null}
    </div>
  );
}

/** "Your activity today": scans, quantity operations and units added by the signed-in user. Administrators only (the audit API is admin-only). */
export function MyTodayCard() {
  const { t } = useTranslation('dashboard');
  const fmt = useFormatters();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const userId = user?.id ?? '';
  const enabled = user?.role === 'ADMIN';
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const query = useQuery({
    queryKey: auditKeys.today(userId),
    queryFn: ({ signal }) => fetchTodayStats(userId, new Date(), signal),
    enabled,
  });

  // Only the user's OWN events change these numbers; re-read from the server (never count on the client).
  useActivityStream(
    (event) => {
      if (event.userId !== userId || timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = undefined;
        void queryClient.invalidateQueries({ queryKey: auditKeys.today(userId) });
      }, REFRESH_MS);
    },
    { enabled, onReconnect: () => void queryClient.invalidateQueries({ queryKey: auditKeys.today(userId) }) },
  );

  if (!enabled) return null;
  const stats = query.data;

  return (
    <section aria-labelledby="my-today" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
      <h2 id="my-today" className="text-lg font-bold">
        {t('today.title')}
      </h2>
      {query.isError && !stats ? (
        <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <dl className="grid grid-cols-3 gap-3" aria-busy={query.isPending}>
          <Tile label={t('today.scans')} value={stats ? fmt.number(stats.scans) : '…'} />
          <Tile label={t('today.operations')} value={stats ? fmt.number(stats.operations) : '…'} />
          <Tile
            label={t('today.unitsAdded')}
            value={stats ? fmt.number(stats.unitsAdded) : '…'}
            {...(stats?.truncated ? { hint: t('today.atLeast') } : {})}
          />
        </dl>
      )}
    </section>
  );
}
