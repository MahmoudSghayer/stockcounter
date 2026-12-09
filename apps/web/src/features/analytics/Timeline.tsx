import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { categoryOfAction, describeAuditEvent } from '@stockcounter/shared';
import type { Locale } from '@stockcounter/shared';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Spinner } from '../../components/Spinner';
import { cn } from '../../components/ui/cn';
import { useTimeline } from './api';
import type { FilterQuery } from './api';
import { formatDay } from './format';

const PAGE_SIZE = 25;

const DOT: Record<string, string> = {
  QUANTITY: 'bg-emerald-500',
  PRODUCTS: 'bg-indigo-500',
  AUTH: 'bg-slate-400',
  EXCEL: 'bg-amber-500',
  USERS: 'bg-violet-500',
  SESSIONS: 'bg-sky-500',
  AI: 'bg-pink-500',
  ADMIN: 'bg-rose-500',
};

/**
 * One user's chronological timeline (SPEC §11E): readable lines such as "10:05 Scanned 7290000000000". The text
 * comes from `describeAuditEvent`, the same function the Excel "Description" column uses.
 */
export function Timeline({ userId, query, locale }: { userId: string; query: FilterQuery; locale: Locale }) {
  const { t } = useTranslation('analytics');
  const errorMessage = useErrorMessage();
  const [order, setOrder] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  // Changing the filter starts again from the first page (the key below resets `page` through the parent's remount).
  const result = useTimeline(userId, query, { order, page, pageSize: PAGE_SIZE });
  const data = result.data;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <section aria-label={t('timeline.title')} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold text-slate-900 dark:text-slate-50">{t('timeline.title')}</h2>
        <Button
          variant="secondary"
          onClick={() => {
            setOrder(order === 'desc' ? 'asc' : 'desc');
            setPage(1);
          }}
        >
          {order === 'desc' ? t('timeline.newestFirst') : t('timeline.oldestFirst')}
        </Button>
      </div>

      {result.isError ? (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {errorMessage(result.error)}
        </p>
      ) : null}
      {result.isPending ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : null}
      {data && data.items.length === 0 ? <p className="text-slate-500 dark:text-slate-400">{t('timeline.empty')}</p> : null}

      {data && data.items.length > 0 ? (
        <ol className="rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900" data-testid="timeline">
          {data.items.map((entry, index) => {
            const showDay = entry.localDate !== data.items[index - 1]?.localDate;
            return (
              <li key={entry.id} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
                {showDay ? (
                  <div className="bg-slate-50 px-4 py-1.5 text-sm font-semibold text-slate-600 dark:bg-slate-800/60 dark:text-slate-300">
                    {formatDay(entry.localDate, locale, 'long')}
                  </div>
                ) : null}
                <div className="flex items-start gap-3 px-4 py-3">
                  <span className="mt-1.5 size-2.5 shrink-0 rounded-full" aria-hidden="true">
                    <span className={cn('block size-2.5 rounded-full', DOT[categoryOfAction(entry.action)])} />
                  </span>
                  <time className="ltr-isolate w-14 shrink-0 text-sm tabular-nums text-slate-500 dark:text-slate-400" dateTime={entry.at}>
                    {entry.localTime.slice(0, 5)}
                  </time>
                  <div className="min-w-0">
                    <p>{describeAuditEvent(entry, locale)}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {t(`actions.${entry.action}`)}
                      {entry.countSessionName ? ` · ${entry.countSessionName}` : ''}
                      {entry.method ? ` · ${t(`methods.${entry.method}`)}` : ''}
                    </p>
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}

      {data && pages > 1 ? (
        <nav aria-label={t('timeline.pages')} className="flex items-center justify-between gap-3">
          <Button variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            {t('timeline.previous')}
          </Button>
          <span className="text-sm text-slate-600 dark:text-slate-300">{t('timeline.page', { page, pages })}</span>
          <Button variant="secondary" disabled={page >= pages} onClick={() => setPage(page + 1)}>
            {t('timeline.next')}
          </Button>
        </nav>
      ) : null}
    </section>
  );
}
