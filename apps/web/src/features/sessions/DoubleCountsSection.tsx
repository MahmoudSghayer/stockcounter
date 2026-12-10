import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { DoubleCountItem } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { qk } from '../../api/queryKeys';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Icon } from '../../components/ui/Icon';
import { cn } from '../../components/ui/cn';
import { useFormatters } from '../products/kit/format';
import { EmptyBlock, ErrorBlock, LoadingBlock, Notice } from '../products/kit/states';
import { useClientOp } from '../products/kit/useClientOp';
import { sessionsApi, useDoubleCounts } from './api';

export type DoubleCountSortKey = 'name' | 'total' | 'last';
export type SortDirection = 'asc' | 'desc';

/** The rows in the order of the chosen column (ties: the name, so the order never jumps). */
export function sortDoubleCounts(items: readonly DoubleCountItem[], key: DoubleCountSortKey, direction: SortDirection): DoubleCountItem[] {
  const sign = direction === 'asc' ? 1 : -1;
  const compare = (a: DoubleCountItem, b: DoubleCountItem): number => {
    if (key === 'name') return a.name.localeCompare(b.name);
    if (key === 'total') return a.total - b.total;
    return a.lastCountedAt.localeCompare(b.lastCountedAt);
  };
  return [...items].sort((a, b) => sign * compare(a, b) || a.name.localeCompare(b.name) || a.productId.localeCompare(b.productId));
}

