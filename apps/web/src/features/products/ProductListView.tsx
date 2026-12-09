import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import type { ProductDto, ProductKind } from '@stockcounter/shared';
import { useProductSearch } from '../../api/products';
import { QuantityActionSheet } from '../../components/QuantityActionSheet';
import { Button } from '../../components/ui/Button';
import { inputClass } from '../../components/ui/Field';
import { Icon } from '../../components/ui/Icon';
import { cn } from '../../components/ui/cn';
import { patchProduct } from '../../realtime/socket';
import { DebouncedField } from './kit/DebouncedField';
import { useFormatters } from './kit/format';
import { Pagination } from './kit/Pagination';
import { Badge, EmptyBlock, ErrorBlock, LoadingBlock } from './kit/states';
import { useStableCallback } from './kit/useStableCallback';
import { PRODUCT_PAGE_SIZE, PRODUCT_SORTS, toSearchParams } from './listState';
import type { ListChange, ListState } from './listState';

const KIND_FILTERS: ReadonlyArray<ProductKind | ''> = ['', 'UNIT', 'PACK'];

export interface ProductListViewProps {
  /** The session whose products are listed. */
  countSessionId: string;
  /** Quantity changes are only allowed in the ACTIVE session: false shows a read-only list. */
  writable: boolean;
  state: ListState;
  onChange: ListChange;
  /** Shown when the session has no products at all (not when a search finds nothing). */
  emptyAction?: ReactNode;
}

