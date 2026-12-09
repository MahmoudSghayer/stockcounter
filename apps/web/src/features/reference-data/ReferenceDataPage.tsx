import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { StoredReferenceSource } from '@stockcounter/shared';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Spinner } from '../../components/Spinner';
import { Button } from '../../components/ui/Button';
import { Attributions } from './Attributions';
import { LiveSources } from './LiveSources';
import { LookupTester } from './LookupTester';
import { SourceCard } from './SourceCard';
import { useReferenceStatus, useSourceSwitch, useSync } from './api';

/**
 * Admin page "Reference data" (route and nav entry are admin only, see `app/router.tsx`):
 * the local sources with switches, status, progress and "Update now" / "Update all", the live sources,
 * a test box for barcode and name lookups, and the attributions the sources require.
 * Data contract: `packages/shared/src/reference.ts`; API: `/api/reference`.
 */
export default function ReferenceDataPage() {
  const { t } = useTranslation('reference-data');
  const errorMessage = useErrorMessage();
  const status = useReferenceStatus();
  const sync = useSync();
  const sourceSwitch = useSourceSwitch();
  const [notice, setNotice] = useState<string | null>(null);

  const startSync = (source?: StoredReferenceSource): void => {
    setNotice(null);
    sync.mutate(source, {
      onSuccess: (response) => setNotice(response.started.length > 0 ? t('syncStarted') : t('syncNothing')),
    });
  };

  const data = status.data;
  const syncing = data?.syncing ?? false;
  const anyReady = data?.sources.some((source) => source.enabled && source.configured) ?? false;

  return (
    <section className="mx-auto max-w-5xl px-4 py-6 md:py-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-50">{t('title')}</h1>
          <p className="mt-2 max-w-2xl text-slate-600 dark:text-slate-300">{t('description')}</p>
          {data ? (
            <p className="mt-1 text-sm font-medium text-slate-700 dark:text-slate-200">
              {t('totalItems', { count: data.totalItems })}
            </p>
          ) : null}
        </div>
        <Button onClick={() => startSync()} disabled={!data || syncing || !anyReady || sync.isPending} loading={syncing || sync.isPending}>
          {syncing ? t('updating') : t('updateAll')}
        </Button>
      </header>

      {notice ? (
        <p role="status" className="mt-4 rounded-xl bg-indigo-50 px-4 py-3 text-sm text-indigo-900 dark:bg-indigo-950 dark:text-indigo-200">
          {notice}
        </p>
      ) : null}
      {sync.error ? (
        <p role="alert" className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
          {errorMessage(sync.error)}
        </p>
      ) : null}
      {sourceSwitch.error ? (
        <p role="alert" className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
          {errorMessage(sourceSwitch.error)}
        </p>
      ) : null}

      {status.isPending ? (
        <div className="mt-10 flex justify-center" role="status">
          <Spinner className="size-8" />
        </div>
      ) : null}

      {status.isError ? (
        <div className="mt-6 rounded-2xl border border-red-200 bg-red-50 p-4 text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200" role="alert">
          <p>{t('loadError')}</p>
          <p className="mt-1 text-sm">{errorMessage(status.error)}</p>
          <Button className="mt-3" variant="secondary" onClick={() => void status.refetch()}>
            {t('retry')}
          </Button>
        </div>
      ) : null}

      {data ? (
        <>
          <section aria-labelledby="sources-heading" className="mt-8">
            <h2 id="sources-heading" className="text-xl font-bold text-slate-900 dark:text-slate-50">
              {t('sources.heading')}
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{t('sources.intro')}</p>
            <ul className="mt-3 grid gap-4 md:grid-cols-2">
              {data.sources.map((source) => (
                <SourceCard
                  key={source.id}
                  source={source}
                  onToggle={(id, enabled) => sourceSwitch.mutate({ id, enabled })}
                  onSync={startSync}
                  syncPending={sync.isPending}
                  togglePending={sourceSwitch.isPending}
                />
              ))}
            </ul>
          </section>
          <LiveSources live={data.live} />
        </>
      ) : null}

      <LookupTester />
      <Attributions />
    </section>
  );
}
