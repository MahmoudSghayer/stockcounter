import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { cn } from '../../components/ui/cn';
import { useAuth } from '../auth/AuthContext';
import { useFormatters } from '../products/kit/format';
import { catalogApi, catalogKeys } from './api';
import { CatalogList } from './CatalogList';
import { CatalogScan } from './CatalogScan';
import { ImportPanel } from './ImportPanel';
import { ManualAddSheet } from './ManualAddSheet';

type Tab = 'scan' | 'list' | 'import';

/**
 * `/catalog`: build the shop's OWN product list. Scan a product (camera or Bluetooth gun) and type its name, unit and price
 * once; it never touches a count. Tabs: Scan, the searchable List, and (admins) Import of a supplier barcode list.
 */
export default function CatalogPage() {
  const { t } = useTranslation('catalog');
  const fmt = useFormatters();
  const isAdmin = useAuth().user?.role === 'ADMIN';
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get('tab');
  const tab: Tab = requested === 'list' ? 'list' : requested === 'import' && isAdmin ? 'import' : 'scan';
  const [adding, setAdding] = useState(false);
  const [justAdded, setJustAdded] = useState<string | null>(null);

  const summary = useQuery({ queryKey: catalogKeys.summary, queryFn: catalogApi.summary });
  const tabs: Array<{ id: Tab; label: string }> = [
    { id: 'scan', label: t('tabs.scan') },
    { id: 'list', label: t('tabs.list') },
    ...(isAdmin ? [{ id: 'import' as const, label: t('tabs.import') }] : []),
  ];

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4 px-3 py-4 sm:px-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold">{t('title')}</h1>
          <p className="text-slate-600 dark:text-slate-300">{t('description')}</p>
        </div>
        <Button size="lg" onClick={() => setAdding(true)} data-testid="catalog-add-button">
          <Icon name="plus" className="size-5" />
          {t('add')}
        </Button>
      </header>

      <section aria-label={t('progress.label')} className="space-y-1 rounded-3xl bg-indigo-600 p-5 text-white shadow-lg" data-testid="catalog-progress">
        <p className="text-3xl font-extrabold tabular" data-testid="catalog-total">
          {summary.data ? t('progress.total', { formatted: fmt.number(summary.data.total) }) : '…'}
        </p>
        {summary.data ? (
          <p className="text-sm font-medium text-indigo-100" data-testid="catalog-today">
            {summary.data.addedToday === 0
              ? t('progress.todayNone')
              : t('progress.today', {
                  formatted: fmt.number(summary.data.addedToday),
                  who: summary.data.todayByUser.map((u) => `${u.displayName} ${fmt.number(u.count)}`).join(' · '),
                })}
          </p>
        ) : null}
      </section>

      {justAdded ? (
        <p role="status" data-testid="catalog-added" className="rounded-2xl bg-emerald-600 p-4 text-center text-lg font-bold text-white">
          {t('scan.added', { name: justAdded })}
        </p>
      ) : null}

      <div role="tablist" aria-label={t('tabs.label')} className="grid auto-cols-fr grid-flow-col gap-2 rounded-2xl bg-slate-100 p-1 dark:bg-slate-800">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setSearchParams(item.id === 'scan' ? {} : { tab: item.id }, { replace: true })}
            className={cn(
              'min-h-12 rounded-xl px-3 text-base font-semibold transition-colors',
              tab === item.id ? 'bg-white text-indigo-700 shadow-sm dark:bg-slate-950 dark:text-indigo-300' : 'text-slate-600 hover:text-slate-900 dark:text-slate-300',
            )}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === 'scan' ? <CatalogScan paused={adding} /> : null}
      {tab === 'list' ? <CatalogList /> : null}
      {tab === 'import' && isAdmin ? <ImportPanel /> : null}

      <ManualAddSheet
        open={adding}
        onClose={() => setAdding(false)}
        context="catalog"
        onSaved={(result) => {
          setAdding(false);
          setJustAdded(result.item.name);
          window.setTimeout(() => setJustAdded(null), 3500);
        }}
      />
    </section>
  );
}
