import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActivityEventDto } from '@stockcounter/shared';
import { auditApi, auditKeys } from '../activity/api';
import { EventLine } from '../activity/EventLine';
import { useActivityStream } from '../activity/stream';
import { useFreshIds } from '../activity/useFreshIds';
import { useAuth } from '../auth/AuthContext';
import { EmptyBlock, ErrorBlock, LoadingBlock } from '../products/kit/states';

const FEED_SIZE = 12;

function mergeEvents(live: ActivityEventDto[], loaded: ActivityEventDto[]): ActivityEventDto[] {
  const seen = new Set<string>();
  const merged: ActivityEventDto[] = [];
  for (const event of [...live, ...loaded]) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    merged.push(event);
  }
  // Newest first; the id breaks ties the same way the server does.
  merged.sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1));
  return merged.slice(0, FEED_SIZE);
}

/**
 * The latest events of the active session. Administrators get the last events from the audit API first; every user
 * then sees new events appear at the top the moment they happen (socket `activity:new`, sanitized by the server).
 */
export function RecentActivityFeed({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('dashboard');
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const isAdmin = user?.role === 'ADMIN';
  const [live, setLive] = useState<ActivityEventDto[]>([]);
  const { fresh, mark } = useFreshIds();

  const query = useQuery({
    queryKey: auditKeys.recent(sessionId),
    queryFn: ({ signal }) => auditApi.list({ countSessionId: sessionId, pageSize: FEED_SIZE, order: 'desc' }, signal),
    enabled: isAdmin,
  });

  useActivityStream(
    (event) => {
      if (event.countSessionId !== sessionId) return;
      setLive((previous) => [event, ...previous.filter((item) => item.id !== event.id)].slice(0, FEED_SIZE));
      mark(event.id);
    },
    {
      // Events may have been missed while the connection was down: start from the server's list again.
      onReconnect: () => {
        setLive([]);
        void queryClient.invalidateQueries({ queryKey: auditKeys.recent(sessionId) });
      },
    },
  );

  const events = useMemo(() => mergeEvents(live, query.data?.items ?? []), [live, query.data]);

  return (
    <section aria-labelledby="recent-activity" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-center justify-between gap-3">
        <h2 id="recent-activity" className="flex items-center gap-2 text-lg font-bold">
          {t('feed.title')}
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
            <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
            {t('feed.live')}
          </span>
        </h2>
        {isAdmin ? (
          <Link to="/activity" className="inline-flex min-h-12 items-center text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300">
            {t('feed.all')}
          </Link>
        ) : null}
      </div>

      {isAdmin && query.isPending && events.length === 0 ? (
        <LoadingBlock className="py-6" />
      ) : isAdmin && query.isError && events.length === 0 ? (
        <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
      ) : events.length === 0 ? (
        <EmptyBlock title={t('feed.empty.title')} description={t('feed.empty.description')} className="p-5" />
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800" aria-live="polite">
          {events.map((event) => (
            <EventLine key={event.id} event={event} fresh={fresh.has(event.id)} {...(isAdmin ? { to: `/activity?event=${event.id}` } : {})} />
          ))}
        </ul>
      )}
    </section>
  );
}
