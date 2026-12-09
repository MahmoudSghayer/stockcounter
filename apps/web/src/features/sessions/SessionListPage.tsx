import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { COUNT_SESSION_STATUSES } from '@stockcounter/shared';
import type { CountSessionDto, CountSessionStatus } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { cn } from '../../components/ui/cn';
import { useFormatters } from '../products/kit/format';
import { Pagination } from '../products/kit/Pagination';
import { EmptyBlock, ErrorBlock, LoadingBlock, Notice } from '../products/kit/states';
import { useClientOp } from '../products/kit/useClientOp';
import { useIsAdmin } from '../products/kit/useIsAdmin';
import { useSessionsList, useTrashSession } from './api';
import { CreateSessionSheet } from './CreateSessionSheet';
import { DeleteSessionSheet } from './DeleteSessionSheet';
import { StatusBadge, useStatusLabel } from './StatusBadge';

const PAGE_SIZE = 20;

export function SessionTotals({ session }: { session: CountSessionDto }) {
  const { t } = useTranslation('sessions');
  const fmt = useFormatters();
  const tiles = [
    { key: 'products', value: fmt.number(session.totals.productCount) },
    { key: 'units', value: fmt.number(session.totals.unitCount) },
    { key: 'value', value: fmt.money(session.totals.valueAgorot) },
  ] as const;
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {tiles.map((tile) => (
        // On a phone the value ("₪12,345.00") gets a full row so it never spills into its neighbour.
        <div key={tile.key} className={cn('rounded-xl bg-slate-50 px-3 py-2 dark:bg-slate-800/60', tile.key === 'value' && 'col-span-2 sm:col-span-1')}>
          <dt className="text-xs text-slate-500 dark:text-slate-400">{t(`totals.${tile.key}`)}</dt>
          <dd className="ltr-isolate mt-0.5 text-lg font-bold tabular">{tile.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SessionCard({ session, onDelete }: { session: CountSessionDto; onDelete?: (() => void) | undefined }) {
  const { t } = useTranslation('sessions');
  const fmt = useFormatters();
  return (
    <li>
      <Link
        to={`/sessions/${session.id}`}
        className={cn(
          'block space-y-3 rounded-2xl border bg-white p-4 transition-colors hover:bg-slate-50 dark:bg-slate-900 dark:hover:bg-slate-800/70',
          session.status === 'ACTIVE' ? 'border-emerald-300 dark:border-emerald-800' : 'border-slate-200 dark:border-slate-800',
        )}
      >
        <span className="flex items-start justify-between gap-3">
          <span className="min-w-0">
            <span className="block truncate text-lg font-semibold">{session.name}</span>
            <span className="block text-sm text-slate-500 dark:text-slate-400">
              {t('list.startedBy', { name: session.createdByName ?? '—', date: fmt.date(session.startedAt) })}
            </span>
          </span>
          <StatusBadge status={session.status} />
        </span>
        <SessionTotals session={session} />
      </Link>
      {onDelete ? (
        // Outside the link: a button cannot live inside one.
        <div className="mt-1 flex justify-end">
          <Button variant="ghost" onClick={onDelete} aria-label={t('delete.actionFor', { name: session.name })} className="text-red-700 dark:text-red-300">
            {t('delete.action')}
          </Button>
        </div>
      ) : null}
    </li>
  );
}

/** A session in the trash: not a link (its pages are gone until it is restored). */
function TrashCard({ session, onRestore, busy, disabled }: { session: CountSessionDto; onRestore: () => void; busy: boolean; disabled: boolean }) {
  const { t } = useTranslation('sessions');
  const fmt = useFormatters();
  return (
    <li className="space-y-3 rounded-2xl border border-dashed border-slate-300 bg-white p-4 dark:border-slate-700 dark:bg-slate-900">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-lg font-semibold">{session.name}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {t('trash.deletedBy', { name: session.deletedByName ?? '—', date: session.deletedAt ? fmt.dateTime(session.deletedAt) : '—' })}
          </p>
        </div>
        <StatusBadge status={session.status} />
      </div>
      <SessionTotals session={session} />
      <Button variant="secondary" onClick={onRestore} loading={busy} disabled={disabled} aria-label={t('trash.restoreFor', { name: session.name })}>
        {t('trash.restore')}
      </Button>
    </li>
  );
}

type Filter = CountSessionStatus | '' | 'TRASH';

/** `/sessions`: every inventory session with its status and totals; start a new one here. Administrators also get the trash. */
export default function SessionListPage() {
  const { t } = useTranslation('sessions');
  const statusLabel = useStatusLabel();
  const errorMessage = useErrorMessage();
  const isAdmin = useIsAdmin();
  const [searchParams, setSearchParams] = useSearchParams();
  const [filter, setFilter] = useState<Filter>('');
  const [page, setPage] = useState(1);
  const trash = isAdmin && filter === 'TRASH';
  const status = filter === 'TRASH' ? '' : filter;
  const list = useSessionsList({ ...(trash ? { deleted: 1 as const } : status ? { status } : {}), page, pageSize: PAGE_SIZE });
  const [deleting, setDeleting] = useState<CountSessionDto | null>(null);
  const restore = useTrashSession();
  const restoreOp = useClientOp();
  const [restored, setRestored] = useState<string | null>(null);
  // Only administrators start sessions: a worker who follows a "?new=1" link just sees the list.
  const createOpen = isAdmin && searchParams.get('new') === '1';

  const restoreSession = async (session: CountSessionDto): Promise<void> => {
    setRestored(null);
    try {
      await restore.mutateAsync({ id: session.id, kind: 'restore', clientOpId: restoreOp.idFor(`${session.id}:${session.deletedAt ?? ''}`) });
      restoreOp.settle();
      setRestored(session.name);
    } catch (err) {
      if (!isApiError(err, 'NETWORK')) restoreOp.settle();
    }
  };

  const setCreateOpen = (open: boolean) =>
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (open) next.set('new', '1');
        else next.delete('new');
        return next;
      },
      { replace: true },
    );

  const items = list.data?.items ?? [];
  // While the next list loads, the previous one is kept; one of the other kind (trash / normal) must not be shown.
  const otherKind = list.isPlaceholderData && items.every((session) => Boolean(session.deletedAt) !== trash);
  const filters: Filter[] = ['', ...COUNT_SESSION_STATUSES, ...(isAdmin ? (['TRASH'] as const) : [])];
  // The last session of a later page was deleted or restored: step back instead of showing an empty page.
  if (page > 1 && list.data && !list.isPlaceholderData && items.length === 0) setPage(page - 1);

  return (
    <section className="mx-auto max-w-4xl space-y-5 px-4 py-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold">{t('title')}</h1>
          <p className="text-slate-600 dark:text-slate-300">{t('description')}</p>
        </div>
        {isAdmin ? (
          <Button size="lg" onClick={() => setCreateOpen(true)}>
            <Icon name="plus" className="size-5" />
            {t('list.new')}
          </Button>
        ) : null}
      </header>

      {!isAdmin ? <Notice tone="info">{t('adminOnly.manage')}</Notice> : null}

      <div role="group" aria-label={t('list.filterLabel')} className="flex flex-wrap gap-2">
        {filters.map((value) => (
          <button
            key={value || 'all'}
            type="button"
            aria-pressed={filter === value}
            onClick={() => {
              setFilter(value);
              setPage(1);
              setRestored(null);
              restore.reset();
            }}
            className={cn(
              'min-h-12 rounded-full px-4 text-base font-semibold transition-colors',
              filter === value
                ? 'bg-indigo-600 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700',
            )}
          >
            {value === 'TRASH' ? t('trash.filter') : value ? statusLabel(value) : t('list.all')}
          </button>
        ))}
      </div>

      {trash ? <Notice tone="info">{t('trash.hint')}</Notice> : null}
      {trash && restored ? (
        <Notice tone="success" role="status">
          {t('trash.restored', { name: restored })}
        </Notice>
      ) : null}
      {trash && restore.isError ? (
        <Notice tone="danger" role="alert">
          {errorMessage(restore.error)}
        </Notice>
      ) : null}

      {list.isPending || otherKind ? (
        <LoadingBlock />
      ) : list.isError ? (
        <ErrorBlock error={list.error} onRetry={() => void list.refetch()} />
      ) : items.length === 0 ? (
        trash ? (
          <EmptyBlock title={t('trash.empty.title')} description={t('trash.empty.description')} />
        ) : (
          <EmptyBlock
            title={status ? t('list.noneWithStatus.title') : t('list.empty.title')}
            description={status ? t('list.noneWithStatus.description') : isAdmin ? t('list.empty.description') : t('adminOnly.start')}
            action={
              status || !isAdmin ? undefined : (
                <Button size="lg" onClick={() => setCreateOpen(true)}>
                  {t('list.new')}
                </Button>
              )
            }
          />
        )
      ) : (
        <div className={cn('space-y-4', list.isPlaceholderData && 'opacity-60')} aria-busy={list.isPlaceholderData}>
          <ul className="grid gap-3">
            {items.map((session) =>
              trash ? (
                <TrashCard
                  key={session.id}
                  session={session}
                  onRestore={() => void restoreSession(session)}
                  busy={restore.isPending && restore.variables?.id === session.id}
                  disabled={restore.isPending}
                />
              ) : (
                <SessionCard
                  key={session.id}
                  session={session}
                  onDelete={isAdmin && session.status !== 'ACTIVE' ? () => setDeleting(session) : undefined}
                />
              ),
            )}
          </ul>
          <Pagination page={page} pageSize={PAGE_SIZE} total={list.data?.total ?? 0} onPage={setPage} disabled={list.isPlaceholderData} />
        </div>
      )}

      {isAdmin ? <CreateSessionSheet open={createOpen} onClose={() => setCreateOpen(false)} /> : null}
      {isAdmin ? <DeleteSessionSheet session={deleting} onClose={() => setDeleting(null)} /> : null}
    </section>
  );
}
