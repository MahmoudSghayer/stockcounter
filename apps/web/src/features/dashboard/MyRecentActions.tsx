import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isApiError } from '../../api/client';
import { auditApi, auditKeys } from '../activity/api';
import type { MyActionsResponse } from '../activity/api';
import { EventLine } from '../activity/EventLine';
import { useActivityStream } from '../activity/stream';
import { useFreshIds } from '../activity/useFreshIds';
import { useAuth } from '../auth/AuthContext';
import { EmptyBlock, ErrorBlock, LoadingBlock } from '../products/kit/states';
import { useIsAdmin } from '../products/kit/useIsAdmin';

const LIMIT = 20;

/**
 * "My recent actions": the signed-in user's own latest actions, for every role (`GET /api/audit/mine`). New actions of this
 * user are put on top as they arrive on the live feed. If the server has no such endpoint (404) the card is hidden.
 */
export function MyRecentActions() {
  const { t } = useTranslation('dashboard');
  const { user } = useAuth();
  const isAdmin = useIsAdmin();
  const queryClient = useQueryClient();
  const userId = user?.id ?? '';
  const { fresh, mark } = useFreshIds();

  const query = useQuery({
    queryKey: auditKeys.mine,
    queryFn: ({ signal }) => auditApi.mine(LIMIT, signal),
    enabled: userId !== '',
  });
  const unavailable = isApiError(query.error, 'NOT_FOUND') || isApiError(query.error, 'FORBIDDEN');

  useActivityStream(
    (event) => {
      if (event.userId !== userId) return;
      queryClient.setQueryData<MyActionsResponse>(auditKeys.mine, (old) =>
        old ? { items: [event, ...old.items.filter((item) => item.id !== event.id)].slice(0, LIMIT) } : old,
      );
      mark(event.id);
    },
    { enabled: userId !== '' && !unavailable, onReconnect: () => void queryClient.invalidateQueries({ queryKey: auditKeys.mine }) },
  );

  if (unavailable) return null;
  const items = query.data?.items ?? [];

  return (
    <section aria-labelledby="my-recent" className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
      <h2 id="my-recent" className="text-lg font-bold">
        {t('mine.title')}
      </h2>
      {query.isPending ? (
        <LoadingBlock className="py-6" />
      ) : query.isError ? (
        <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
      ) : items.length === 0 ? (
        <EmptyBlock title={t('mine.empty.title')} description={t('mine.empty.description')} className="p-5" />
      ) : (
        <ul className="divide-y divide-slate-100 dark:divide-slate-800">
          {items.map((event) => (
            <EventLine key={event.id} event={event} fresh={fresh.has(event.id)} {...(isAdmin ? { to: `/activity?event=${event.id}` } : {})} />
          ))}
        </ul>
      )}
    </section>
  );
}
