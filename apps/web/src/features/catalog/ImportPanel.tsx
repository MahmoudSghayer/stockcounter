import { useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { newClientOpId } from '../../api/deviceId';
import { useErrorMessage } from '../../api/useErrorMessage';
import type { CatalogImportPreview, CatalogImportResult, CatalogImportRowDto, CatalogImportStatus } from '@stockcounter/shared';
import { Button } from '../../components/ui/Button';
import { cn } from '../../components/ui/cn';
import { useFormatters } from '../products/kit/format';
import { Pagination } from '../products/kit/Pagination';
import { Badge, Notice } from '../products/kit/states';
import { catalogApi, useRefreshCatalog } from './api';

type Existing = 'UPDATE' | 'SKIP';
type Filter = 'ALL' | CatalogImportStatus;
const PAGE_SIZE = 50;
const STATUS_TONE: Record<CatalogImportStatus, 'green' | 'indigo' | 'red' | 'amber'> = { NEW: 'green', EXISTS: 'indigo', INVALID: 'red', DUPLICATE_IN_FILE: 'amber' };

/**
 * "Import barcode list" (admins): a supplier price list (.xlsx or .csv) in, a status for every row out, and only then the
 * commit. Rows already in the catalog are skipped or updated (all at once, or row by row). It never touches a count.
 */
export function ImportPanel() {
  const { t, i18n } = useTranslation('catalog');
  const fmt = useFormatters();
  const errorMessage = useErrorMessage();
  const refresh = useRefreshCatalog();
  const fileInput = useRef<HTMLInputElement>(null);

  const [preview, setPreview] = useState<CatalogImportPreview | null>(null);
  const [result, setResult] = useState<CatalogImportResult | null>(null);
  const [busy, setBusy] = useState<'upload' | 'commit' | 'template' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [defaultExisting, setDefaultExisting] = useState<Existing>('SKIP');
  const [overrides, setOverrides] = useState<Record<number, Existing>>({});
  const [filter, setFilter] = useState<Filter>('ALL');
  const [page, setPage] = useState(1);
  const opId = useRef(newClientOpId());

  const reset = (): void => {
    setPreview(null);
    setResult(null);
    setError(null);
    setDefaultExisting('SKIP');
    setOverrides({});
    setFilter('ALL');
    setPage(1);
    opId.current = newClientOpId();
  };

  const onFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBusy('upload');
    setError(null);
    try {
      setPreview(await catalogApi.uploadList(file));
      setOverrides({});
      setDefaultExisting('SKIP');
      setFilter('ALL');
      setPage(1);
      opId.current = newClientOpId();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const downloadTemplate = async (): Promise<void> => {
    setBusy('template');
    setError(null);
    try {
      await catalogApi.downloadTemplate(i18n.resolvedLanguage === 'en' ? 'en' : 'he');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const choiceOf = (row: CatalogImportRowDto): Existing => overrides[row.rowNumber] ?? defaultExisting;

  const rows = useMemo(() => (preview ? preview.rows.filter((row) => filter === 'ALL' || row.status === filter) : []), [preview, filter]);
  const pageRows = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const willUpdate = preview ? preview.rows.filter((r) => r.status === 'EXISTS' && choiceOf(r) === 'UPDATE').length : 0;
  const willAdd = preview?.counts.new ?? 0;

  const commit = async (): Promise<void> => {
    if (!preview) return;
    setBusy('commit');
    setError(null);
    try {
      const done = await catalogApi.commitImport(preview.id, {
        clientOpId: opId.current,
        defaultExisting,
        overrides: Object.fromEntries(Object.entries(overrides).map(([row, choice]) => [row, choice])),
      });
      setResult(done);
      setPreview(null);
      refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const cancel = (): void => {
    const id = preview?.id;
    reset();
    if (id) void catalogApi.cancelImport(id).catch(() => undefined);
  };

  // --- finished ---------------------------------------------------------------------------------------------------------
  if (result) {
    return (
      <section className="space-y-4" data-testid="import-result">
        <Notice tone="success" role="status">
          <p className="text-lg font-bold">{t('import.done')}</p>
          <p>{t('import.doneSummary', { added: fmt.number(result.added), updated: fmt.number(result.updated), skipped: fmt.number(result.skipped), invalid: fmt.number(result.invalid) })}</p>
        </Notice>
        <Button size="lg" onClick={reset}>
          {t('import.another')}
        </Button>
      </section>
    );
  }

  // --- choose a file -----------------------------------------------------------------------------------------------------
  if (!preview) {
    return (
      <section className="space-y-4" data-testid="import-idle">
        <div className="space-y-2">
          <h2 className="text-xl font-bold">{t('import.title')}</h2>
          <p className="text-slate-600 dark:text-slate-300">{t('import.intro')}</p>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t('import.columns')}</p>
        </div>
        {error ? <Notice tone="danger" role="alert">{error}</Notice> : null}
        <input ref={fileInput} type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="sr-only" onChange={(e) => void onFile(e)} data-testid="import-file" aria-label={t('import.chooseFile')} />
        <div className="grid gap-2 sm:grid-cols-2">
          <Button size="lg" loading={busy === 'upload'} onClick={() => fileInput.current?.click()}>
            {busy === 'upload' ? t('import.uploading') : t('import.chooseFile')}
          </Button>
          <Button size="lg" variant="secondary" loading={busy === 'template'} onClick={() => void downloadTemplate()}>
            {t('import.template')}
          </Button>
        </div>
      </section>
    );
  }

  // --- preview -----------------------------------------------------------------------------------------------------------
  const { counts } = preview;
  const chip = (id: Filter, label: string, count: number): ReactElement => (
    <button
      key={id}
      type="button"
      aria-pressed={filter === id}
      onClick={() => {
        setFilter(id);
        setPage(1);
      }}
      className={cn(
        'min-h-12 rounded-full px-4 text-sm font-semibold ring-1 transition-colors',
        filter === id ? 'bg-indigo-600 text-white ring-indigo-600' : 'bg-white text-slate-800 ring-slate-300 hover:bg-slate-50 dark:bg-slate-800 dark:text-slate-100 dark:ring-slate-600',
      )}
    >
      {label} · {fmt.number(count)}
    </button>
  );

  return (
    <section className="space-y-4" data-testid="import-preview">
      <div className="space-y-1">
        <h2 className="text-xl font-bold">{t('import.previewTitle', { file: preview.fileName })}</h2>
        <p className="text-sm text-slate-500 dark:text-slate-400">{t('import.previewHint')}</p>
      </div>

      {error ? <Notice tone="danger" role="alert">{error}</Notice> : null}

      <div className="flex flex-wrap gap-2">
        {chip('ALL', t('import.filter.all'), preview.total)}
        {chip('NEW', t('import.status.NEW'), counts.new)}
        {chip('EXISTS', t('import.status.EXISTS'), counts.exists)}
        {chip('INVALID', t('import.status.INVALID'), counts.invalid)}
        {chip('DUPLICATE_IN_FILE', t('import.status.DUPLICATE_IN_FILE'), counts.duplicate)}
      </div>

      {counts.exists > 0 ? (
        <fieldset className="space-y-2 rounded-2xl bg-slate-50 p-4 dark:bg-slate-800/60">
          <legend className="px-1 text-sm font-bold">{t('import.existing.legend', { count: counts.exists })}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            <Button variant={defaultExisting === 'SKIP' ? 'primary' : 'secondary'} aria-pressed={defaultExisting === 'SKIP'} onClick={() => setDefaultExisting('SKIP')}>
              {t('import.existing.skipAll')}
            </Button>
            <Button variant={defaultExisting === 'UPDATE' ? 'primary' : 'secondary'} aria-pressed={defaultExisting === 'UPDATE'} onClick={() => setDefaultExisting('UPDATE')}>
              {t('import.existing.updateAll')}
            </Button>
          </div>
          <p className="text-sm text-slate-600 dark:text-slate-300">{t('import.existing.note')}</p>
        </fieldset>
      ) : null}

      <div className="overflow-x-auto rounded-2xl ring-1 ring-slate-200 dark:ring-slate-700">
        <table className="w-full min-w-[40rem] text-start text-sm">
          <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500 dark:bg-slate-800 dark:text-slate-400">
            <tr>
              <th className="px-3 py-2 text-start">{t('import.col.row')}</th>
              <th className="px-3 py-2 text-start">{t('import.col.barcode')}</th>
              <th className="px-3 py-2 text-start">{t('import.col.name')}</th>
              <th className="px-3 py-2 text-start">{t('import.col.unit')}</th>
              <th className="px-3 py-2 text-start">{t('import.col.price')}</th>
              <th className="px-3 py-2 text-start">{t('import.col.status')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
            {pageRows.map((row) => (
              <tr key={row.rowNumber} data-testid="import-row" data-status={row.status}>
                <td className="px-3 py-2 tabular">{row.rowNumber}</td>
                <td className="px-3 py-2 font-mono"><bdi className="ltr-isolate">{row.barcode || '—'}</bdi></td>
                <td className="px-3 py-2">{row.name || '—'}</td>
                <td className="px-3 py-2"><bdi className="ltr-isolate">{row.unitLabel ?? '—'}</bdi></td>
                <td className="px-3 py-2 tabular">{fmt.money(row.priceAgorot)}</td>
                <td className="space-y-1 px-3 py-2">
                  <Badge tone={STATUS_TONE[row.status]}>{t(`import.status.${row.status}`)}</Badge>
                  {row.reason ? <p className="text-xs text-red-700 dark:text-red-300">{t(`import.reason.${row.reason}`)}</p> : null}
                  {row.status === 'DUPLICATE_IN_FILE' && row.duplicateOf ? <p className="text-xs text-slate-500">{t('import.duplicateOf', { row: row.duplicateOf })}</p> : null}
                  {row.status === 'EXISTS' && row.existing ? (
                    <div className="space-y-1">
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {t('import.nowInCatalog', { name: row.existing.name, unit: row.existing.unitLabel ?? '—', price: fmt.money(row.existing.priceAgorot) })}
                      </p>
                      <div className="flex gap-1">
                        {(['SKIP', 'UPDATE'] as const).map((choice) => (
                          <button
                            key={choice}
                            type="button"
                            aria-pressed={choiceOf(row) === choice}
                            onClick={() => setOverrides((current) => ({ ...current, [row.rowNumber]: choice }))}
                            className={cn(
                              'min-h-10 rounded-full px-3 text-xs font-semibold ring-1',
                              choiceOf(row) === choice ? 'bg-indigo-600 text-white ring-indigo-600' : 'bg-white text-slate-700 ring-slate-300 dark:bg-slate-800 dark:text-slate-200 dark:ring-slate-600',
                            )}
                          >
                            {choice === 'SKIP' ? t('import.existing.skip') : t('import.existing.update')}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination page={page} pageSize={PAGE_SIZE} total={rows.length} onPage={setPage} />

      <div className="space-y-2">
        <p className="text-sm font-semibold" data-testid="import-summary">
          {t('import.willDo', { add: fmt.number(willAdd), update: fmt.number(willUpdate) })}
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          <Button size="lg" loading={busy === 'commit'} disabled={willAdd + willUpdate === 0} onClick={() => void commit()} data-testid="import-commit">
            {busy === 'commit' ? t('import.committing') : t('import.commit')}
          </Button>
          <Button size="lg" variant="secondary" onClick={cancel} disabled={busy === 'commit'}>
            {t('import.cancel')}
          </Button>
        </div>
      </div>
    </section>
  );
}