/** The number of products still to look at, in the header of the session page. Renders nothing while loading or at 0. */
export function DoubleCountBadge({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('sessions');
  const { data } = useDoubleCounts(sessionId, true);
  if (!data || data.pendingCount === 0) return null;
  return (
    <a
      href="#double-counts"
      data-testid="double-count-badge"
      aria-label={t('doubleCounts.badgeLabel', { count: data.pendingCount })}
      className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-3 py-1 text-sm font-bold text-amber-900 hover:bg-amber-200 dark:bg-amber-950 dark:text-amber-200"
    >
      <Icon name="alert" className="size-4" />
      <span>{t('doubleCounts.title')}</span>
      <span className="tabular">{data.pendingCount}</span>
    </a>
  );
}

function SortHeader({
  label,
  column,
  sort,
  onSort,
}: {
  label: string;
  column: DoubleCountSortKey;
  sort: { key: DoubleCountSortKey; direction: SortDirection };
  onSort: (column: DoubleCountSortKey) => void;
}) {
  const active = sort.key === column;
  return (
    <th scope="col" aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'} className="whitespace-nowrap px-3 py-2 text-start">
      <button type="button" onClick={() => onSort(column)} className="inline-flex min-h-10 items-center gap-1 font-semibold" data-testid={`double-sort-${column}`}>
        {label}
        <Icon name={active && sort.direction === 'desc' ? 'chevronDown' : 'chevronUp'} className={cn('size-4', active ? '' : 'opacity-30')} />
      </button>
    </th>
  );
}

/**
 * Admin only: the products that two or more workers counted (a worker's count = the sum of their own quantity changes), with
 * each worker's quantity, the total and the time of the last count. "Reviewed ✓" is an audited mark per product: it never
 * changes a quantity (corrections still go through the normal Correct flow on the product).
 */
export function DoubleCountsSection({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('sessions');
  const fmt = useFormatters();
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const op = useClientOp();
  const query = useDoubleCounts(sessionId, true);
  const [sort, setSort] = useState<{ key: DoubleCountSortKey; direction: SortDirection }>({ key: 'last', direction: 'desc' });

  const review = useMutation({
    mutationFn: ({ productId, reviewed }: { productId: string; reviewed: boolean }) =>
      sessionsApi.reviewDoubleCount(sessionId, productId, { clientOpId: op.idFor(`${productId}:${reviewed}`), reviewed }),
    onSuccess: () => op.settle(),
    onError: (error) => {
      // A lost connection keeps the id (the retry is the same operation); anything else is a fresh attempt next time.
      if (!isApiError(error, 'NETWORK')) op.settle();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: qk.sessions.doubleCounts(sessionId) }),
  });

  const onSort = (key: DoubleCountSortKey): void =>
    setSort((current) => (current.key === key ? { key, direction: current.direction === 'asc' ? 'desc' : 'asc' } : { key, direction: key === 'name' ? 'asc' : 'desc' }));

  const items = query.data ? sortDoubleCounts(query.data.items, sort.key, sort.direction) : [];

  return (
    <section id="double-counts" aria-labelledby="double-counts-title" className="space-y-3" data-testid="double-counts-section">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="double-counts-title" className="text-xl font-bold">
          {t('doubleCounts.title')}
        </h2>
        {query.data && query.data.pendingCount > 0 ? (
          <span className="inline-flex min-w-7 items-center justify-center rounded-full bg-amber-500 px-2 py-0.5 text-sm font-bold text-white tabular" data-testid="double-count-pending">
            {query.data.pendingCount}
          </span>
        ) : null}
      </div>
      <p className="text-sm text-slate-600 dark:text-slate-300">{t('doubleCounts.hint')}</p>

      {query.isPending ? (
        <LoadingBlock className="py-6" />
      ) : query.isError ? (
        <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
      ) : items.length === 0 ? (
        <EmptyBlock title={t('doubleCounts.empty')} />
      ) : (
        <>
          {review.isError ? (
            <Notice tone="danger" role="alert">
              {errorMessage(review.error)}
            </Notice>
          ) : null}
          <div className="overflow-x-auto rounded-2xl bg-white ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-700">
            <table className="w-full min-w-[40rem] border-collapse text-start text-base">
              <caption className="sr-only">{t('doubleCounts.title')}</caption>
              <thead className="bg-slate-50 text-sm text-slate-600 dark:bg-slate-800/70 dark:text-slate-300">
                <tr>
                  <SortHeader label={t('doubleCounts.product')} column="name" sort={sort} onSort={onSort} />
                  <th scope="col" className="px-3 py-2 text-start font-semibold">
                    {t('doubleCounts.workers')}
                  </th>
                  <SortHeader label={t('doubleCounts.total')} column="total" sort={sort} onSort={onSort} />
                  <SortHeader label={t('doubleCounts.last')} column="last" sort={sort} onSort={onSort} />
                  <th scope="col" className="px-3 py-2 text-start font-semibold">
                    {t('doubleCounts.reviewed')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {items.map((item) => (
                  <tr key={item.productId} data-testid="double-count-row" className={item.reviewed ? 'text-slate-500 dark:text-slate-400' : undefined}>
                    <td className="px-3 py-3 align-top">
                      <div className="font-semibold">{item.name}</div>
                      <div className="ltr-isolate text-sm text-slate-500 dark:text-slate-400">{item.barcode}</div>
                    </td>
                    <td className="px-3 py-3 align-top">
                      <ul className="space-y-0.5">
                        {item.workers.map((worker) => (
                          <li key={worker.userId} className="flex flex-wrap gap-x-2" data-testid="double-count-worker">
                            <span>{worker.name}</span>
                            <span className="font-semibold tabular">{fmt.number(worker.quantity)}</span>
                          </li>
                        ))}
                      </ul>
                    </td>
                    <td className="px-3 py-3 align-top font-bold tabular">{fmt.number(item.total)}</td>
                    <td className="whitespace-nowrap px-3 py-3 align-top text-sm">{fmt.dateTime(item.lastCountedAt)}</td>
                    <td className="px-3 py-3 align-top">
                      <button
                        type="button"
                        aria-pressed={item.reviewed}
                        disabled={review.isPending}
                        onClick={() => review.mutate({ productId: item.productId, reviewed: !item.reviewed })}
                        data-testid="double-count-review"
                        title={item.reviewed && item.reviewedByName ? t('doubleCounts.reviewedBy', { name: item.reviewedByName }) : undefined}
                        className={cn(
                          'inline-flex min-h-11 items-center gap-1.5 rounded-xl px-3 text-sm font-semibold ring-1 disabled:opacity-60',
                          item.reviewed
                            ? 'bg-emerald-600 text-white ring-emerald-600 hover:bg-emerald-700'
                            : 'bg-white text-slate-800 ring-slate-300 hover:bg-slate-50 dark:bg-slate-800 dark:text-slate-100 dark:ring-slate-600',
                        )}
                      >
                        <Icon name="check" className="size-4" />
                        {item.reviewed ? t('doubleCounts.isReviewed') : t('doubleCounts.markReviewed')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
