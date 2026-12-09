import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { ProductDto, QuantityOperationResponse } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { newClientOpId } from '../../api/deviceId';
import { productsApi, useProduct } from '../../api/products';
import { useActiveSession } from '../../api/sessions';
import { useErrorMessage } from '../../api/useErrorMessage';
import { QuantityActionSheet } from '../../components/QuantityActionSheet';
import { useUnitText } from '../../components/UnitPicker';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { useSession } from '../sessions/api';
import { StatusBadge } from '../sessions/StatusBadge';
import { formatDelta } from '../activity/describe';
import { useApplyProduct } from './api';
import { useStableCallback } from './kit/useStableCallback';
import { useFormatters } from './kit/format';
import { Badge, EmptyBlock, ErrorBlock, LoadingBlock, Notice } from './kit/states';
import { PackLinksPanel } from './PackLinksPanel';
import { ProductEditSheet } from './ProductEditSheet';
import { ProductHistory } from './ProductHistory';

const FLASH_MS = 5000;

/** `/products/:id`: one product, its barcodes and packs, manual counting, name and price edits, and its audit history. */
export default function ProductDetailPage() {
  const { t } = useTranslation('products');
  const { id } = useParams();
  const query = useProduct(id);
  const product = query.data?.product;

  if (query.isPending) return <LoadingBlock className="py-24" />;
  if (query.isError || !product) {
    return (
      <section className="mx-auto max-w-3xl space-y-4 px-4 py-6">
        <BackLink to="/products" label={t('detail.back')} />
        {query.error && !isApiError(query.error, 'NOT_FOUND') ? (
          <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
        ) : (
          <EmptyBlock title={t('detail.notFound.title')} description={t('detail.notFound.description')} />
        )}
      </section>
    );
  }
  return <ProductDetail product={product} />;
}

function BackLink({ to, label }: { to: string; label: string }) {
  return (
    <Link to={to} className="inline-flex min-h-12 items-center text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300">
      {label}
    </Link>
  );
}

function ProductDetail({ product }: { product: ProductDto }) {
  const { t } = useTranslation('products');
  const fmt = useFormatters();
  const unitText = useUnitText();
  const errorMessage = useErrorMessage();
  const applyProduct = useApplyProduct();
  const { data: activeSession } = useActiveSession();
  const { data: ownSession } = useSession(product.countSessionId);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  // A stable identity: a live update re-renders this page while the sheet is open and must not reset the sheet's focus.
  const closeSheet = useStableCallback(() => setSheetOpen(false));

  // Writes are only allowed into the ACTIVE session.
  const writable = activeSession?.id === product.countSessionId;
  const sessionKnown = activeSession !== undefined;

  const showFlash = (message: string) => {
    setFlash(message);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), FLASH_MS);
  };

  const applied = (result: QuantityOperationResponse) => {
    applyProduct(result.product);
    setError(null);
    showFlash(t('detail.saved', { delta: formatDelta(result.qtyDelta, fmt), quantity: fmt.number(result.product.quantity) }));
  };

  const quick = async (op: 'ADD' | 'REMOVE'): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      applied(await productsApi.applyQuantity(product.id, { clientOpId: newClientOpId(), op, amount: 1, method: 'MANUAL' }));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mx-auto max-w-3xl space-y-5 px-4 py-6">
      <BackLink to={writable ? '/products' : `/sessions/${product.countSessionId}`} label={writable ? t('detail.back') : t('detail.backToSession')} />

      <header className="space-y-2">
        <h1 className="text-2xl font-bold">{product.name}</h1>
        <div className="flex flex-wrap items-center gap-2 text-slate-600 dark:text-slate-300">
          <span className="ltr-isolate text-base tabular">{product.primaryBarcode}</span>
          {product.kind === 'PACK' ? <Badge tone="indigo">{t('list.packOf', { count: product.packSize ?? 0 })}</Badge> : null}
          {product.unitLabel ? <Badge tone="indigo">{unitText(product.unitLabel)}</Badge> : null}
          <Badge tone="neutral">{t(`detail.sources.${product.source}`)}</Badge>
        </div>
      </header>

      {sessionKnown && !writable ? (
        <Notice tone="warning" role="status">
          <span className="flex flex-wrap items-center gap-2">
            {ownSession ? <StatusBadge status={ownSession.status} /> : null}
            <span>{t('detail.readOnly', { name: ownSession?.name ?? '…' })}</span>
            <Link to={`/sessions/${product.countSessionId}`} className="font-bold underline">
              {t('detail.openSession')}
            </Link>
          </span>
        </Notice>
      ) : null}

      {flash ? (
        <Notice tone="success" role="status">
          {flash}
        </Notice>
      ) : null}
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}

      <div className="space-y-5 rounded-3xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center justify-between gap-3">
          {writable ? (
            <button
              type="button"
              onClick={() => void quick('REMOVE')}
              disabled={busy || product.quantity <= 0}
              aria-label={t('detail.remove1')}
              className="inline-flex size-16 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-800 active:bg-slate-200 disabled:opacity-40 dark:bg-slate-800 dark:text-slate-100"
            >
              <Icon name="minus" className="size-8" />
            </button>
          ) : null}
          <div className="min-w-0 flex-1 text-center">
            <div className="text-sm font-medium text-slate-500 dark:text-slate-400">{t('detail.quantity')}</div>
            <div className="ltr-isolate text-6xl font-extrabold tabular leading-tight" aria-live="polite">
              {fmt.number(product.quantity)}
            </div>
          </div>
          {writable ? (
            <button
              type="button"
              onClick={() => void quick('ADD')}
              disabled={busy}
              aria-label={t('detail.add1')}
              className="inline-flex size-16 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-white active:bg-indigo-800 disabled:opacity-40"
            >
              <Icon name="plus" className="size-8" />
            </button>
          ) : null}
        </div>

        <dl className="grid grid-cols-2 gap-3">
          <div className="rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
            <dt className="text-sm text-slate-500 dark:text-slate-400">{t('detail.unitPrice')}</dt>
            <dd className="ltr-isolate mt-1 text-xl font-bold tabular">{fmt.money(product.unitPriceAgorot)}</dd>
          </div>
          <div className="rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
            <dt className="text-sm text-slate-500 dark:text-slate-400">{t('detail.totalValue')}</dt>
            <dd className="ltr-isolate mt-1 text-xl font-bold tabular">{fmt.money(product.valueAgorot)}</dd>
          </div>
        </dl>

        {writable ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Button size="lg" onClick={() => setSheetOpen(true)}>
              {t('detail.countOptions')}
            </Button>
            <Button size="lg" variant="secondary" onClick={() => setEditOpen(true)}>
              {t('detail.edit')}
            </Button>
          </div>
        ) : null}
      </div>

      <PackLinksPanel product={product} writable={writable} />

      <ProductHistory productId={product.id} version={product.version} />

      <p className="text-center text-sm text-slate-500 dark:text-slate-400">
        {t('detail.meta', { created: fmt.dateTime(product.createdAt), updated: fmt.dateTime(product.updatedAt) })}
      </p>

      <QuantityActionSheet open={sheetOpen} product={product} onClose={closeSheet} onApplied={applied} />
      {writable ? <ProductEditSheet open={editOpen} product={product} onClose={() => setEditOpen(false)} /> : null}
    </section>
  );
}
