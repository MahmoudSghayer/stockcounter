import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Button } from '../../components/ui/Button';
import { useAuth } from '../auth/AuthContext';
import { auditApi } from '../activity/api';
import { EventDrawer } from '../activity/EventDrawer';
import { EventLine } from '../activity/EventLine';
import { EmptyBlock, ErrorBlock, LoadingBlock } from './kit/states';

const STEP = 10;
const MAX = 100;

/**
 * This product's audit history, newest first (admins only: the audit API is admin-only, so others see nothing).
 * It re-reads whenever the product's `version` changes (every mutation bumps it), so a change by another person shows up live.
 */
export function ProductHistory({ productId, version }: { productId: string; version: number }) {
  const { t } = useTranslation('products');
  const { user } = useAuth();
  const [limit, setLimit] = useState(STEP);
  const [openId, setOpenId] = useState<string | null>(null);
  const isAdmin = user?.role === 'ADMIN';

  const query = useQuery({
    queryKey: ['inventory-ui', 'audit', 'product-history', productId, limit, version],
    queryFn: ({ signal }) => auditApi.list({ productId, pageSize: limit, order: 'desc' }, signal),
    placeholderData: keepPreviousData,
    enabled: isAdmin,
  });
  if (!isAdmin) return null;

  const items = query.data?.items ?? [];
  const total = query.data?.total ?? 0;

  return (
    <section aria-labelledby="history-title" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-center justify-between gap-3">
        <h2 id="history-title" className="text-lg font-bold">
          {t('history.title')}
        </h2>
        <Link
          to={`/activity?productId=${encodeURIComponent(productId)}`}
          className="inline-flex min-h-12 items-center text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300"
        >
          {t('history.fullLog')}
        </Link>
      </div>

      {query.isPending ? (
        <LoadingBlock className="py-6" />
      ) : query.isError ? (
        <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
      ) : items.length === 0 ? (
        <EmptyBlock title={t('history.empty')} className="p-5" />
      ) : (
        <>
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {items.map((event) => (
              <EventLine key={event.id} event={event} onClick={() => setOpenId(event.id)} />
            ))}
          </ul>
          {items.length < total && limit < MAX ? (
            <Button variant="secondary" fullWidth onClick={() => setLimit((current) => Math.min(current + STEP * 2, MAX))} loading={query.isPlaceholderData}>
              {t('history.more', { shown: items.length, total })}
            </Button>
          ) : null}
        </>
      )}

      <EventDrawer
        eventId={openId}
        preview={items.find((event) => event.id === openId)}
        onClose={() => setOpenId(null)}
        onOpenEvent={setOpenId}
      />
    </section>
  );
}
