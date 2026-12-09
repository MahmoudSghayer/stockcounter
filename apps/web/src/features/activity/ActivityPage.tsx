import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import type { ActivityEventDto, AuditEventDto, AuditListResponse } from '@stockcounter/shared';
import { cn } from '../../components/ui/cn';
import { useAuth } from '../auth/AuthContext';
import { useFormatters } from '../products/kit/format';
import { Pagination } from '../products/kit/Pagination';
import { EmptyBlock, ErrorBlock, LoadingBlock } from '../products/kit/states';
import { auditKeys, useAuditList, useUserOptions } from './api';
import { ActivityFilters } from './ActivityFilters';
import { ActivityList } from './ActivityList';
import { EventDrawer } from './EventDrawer';
import { ACTIVITY_PAGE_SIZE, DEFAULT_ACTIVITY_FILTERS, buildAuditParams, eventMatches } from './filters';
import type { ActivityFilters as Filters } from './filters';
import { useActivityStream } from './stream';
import { useFreshIds } from './useFreshIds';

/** How long a just-arrived event stays highlighted, and how long to wait before re-reading the page from the server. */
const FRESH_MS = 8000;
const RECONCILE_MS = 3000;

function initialFilters(params: URLSearchParams): Filters {
  const productId = params.get('productId') ?? '';
  const countSessionId = params.get('session') ?? '';
  return {
    ...DEFAULT_ACTIVITY_FILTERS,
    barcode: params.get('barcode') ?? '',
    productId,
    countSessionId,
    // Linked from a product or a session: show its history, not only today's.
    preset: productId || countSessionId ? 'last30' : 'today',
  };
}

function ActivityLog() {
  const { t } = useTranslation('activity');
  const fmt = useFormatters();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [filters, setFilters] = useState<Filters>(() => initialFilters(searchParams));
  const { fresh: freshIds, mark: markFresh } = useFreshIds(FRESH_MS);
  const reconcileTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const params = useMemo(() => buildAuditParams(filters, new Date()), [filters]);
  const list = useAuditList(params);
  const users = useUserOptions(true);
  const eventId = searchParams.get('event');

  useEffect(() => () => clearTimeout(reconcileTimer.current), []);

  // Live prepend: a matching event is shown on page 1 at once; the page is re-read from the server shortly after.
  useActivityStream(
    (event: ActivityEventDto) => {
      if (filters.page !== 1 || !eventMatches(event, params)) return;
      const row: AuditEventDto = { ...event, authSessionId: null, deviceId: null, ip: null, meta: null };
      queryClient.setQueryData<AuditListResponse>(auditKeys.list(params), (old) => {
        if (!old || old.items.some((item) => item.id === row.id)) return old;
        return { ...old, items: [row, ...old.items].slice(0, old.pageSize), total: old.total + 1 };
      });
      markFresh(row.id);
      clearTimeout(reconcileTimer.current);
      reconcileTimer.current = setTimeout(() => void queryClient.invalidateQueries({ queryKey: auditKeys.list(params) }), RECONCILE_MS);
    },
    { onReconnect: () => void queryClient.invalidateQueries({ queryKey: ['inventory-ui'] }) },
  );

  const change = (patch: Partial<Filters>) => setFilters((previous) => ({ ...previous, ...patch, page: patch.page ?? 1 }));

  const openEvent = (id: string) =>
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.set('event', id);
        return next;
      },
      { replace: eventId !== null },
    );
  const closeEvent = () =>
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        next.delete('event');
        return next;
      },
      { replace: true },
    );

  const items = list.data?.items ?? [];
  const total = list.data?.total ?? 0;
  const preview = items.find((item) => item.id === eventId);

  return (
    <section className="mx-auto max-w-6xl space-y-5 px-4 py-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        <p className="text-slate-600 dark:text-slate-300">{t('description')}</p>
      </header>

      <ActivityFilters filters={filters} users={users.data} onChange={change} />

      {list.isPending ? (
        <LoadingBlock />
      ) : list.isError ? (
        <ErrorBlock error={list.error} onRetry={() => void list.refetch()} />
      ) : items.length === 0 ? (
        <EmptyBlock title={t('empty.title')} description={t('empty.description')} />
      ) : (
        <div className={cn('space-y-4', list.isPlaceholderData && 'opacity-60')} aria-busy={list.isPlaceholderData}>
          <p className="text-sm text-slate-600 dark:text-slate-300" aria-live="polite">
            {t('results.total', { count: total, formatted: fmt.number(total) })}
          </p>
          <ActivityList events={items} freshIds={freshIds} onOpen={(event) => openEvent(event.id)} />
          <Pagination page={filters.page} pageSize={ACTIVITY_PAGE_SIZE} total={total} onPage={(page) => change({ page })} disabled={list.isPlaceholderData} />
        </div>
      )}

      <EventDrawer eventId={eventId} preview={preview} onClose={closeEvent} onOpenEvent={openEvent} />
    </section>
  );
}

/** The activity log reads `/api/audit`, which only administrators may call. */
export default function ActivityPage() {
  const { t } = useTranslation('common');
  const { user } = useAuth();
  if (user?.role !== 'ADMIN') {
    return (
      <section className="mx-auto max-w-xl px-4 py-16 text-center">
        <h1 className="text-2xl font-bold">{t('forbidden.title')}</h1>
        <p className="mt-2 text-slate-600 dark:text-slate-300">{t('forbidden.description')}</p>
      </section>
    );
  }
  return <ActivityLog />;
}
