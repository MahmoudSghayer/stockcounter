import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { CountSessionDto } from '@stockcounter/shared';
import { useActiveSession } from '../../api/sessions';
import { Icon } from '../../components/ui/Icon';
import type { IconName } from '../../components/ui/Icon';
import { useAuth } from '../auth/AuthContext';
import { useFormatters } from '../products/kit/format';
import { EmptyBlock, ErrorBlock, LoadingBlock } from '../products/kit/states';
import { StatusBadge } from '../sessions/StatusBadge';
import { useIsAdmin } from '../products/kit/useIsAdmin';
import { MyRecentActions } from './MyRecentActions';
import { MyTodayCard } from './MyTodayCard';
import { RecentActivityFeed } from './RecentActivityFeed';

function ActiveSessionCard({ session }: { session: CountSessionDto }) {
  const { t } = useTranslation('dashboard');
  const fmt = useFormatters();
  const tiles = [
    { key: 'products', value: fmt.number(session.totals.productCount) },
    { key: 'units', value: fmt.number(session.totals.unitCount) },
    { key: 'value', value: fmt.money(session.totals.valueAgorot) },
  ] as const;
  return (
    <section aria-labelledby="active-session" className="space-y-4 rounded-3xl border border-emerald-200 bg-white p-5 dark:border-emerald-900 dark:bg-slate-900">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-500 dark:text-slate-400">{t('session.heading')}</p>
          <h2 id="active-session" className="truncate text-2xl font-bold">
            {session.name}
          </h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t('session.since', { date: fmt.dateTime(session.startedAt) })}</p>
        </div>
        <StatusBadge status={session.status} />
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {tiles.map((tile) => (
          // On a phone the value ("₪12,345.00") gets a full row so it never spills into its neighbour.
          <div key={tile.key} className={`rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60 ${tile.key === 'value' ? 'col-span-2 sm:col-span-1' : ''}`}>
            <dt className="text-sm text-slate-500 dark:text-slate-400">{t(`session.${tile.key}`)}</dt>
            <dd className="ltr-isolate mt-1 text-2xl font-extrabold tabular sm:text-3xl">{tile.value}</dd>
          </div>
        ))}
      </dl>
      <Link to={`/sessions/${session.id}`} className="inline-flex min-h-12 items-center text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300">
        {t('session.details')}
      </Link>
    </section>
  );
}

function QuickAction({ to, icon, label, hint, primary = false }: { to: string; icon: IconName; label: string; hint: string; primary?: boolean }) {
  return (
    <Link
      to={to}
      className={
        primary
          ? 'flex min-h-28 flex-col items-start justify-center gap-1 rounded-3xl bg-indigo-600 p-5 text-white shadow-sm hover:bg-indigo-700 active:bg-indigo-800'
          : 'flex min-h-28 flex-col items-start justify-center gap-1 rounded-3xl bg-white p-5 text-slate-900 ring-1 ring-slate-300 hover:bg-slate-50 active:bg-slate-100 dark:bg-slate-900 dark:text-slate-100 dark:ring-slate-700 dark:hover:bg-slate-800'
      }
    >
      <span className="flex items-center gap-3 text-2xl font-extrabold">
        <Icon name={icon} className="size-9" />
        {label}
      </span>
      <span className={primary ? 'text-indigo-100' : 'text-slate-500 dark:text-slate-400'}>{hint}</span>
    </Link>
  );
}

/** `/`: the active session's totals, big quick actions, the user's day and a live feed of what the team is counting. */
export default function DashboardPage() {
  const { t } = useTranslation('dashboard');
  const { user } = useAuth();
  const isAdmin = useIsAdmin();
  const { data: session, isPending, isError, error, refetch } = useActiveSession();

  return (
    <section className="mx-auto max-w-5xl space-y-6 px-4 py-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-bold">{t('title')}</h1>
        {user ? <p className="text-slate-600 dark:text-slate-300">{t('greeting', { name: user.displayName })}</p> : null}
      </header>

      {isPending ? (
        <LoadingBlock />
      ) : isError ? (
        <ErrorBlock error={error} onRetry={() => void refetch()} />
      ) : session ? (
        <>
          <ActiveSessionCard session={session} />
          <div className="grid gap-3 sm:grid-cols-2">
            <QuickAction to="/scanner" icon="scanner" label={t('actions.scan')} hint={t('actions.scanHint')} primary />
            <QuickAction to="/products" icon="products" label={t('actions.products')} hint={t('actions.productsHint')} />
          </div>
          <div className="grid gap-6 lg:grid-cols-2">
            <MyTodayCard />
            <MyRecentActions />
            <RecentActivityFeed key={session.id} sessionId={session.id} />
          </div>
        </>
      ) : (
        <EmptyBlock
          title={t('empty.title')}
          description={isAdmin ? t('empty.description') : t('empty.workerHint')}
          action={
            <div className="flex flex-wrap justify-center gap-3">
              {isAdmin ? (
                <Link
                  to="/sessions?new=1"
                  className="inline-flex min-h-14 items-center justify-center rounded-xl bg-indigo-600 px-6 text-lg font-semibold text-white hover:bg-indigo-700"
                >
                  {t('empty.start')}
                </Link>
              ) : null}
              <Link
                to="/sessions"
                className="inline-flex min-h-14 items-center justify-center rounded-xl bg-white px-6 text-lg font-semibold text-slate-900 ring-1 ring-slate-300 hover:bg-slate-50 dark:bg-slate-800 dark:text-slate-100 dark:ring-slate-600"
              >
                {t('empty.sessions')}
              </Link>
            </div>
          }
        />
      )}
    </section>
  );
}
