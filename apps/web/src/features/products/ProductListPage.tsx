import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useActiveSession } from '../../api/sessions';
import { Icon } from '../../components/ui/Icon';
import { useFormatters } from './kit/format';
import { EmptyBlock, ErrorBlock, LoadingBlock } from './kit/states';
import { useIsAdmin } from './kit/useIsAdmin';
import { ProductListView } from './ProductListView';
import { useUrlListState } from './listState';

const primaryLink =
  'inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-indigo-600 px-5 text-base font-semibold text-white hover:bg-indigo-700 active:bg-indigo-800';

/** `/products`: the products of the ACTIVE inventory session. */
export default function ProductListPage() {
  const { t } = useTranslation('products');
  const fmt = useFormatters();
  const isAdmin = useIsAdmin();
  const { data: session, isPending, isError, error, refetch } = useActiveSession();
  const [state, change] = useUrlListState();

  return (
    <section className="mx-auto max-w-5xl space-y-5 px-4 py-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold">{t('title')}</h1>
          {session ? (
            <p className="text-slate-600 dark:text-slate-300">
              {t('list.inSession', { name: session.name })}
              {' · '}
              {t('list.sessionTotals', {
                products: fmt.number(session.totals.productCount),
                units: fmt.number(session.totals.unitCount),
                value: fmt.money(session.totals.valueAgorot),
              })}
            </p>
          ) : (
            <p className="text-slate-600 dark:text-slate-300">{t('description')}</p>
          )}
        </div>
        {session ? (
          <Link to="/products/new" className={primaryLink}>
            <Icon name="plus" className="size-5" />
            {t('list.newProduct')}
          </Link>
        ) : null}
      </header>

      {isPending ? (
        <LoadingBlock />
      ) : isError ? (
        <ErrorBlock error={error} onRetry={() => void refetch()} />
      ) : !session ? (
        <EmptyBlock
          title={t('noSession.title')}
          description={isAdmin ? t('noSession.description') : t('noSession.workerHint')}
          {...(isAdmin
            ? {
                action: (
                  <Link to="/sessions?new=1" className={primaryLink}>
                    {t('noSession.start')}
                  </Link>
                ),
              }
            : {})}
        />
      ) : (
        <ProductListView
          countSessionId={session.id}
          writable
          state={state}
          onChange={change}
          emptyAction={
            <Link to="/products/new" className={primaryLink}>
              {t('list.newProduct')}
            </Link>
          }
        />
      )}
    </section>
  );
}
