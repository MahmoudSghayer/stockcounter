import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useActiveSession } from '../../api/sessions';
import { isApiError } from '../../api/client';
import { productsApi } from '../../api/products';
import { useErrorMessage } from '../../api/useErrorMessage';
import { ProductForm } from '../../components/ProductForm';
import type { ProductFormValue } from '../../components/ProductForm';
import { useApplyProduct, useRefreshInventory } from './api';
import { EmptyBlock, ErrorBlock, LoadingBlock } from './kit/states';
import { useClientOp } from './kit/useClientOp';
import { useIsAdmin } from './kit/useIsAdmin';

/** `/products/new`: create a product by hand (single, standalone pack, or a pack barcode of an existing product). */
export default function ProductCreatePage() {
  const { t } = useTranslation('products');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const errorMessage = useErrorMessage();
  const isAdmin = useIsAdmin();
  const { data: session, isPending, isError, error, refetch } = useActiveSession();
  const applyProduct = useApplyProduct();
  const refreshInventory = useRefreshInventory();
  const op = useClientOp();
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const barcode = searchParams.get('barcode');

  const submit = async (value: ProductFormValue): Promise<void> => {
    setSubmitting(true);
    setFormError(null);
    const clientOpId = op.idFor(JSON.stringify(value));
    try {
      let productId: string;
      if (value.mode === 'packOfExisting') {
        const result = await productsApi.addPackLink(value.productId, {
          clientOpId,
          barcode: value.barcode,
          unitsPerScan: value.unitsPerScan,
          ...(value.label ? { label: value.label } : {}),
        });
        applyProduct(result.product);
        productId = result.product.id;
      } else {
        const result = await productsApi.create({
          clientOpId,
          barcode: value.barcode,
          name: value.name,
          unitPriceAgorot: value.unitPriceAgorot,
          kind: value.mode === 'standalonePack' ? 'PACK' : 'UNIT',
          unitLabel: value.unitLabel,
          ...(value.mode === 'standalonePack' ? { packSize: value.packSize } : {}),
          source: 'MANUAL',
          method: 'MANUAL',
        });
        applyProduct(result.product);
        productId = result.product.id;
      }
      op.settle();
      refreshInventory();
      void navigate(`/products/${productId}`);
    } catch (err) {
      // A network failure keeps the same key: tapping again retries the SAME request and can never create two products.
      if (!isApiError(err, 'NETWORK')) op.settle();
      setFormError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="mx-auto max-w-2xl space-y-5 px-4 py-6">
      <Link to="/products" className="inline-flex min-h-12 items-center text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300">
        {t('detail.back')}
      </Link>
      <header className="space-y-1">
        <h1 className="text-2xl font-bold">{t('create.title')}</h1>
        {session ? <p className="text-slate-600 dark:text-slate-300">{t('create.inSession', { name: session.name })}</p> : null}
      </header>

      {isPending ? (
        <LoadingBlock />
      ) : isError ? (
        <ErrorBlock error={error} onRetry={() => void refetch()} />
      ) : !session ? (
        <EmptyBlock
          title={t('noSession.title')}
          description={isAdmin ? t('noSession.createDescription') : t('noSession.workerHint')}
          {...(isAdmin
            ? {
                action: (
                  <Link
                    to="/sessions?new=1"
                    className="inline-flex min-h-12 items-center rounded-xl bg-indigo-600 px-5 text-base font-semibold text-white hover:bg-indigo-700"
                  >
                    {t('noSession.start')}
                  </Link>
                ),
              }
            : {})}
        />
      ) : (
        <div className="rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <ProductForm
            {...(barcode ? { initial: { barcode } } : {})}
            onSubmit={submit}
            onCancel={() => void navigate('/products')}
            submitting={submitting}
            error={formError}
          />
        </div>
      )}
    </section>
  );
}
