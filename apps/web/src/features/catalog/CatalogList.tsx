import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { CatalogItemDto } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Sheet } from '../../components/ui/Sheet';
import { useAuth } from '../auth/AuthContext';
import { useFormatters } from '../products/kit/format';
import { ConfirmSheet } from '../products/kit/ConfirmSheet';
import { DebouncedField } from '../products/kit/DebouncedField';
import { Pagination } from '../products/kit/Pagination';
import { Badge, EmptyBlock, ErrorBlock, LoadingBlock } from '../products/kit/states';
import { catalogApi, catalogKeys, useRefreshCatalog } from './api';
import { CatalogItemForm } from './CatalogItemForm';
import type { CatalogItemFormValue } from './CatalogItemForm';

const PAGE_SIZE = 25;

/** The searchable list of the shop's catalog. Everyone can edit name, unit and price; deleting is for admins. */
export function CatalogList() {
  const { t } = useTranslation('catalog');
  const fmt = useFormatters();
  const isAdmin = useAuth().user?.role === 'ADMIN';
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<CatalogItemDto | null>(null);
  const [deleting, setDeleting] = useState<CatalogItemDto | null>(null);

  const query = useQuery({
    queryKey: catalogKeys.list({ q, page }),
    queryFn: () => catalogApi.list({ q: q || undefined, page, pageSize: PAGE_SIZE }),
    placeholderData: keepPreviousData,
  });

  return (
    <div className="space-y-4" data-testid="catalog-list">
      <DebouncedField
        label={t('list.search')}
        value={q}
        onCommit={(value) => {
          setQ(value);
          setPage(1);
        }}
        placeholder={t('list.searchPlaceholder')}
        type="search"
        autoComplete="off"
      />

      {query.isPending ? (
        <LoadingBlock />
      ) : query.isError ? (
        <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />
      ) : query.data.items.length === 0 ? (
        <EmptyBlock title={q ? t('list.noResults') : t('list.empty')} description={q ? undefined : t('list.emptyHint')} />
      ) : (
        <>
          <ul className="divide-y divide-slate-200 overflow-hidden rounded-2xl bg-white shadow-sm ring-1 ring-slate-200 dark:divide-slate-800 dark:bg-slate-900 dark:ring-slate-700">
            {query.data.items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => setEditing(item)}
                  className="flex min-h-16 w-full items-center justify-between gap-3 px-4 py-3 text-start hover:bg-slate-50 dark:hover:bg-slate-800"
                  data-testid="catalog-row"
                >
                  <span className="min-w-0 space-y-0.5">
                    <span className="block truncate text-base font-semibold">{item.name}</span>
                    <span className="flex flex-wrap items-center gap-2 text-sm text-slate-500 dark:text-slate-400">
                      {item.internal ? <Badge tone="amber">{t('list.internal')}</Badge> : <bdi className="ltr-isolate font-mono">{item.barcode}</bdi>}
                      {item.internal ? <bdi className="ltr-isolate font-mono">{item.barcode}</bdi> : null}
                    </span>
                  </span>
                  <span className="shrink-0 text-end">
                    <span className="block text-base font-bold tabular">{fmt.money(item.priceAgorot)}</span>
                    <span className="block text-sm text-slate-500 dark:text-slate-400">
                      <bdi className="ltr-isolate">{item.unitLabel ?? '—'}</bdi>
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <Pagination page={page} pageSize={PAGE_SIZE} total={query.data.total} onPage={setPage} disabled={query.isFetching} />
        </>
      )}

      {editing ? (
        <EditSheet
          key={editing.id}
          item={editing}
          canDelete={isAdmin}
          onClose={() => setEditing(null)}
          onDelete={() => {
            setDeleting(editing);
            setEditing(null);
          }}
        />
      ) : null}
      {deleting ? <DeleteSheet item={deleting} onClose={() => setDeleting(null)} /> : null}
    </div>
  );
}

function EditSheet({ item, canDelete, onClose, onDelete }: { item: CatalogItemDto; canDelete: boolean; onClose: () => void; onDelete: () => void }) {
  const { t } = useTranslation('catalog');
  const fmt = useFormatters();
  const errorMessage = useErrorMessage();
  const refresh = useRefreshCatalog();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (value: CatalogItemFormValue): Promise<void> => {
    setSubmitting(true);
    setError(null);
    try {
      await catalogApi.update(item.id, { name: value.name, unitLabel: value.unitLabel, priceAgorot: value.priceAgorot });
      refresh();
      onClose();
    } catch (err) {
      setError(isApiError(err) ? errorMessage(err) : t('list.saveFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Sheet open onClose={onClose} title={t('list.editTitle')}>
      <div className="space-y-4">
        <CatalogItemForm
          barcodeMode="fixed"
          initial={{ barcode: item.barcode, name: item.name, unitLabel: item.unitLabel, priceAgorot: item.priceAgorot }}
          submitLabel={t('list.save')}
          onSubmit={submit}
          onCancel={onClose}
          submitting={submitting}
          error={error}
        />
        <p className="text-xs text-slate-500 dark:text-slate-400">{t('list.addedBy', { name: item.createdByName, date: fmt.date(item.createdAt) })}</p>
        {canDelete ? (
          <Button variant="danger" onClick={onDelete} data-testid="catalog-delete">
            {t('list.delete')}
          </Button>
        ) : null}
      </div>
    </Sheet>
  );
}

function DeleteSheet({ item, onClose }: { item: CatalogItemDto; onClose: () => void }) {
  const { t } = useTranslation('catalog');
  const errorMessage = useErrorMessage();
  const refresh = useRefreshCatalog();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <ConfirmSheet
      open
      title={t('list.deleteTitle')}
      description={t('list.deleteBody', { name: item.name })}
      confirmLabel={t('list.deleteConfirm')}
      tone="danger"
      busy={busy}
      error={error}
      onClose={onClose}
      onConfirm={() => {
        setBusy(true);
        setError(null);
        catalogApi
          .remove(item.id)
          .then(() => {
            refresh();
            onClose();
          })
          .catch((err: unknown) => {
            setError(isApiError(err) ? errorMessage(err) : t('list.saveFailed'));
            setBusy(false);
          });
      }}
    />
  );
}

