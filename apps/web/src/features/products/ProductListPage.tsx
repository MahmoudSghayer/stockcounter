import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useActiveSession } from '../../api/sessions';
import type { ProductDto } from '@stockcounter/shared';
import { QuantityActionSheet } from '../../components/QuantityActionSheet';
import { Icon } from '../../components/ui/Icon';
import { ManualAddSheet } from '../catalog/ManualAddSheet';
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
  // The "+" button: a product by hand (barcode optional) into this count AND the shop's catalog, then its quantity panel.
  const [adding, setAdding] = useState(false);
  const [counting, setCounting] = useState<ProductDto | null>(null);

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
          <button type="button" onClick={() => setAdding(true)} className={primaryLink} data-testid="products-add-button">
            <Icon name="plus" className="size-5" />
            {t('list.newProduct')}
          </button>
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
            <button type="button" onClick={() => setAdding(true)} className={primaryLink}>
              {t('list.newProduct')}
            </button>
          }
        />
      )}
      {session ? (
        <>
          <ManualAddSheet
            open={adding}
            onClose={() => setAdding(false)}
            context="count"
            onSaved={({ product }) => {
              setAdding(false);
              if (product) setCounting(product);
            }}
            onOpenProduct={setCounting}
          />
          <QuantityActionSheet quick open={counting !== null} product={counting} scannedBarcode={counting?.primaryBarcode} method="MANUAL" onClose={() => setCounting(null)} />
        </>
      ) : null}
    </section>
  );
}
