import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { CountSessionDto } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { useActiveSession } from '../../api/sessions';
import { Button } from '../../components/ui/Button';
import { useFormatters } from '../products/kit/format';
import { EmptyBlock, ErrorBlock, LoadingBlock, Notice } from '../products/kit/states';
import { useIsAdmin } from '../products/kit/useIsAdmin';
import { useLocalListState } from '../products/listState';
import { ProductListView } from '../products/ProductListView';
import { useSession } from './api';
import type { SessionTransition } from './api';
import { CreateSessionSheet } from './CreateSessionSheet';
import { DeleteSessionSheet } from './DeleteSessionSheet';
import { DoubleCountBadge, DoubleCountsSection } from './DoubleCountsSection';
import { SessionTotals } from './SessionListPage';
import { StatusBadge } from './StatusBadge';
import { TransitionSheet } from './TransitionSheet';

const linkButton =
  'inline-flex min-h-14 items-center justify-center gap-2 rounded-xl bg-white px-5 text-lg font-semibold text-slate-900 ring-1 ring-slate-300 hover:bg-slate-50 active:bg-slate-100 dark:bg-slate-800 dark:text-slate-100 dark:ring-slate-600 dark:hover:bg-slate-700';

function ClonedFrom({ id }: { id: string }) {
  const { t } = useTranslation('sessions');
  const { data: source, isError } = useSession(id);
  // The source is in the trash (404): nothing to name or to link to.
  if (isError) return null;
  return (
    <p className="text-sm">
      <Link to={`/sessions/${id}`} className="font-semibold text-indigo-700 underline-offset-2 hover:underline dark:text-indigo-300">
        {t('detail.clonedFrom', { name: source?.name ?? '…' })}
      </Link>
    </p>
  );
}

function SessionDetail({ session }: { session: CountSessionDto }) {
  const { t } = useTranslation('sessions');
  const fmt = useFormatters();
  const isAdmin = useIsAdmin();
  const { data: active, isPending: activePending } = useActiveSession();
  const [listState, changeList] = useLocalListState();
  const [transition, setTransition] = useState<SessionTransition | null>(null);
  const [cloneOpen, setCloneOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const navigate = useNavigate();

  const isActive = session.status === 'ACTIVE';
  // Another session is ACTIVE: this one cannot be reopened and a new one cannot be started (the server refuses both).
  const otherActive = active && active.id !== session.id ? active : null;

  return (
    <section className="mx-auto max-w-5xl space-y-5 px-4 py-6">
      <Link to="/sessions" className="inline-flex min-h-12 items-center text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300">
        {t('detail.back')}
      </Link>

      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-bold">{session.name}</h1>
          <StatusBadge status={session.status} />
          {isAdmin ? <DoubleCountBadge sessionId={session.id} /> : null}
        </div>
        <p className="text-slate-600 dark:text-slate-300">
          {t('detail.startedBy', { name: session.createdByName ?? '—', date: fmt.dateTime(session.startedAt) })}
          {session.endedAt ? ` · ${t('detail.endedAt', { date: fmt.dateTime(session.endedAt) })}` : ''}
        </p>
        {session.copiedFromId ? <ClonedFrom id={session.copiedFromId} /> : null}
      </header>

      {!isActive ? (
        <Notice tone="warning" role="status">
          {session.status === 'COMPLETED' ? t('detail.readOnlyCompleted') : t('detail.readOnlyArchived')}
        </Notice>
      ) : null}

      <SessionTotals session={session} />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {isAdmin && isActive ? (
          <Button size="lg" onClick={() => setTransition('complete')}>
            {t('detail.complete')}
          </Button>
        ) : null}
        {isAdmin && session.status === 'COMPLETED' ? (
          <>
            <Button size="lg" onClick={() => setTransition('reopen')} disabled={otherActive !== null || activePending}>
              {t('detail.reopen')}
            </Button>
            <Button size="lg" variant="secondary" onClick={() => setTransition('archive')}>
              {t('detail.archive')}
            </Button>
          </>
        ) : null}
        {isAdmin && !otherActive ? (
          <Button size="lg" variant="secondary" onClick={() => setCloneOpen(true)} disabled={isActive}>
            {t('detail.cloneNew')}
          </Button>
        ) : null}
        {isAdmin ? (
          <Link to={`/excel?tab=notebook&session=${session.id}`} className={linkButton}>
            {t('detail.notebook')}
          </Link>
        ) : null}
        {isActive ? (
          <Link to="/products" className={linkButton}>
            {t('detail.openProducts')}
          </Link>
        ) : null}
        {isAdmin && !isActive ? (
          <Button size="lg" variant="ghost" onClick={() => setDeleteOpen(true)} className="text-red-700 dark:text-red-300">
            {t('delete.action')}
          </Button>
        ) : null}
      </div>

      {!isAdmin ? <Notice tone="info">{t('adminOnly.manage')}</Notice> : null}

      {isAdmin && otherActive && session.status === 'COMPLETED' ? (
        <Notice tone="info">
          {t('detail.otherActive', { name: otherActive.name })}{' '}
          <Link to={`/sessions/${otherActive.id}`} className="font-bold underline">
            {t('detail.openActive')}
          </Link>
        </Notice>
      ) : null}

      {isAdmin ? <DoubleCountsSection sessionId={session.id} /> : null}

      <section aria-labelledby="session-products" className="space-y-3">
        <h2 id="session-products" className="text-xl font-bold">
          {t('detail.products')}
        </h2>
        <ProductListView countSessionId={session.id} writable={isActive} state={listState} onChange={changeList} />
      </section>

      {isAdmin ? <TransitionSheet session={session} kind={transition} onClose={() => setTransition(null)} /> : null}
      {isAdmin ? <CreateSessionSheet open={cloneOpen} onClose={() => setCloneOpen(false)} copyFromSessionId={session.id} /> : null}
      {isAdmin ? (
        <DeleteSessionSheet
          session={deleteOpen ? session : null}
          onClose={() => setDeleteOpen(false)}
          onDeleted={() => void navigate('/sessions', { replace: true })}
        />
      ) : null}
    </section>
  );
}

/** `/sessions/:id`: one session with its totals, its actions and (read-only for past sessions) its products. */
export default function SessionDetailPage() {
  const { t } = useTranslation('sessions');
  const { id } = useParams();
  const query = useSession(id);

  if (query.isPending) return <LoadingBlock className="py-24" />;
  if (query.isError || !query.data) {
    return (
      <section className="mx-auto max-w-3xl space-y-4 px-4 py-6">
        <Link to="/sessions" className="inline-flex min-h-12 items-center text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300">
          {t('detail.back')}
        </Link>
        {query.error && !isApiError(query.error, 'NOT_FOUND') ? (
          <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
        ) : (
          <EmptyBlock title={t('detail.notFound.title')} description={t('detail.notFound.description')} />
        )}
      </section>
    );
  }
  return <SessionDetail session={query.data} />;
}