function ProductCard({ product, writable, onCount }: { product: ProductDto; writable: boolean; onCount: (product: ProductDto) => void }) {
  const { t } = useTranslation('products');
  const fmt = useFormatters();
  const links = product.barcodes.filter((b) => b.unitsPerScan > 1);
  return (
    <li className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-start gap-3">
        <Link to={`/products/${product.id}`} className="min-w-0 flex-1 rounded-lg outline-offset-4">
          <span className="block truncate text-lg font-semibold text-slate-900 dark:text-slate-50">{product.name}</span>
          <span className="ltr-isolate block text-sm text-slate-500 dark:text-slate-400">{product.primaryBarcode}</span>
          {product.kind === 'PACK' || links.length > 0 ? (
            <span className="mt-1.5 flex flex-wrap gap-1.5">
              {product.kind === 'PACK' ? <Badge tone="indigo">{t('list.packOf', { count: product.packSize ?? 0 })}</Badge> : null}
              {links.map((link) => (
                <Badge key={link.id} tone="amber">
                  {/* The label may be in either language: isolate it, and keep "×6" together. */}
                  <bdi>{link.label ?? t('list.packLabel')}</bdi>
                  <span className="ltr-isolate ms-1">×{link.unitsPerScan}</span>
                </Badge>
              ))}
            </span>
          ) : null}
        </Link>
        <div className="text-end">
          <span className="ltr-isolate block text-3xl font-extrabold tabular leading-none">{fmt.number(product.quantity)}</span>
          <span className="text-xs text-slate-500 dark:text-slate-400">{t('list.units')}</span>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <dl className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
          <div className="flex gap-1.5">
            <dt className="text-slate-500 dark:text-slate-400">{t('list.unitPrice')}</dt>
            <dd className="ltr-isolate font-semibold tabular">{fmt.money(product.unitPriceAgorot)}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt className="text-slate-500 dark:text-slate-400">{t('list.totalValue')}</dt>
            <dd className="ltr-isolate font-semibold tabular">{fmt.money(product.valueAgorot)}</dd>
          </div>
        </dl>
        {writable ? (
          <Button variant="secondary" onClick={() => onCount(product)} aria-label={t('list.countAria', { name: product.name })}>
            <Icon name="plus" className="size-5" />
            {t('list.countButton')}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The products of one session: search (name or barcode), a kind filter, sort, pages, and a one-tap "Count" that opens the
 * quantity sheet. It is the same list for the active session (writable) and for a past one (read-only).
 * Search, sort and paging are done by the server; real-time product updates patch the cached page in place.
 */
export function ProductListView({ countSessionId, writable, state, onChange, emptyAction }: ProductListViewProps) {
  const { t } = useTranslation('products');
  const fmt = useFormatters();
  const queryClient = useQueryClient();
  const sortId = useId();
  const query = useProductSearch(toSearchParams(state, countSessionId));
  const [countingId, setCountingId] = useState<string | null>(null);
  // Stable: live product updates re-render this list while the sheet is open and must not reset the sheet's focus.
  const closeCounting = useStableCallback(() => setCountingId(null));

  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;
  const counting = items.find((item) => item.id === countingId) ?? null;
  const filtered = state.q !== '' || state.kind !== '';

  return (
    <div className="space-y-4">
      <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <DebouncedField
          label={t('list.search')}
          type="search"
          value={state.q}
          onCommit={(q) => onChange({ q })}
          placeholder={t('list.searchPlaceholder')}
          autoComplete="off"
          enterKeyHint="search"
        />
        <div className="flex flex-wrap items-end gap-3">
          <div role="group" aria-label={t('list.kindLabel')} className="flex flex-wrap gap-2">
            {KIND_FILTERS.map((kind) => (
              <button
                key={kind || 'all'}
                type="button"
                aria-pressed={state.kind === kind}
                onClick={() => onChange({ kind })}
                className={cn(
                  'min-h-12 rounded-full px-4 text-base font-semibold transition-colors',
                  state.kind === kind
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700',
                )}
              >
                {t(`list.kinds.${kind || 'all'}`)}
              </button>
            ))}
          </div>
          <div className="ms-auto flex items-end gap-2">
            <div>
              <label htmlFor={sortId} className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
                {t('list.sortLabel')}
              </label>
              <select
                id={sortId}
                value={state.sort}
                onChange={(e) => onChange({ sort: e.target.value as ListState['sort'] })}
                className={cn(inputClass, 'w-auto')}
              >
                {PRODUCT_SORTS.map((sort) => (
                  <option key={sort} value={sort}>
                    {t(`list.sorts.${sort}`)}
                  </option>
                ))}
              </select>
            </div>
            <Button
              variant="secondary"
              onClick={() => onChange({ order: state.order === 'asc' ? 'desc' : 'asc', page: state.page })}
              aria-label={state.order === 'asc' ? t('list.orderAsc') : t('list.orderDesc')}
              title={state.order === 'asc' ? t('list.orderAsc') : t('list.orderDesc')}
              className="size-12 px-0"
            >
              <Icon name={state.order === 'asc' ? 'chevronUp' : 'chevronDown'} />
            </Button>
          </div>
        </div>
      </div>

      {query.isPending ? (
        <LoadingBlock />
      ) : query.isError ? (
        <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
      ) : items.length === 0 ? (
        filtered ? (
          <EmptyBlock title={t('list.noMatches.title')} description={t('list.noMatches.description')} />
        ) : (
          <EmptyBlock title={t('list.empty.title')} description={t('list.empty.description')} action={emptyAction} />
        )
      ) : (
        <div className={cn('space-y-3', query.isPlaceholderData && 'opacity-60')} aria-busy={query.isPlaceholderData}>
          <p className="text-sm text-slate-600 dark:text-slate-300" aria-live="polite">
            {t('list.total', { count: total, formatted: fmt.number(total) })}
          </p>
          <ul className="grid gap-3 lg:grid-cols-2">
            {items.map((product) => (
              <ProductCard key={product.id} product={product} writable={writable} onCount={(p) => setCountingId(p.id)} />
            ))}
          </ul>
          <Pagination page={state.page} pageSize={PRODUCT_PAGE_SIZE} total={total} onPage={(page) => onChange({ page })} disabled={query.isPlaceholderData} />
        </div>
      )}

      <QuantityActionSheet
        open={counting !== null}
        product={counting}
        onClose={closeCounting}
        onApplied={(result) => patchProduct(queryClient, result.product)}
      />
    </div>
  );
}
