import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import {
  IMPORT_EXISTING_ACTIONS,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_ROWS,
  formatILS,
} from '@stockcounter/shared';
import type { ImportBatchDto, ImportCommitResult, ImportExistingAction, ImportReason, ImportRowDto, ImportRowStatus, Locale } from '@stockcounter/shared';
import { ApiError } from '../../api/client';
import { useActiveSession } from '../../api/sessions';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { inputClass } from '../../components/ui/Field';
import { Sheet } from '../../components/ui/Sheet';
import { Spinner } from '../../components/Spinner';
import { cancelImport, commitImport, downloadTemplate, fetchImportRows, uploadWorkbook } from './api';

type StatusFilter = ImportRowStatus | 'ALL';
const PAGE_SIZE = 50;
const FILTERS: Array<{ id: StatusFilter; key: 'all' | 'valid' | 'invalid' | 'duplicate' | 'exists'; count: (b: ImportBatchDto) => number }> = [
  { id: 'ALL', key: 'all', count: (b) => b.counts.total },
  { id: 'VALID', key: 'valid', count: (b) => b.counts.valid },
  { id: 'INVALID', key: 'invalid', count: (b) => b.counts.invalid },
  { id: 'DUPLICATE_IN_FILE', key: 'duplicate', count: (b) => b.counts.duplicateInFile },
  { id: 'EXISTS', key: 'exists', count: (b) => b.counts.exists },
];

const BADGE: Record<ImportRowStatus, string> = {
  VALID: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200',
  INVALID: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
  DUPLICATE_IN_FILE: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
  EXISTS: 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200',
};

const selectClass = `${inputClass} appearance-none pe-8`;

export function ImportPanel() {
  const { t, i18n } = useTranslation('excel');
  const locale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  const errorMessage = useErrorMessage();
  const { data: activeSession, isLoading: sessionLoading } = useActiveSession();
  const fileInput = useRef<HTMLInputElement>(null);

  const [batch, setBatch] = useState<ImportBatchDto | null>(null);
  const [result, setResult] = useState<ImportCommitResult | null>(null);
  const [busy, setBusy] = useState<'upload' | 'commit' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [defaultAction, setDefaultAction] = useState<ImportExistingAction>('SKIP');
  const [overrides, setOverrides] = useState<Record<number, ImportExistingAction>>({});
  const [filter, setFilter] = useState<StatusFilter>('ALL');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [confirming, setConfirming] = useState(false);

  /** One translated sentence for any failure of the import calls. */
  function describe(failure: unknown): string {
    if (failure instanceof ApiError) {
      const details = failure.details as { code?: string; missing?: string[]; max?: number } | undefined;
      switch (details?.code) {
        case 'INVALID_FILE':
        case 'NO_FILE':
        case 'NO_HEADER':
        case 'NO_ROWS':
        case 'BAD_UPLOAD':
          return t(`import.errors.${details.code}`);
        case 'MISSING_COLUMNS':
          return t('import.errors.MISSING_COLUMNS', {
            missing: (details.missing ?? []).map((c) => t(`import.columnNames.${c as 'barcode'}`)).join(', '),
          });
        case 'TOO_MANY_ROWS':
          return t('import.errors.TOO_MANY_ROWS', { max: details.max ?? IMPORT_MAX_ROWS });
        default:
          break;
      }
      if (failure.status === 404) return t('import.errors.EXPIRED');
    }
    return errorMessage(failure);
  }

  function reasonText(reason: ImportReason): string {
    return t(`import.reasons.${reason.code}`, { ...(reason.params ?? {}), defaultValue: reason.message });
  }

  function reset(): void {
    setBatch(null);
    setResult(null);
    setError(null);
    setDefaultAction('SKIP');
    setOverrides({});
    setFilter('ALL');
    setSearch('');
    setPage(1);
    setConfirming(false);
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    reset();
    setBusy('upload');
    try {
      const { batch: created } = await uploadWorkbook(file);
      setBatch(created);
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setBusy(null);
    }
  }

  async function runCommit(): Promise<void> {
    if (!batch) return;
    setConfirming(false);
    setBusy('commit');
    setError(null);
    try {
      const overridesByRow = Object.fromEntries(Object.entries(overrides).map(([row, action]) => [row, action]));
      const response = await commitImport(batch.id, { defaultExistingAction: defaultAction, overrides: overridesByRow });
      setResult(response.result);
      setBatch(null);
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setBusy(null);
    }
  }

  async function cancel(): Promise<void> {
    const id = batch?.id;
    reset();
    if (id) await cancelImport(id).catch(() => undefined);
  }

  const rows = useQuery({
    queryKey: ['excel', 'rows', batch?.id, filter, search, page],
    enabled: batch !== null,
    queryFn: () =>
      fetchImportRows(batch!.id, { page, pageSize: PAGE_SIZE, ...(filter === 'ALL' ? {} : { status: filter }), ...(search.trim() ? { q: search.trim() } : {}) }),
    placeholderData: (previous) => previous,
  });

  // --- done ---------------------------------------------------------------------------------------------------
  if (result) {
    const lines: Array<[string, number]> = [
      ['done.nameAndPrice', result.updatedNameAndPrice],
      ['done.replaced', result.replacedQuantity],
      ['done.added', result.addedQuantity],
      ['done.skippedExisting', result.skippedExisting],
      ['done.skippedInvalid', result.skippedInvalid],
      ['done.skippedDuplicates', result.skippedDuplicates],
      ['done.packLinks', result.packLinksCreated],
    ];
    return (
      <section className="space-y-4" aria-live="polite">
        <div className="rounded-2xl border border-emerald-300 bg-emerald-50 p-5 dark:border-emerald-800 dark:bg-emerald-950/40">
          <h2 className="flex items-center gap-2 text-xl font-bold text-emerald-900 dark:text-emerald-100">
            <Icon name="check" />
            {t('import.done.heading')}
          </h2>
          <p className="mt-2 text-lg font-semibold">{t('import.done.created', { count: result.created })}</p>
          <p className="text-lg font-semibold">{t('import.done.updated', { count: result.updated })}</p>
          <ul className="mt-3 space-y-1 text-sm text-slate-700 dark:text-slate-200">
            {lines
              .filter(([, count]) => count > 0)
              .map(([key, count]) => (
                <li key={key}>{t(`import.${key}` as 'import.done.created', { count })}</li>
              ))}
          </ul>
        </div>
        {result.conflicts.length > 0 ? (
          <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-950/40">
            <h3 className="font-bold text-amber-900 dark:text-amber-100">{t('import.done.conflictsHeading')}</h3>
            <p className="text-sm text-amber-900/80 dark:text-amber-100/80">{t('import.done.conflictsHint')}</p>
            <ul className="mt-2 space-y-1 text-sm">
              {result.conflicts.map((conflict) => (
                <li key={`${conflict.rowNumber}-${conflict.reason}`}>
                  {t('import.columns.row')} {conflict.rowNumber} · <span className="ltr-isolate font-mono">{conflict.barcode}</span> · {t(`import.conflict.${conflict.reason}`)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="flex flex-wrap gap-3">
          <Button onClick={reset}>{t('import.done.again')}</Button>
          <Link to="/products" className="inline-flex min-h-12 items-center rounded-xl px-4 font-semibold text-indigo-700 hover:bg-indigo-50 dark:text-indigo-300 dark:hover:bg-slate-800">
            {t('import.done.toProducts')}
          </Link>
        </div>
      </section>
    );
  }

  // --- preview ------------------------------------------------------------------------------------------------
  if (batch) {
    const nonSkipOverrides = Object.values(overrides).filter((a) => a !== 'SKIP').length;
    const skipOverrides = Object.values(overrides).filter((a) => a === 'SKIP').length;
    const toChange = defaultAction === 'SKIP' ? nonSkipOverrides : Math.max(0, batch.counts.exists - skipOverrides);
    const toCreate = batch.counts.valid;
    const pages = Math.max(1, Math.ceil((rows.data?.total ?? 0) / PAGE_SIZE));
    const actionLabel = (action: ImportExistingAction) => t(`import.actions.${action}`);

    return (
      <section className="space-y-4">
        <header>
          <h2 className="text-xl font-bold">{t('import.preview.heading')}</h2>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            <span className="ltr-isolate">{batch.fileName}</span> → {batch.sessionName}
          </p>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {t('import.preview.expires', { time: new Date(batch.expiresAt).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }) })}
          </p>
          {batch.ignoredColumns.length > 0 ? (
            <p className="text-sm text-slate-500 dark:text-slate-400">{t('import.preview.ignored', { names: batch.ignoredColumns.join(', ') })}</p>
          ) : null}
          {batch.counts.withPackLink > 0 ? <p className="text-sm text-slate-500 dark:text-slate-400">{t('import.preview.withPack', { count: batch.counts.withPackLink })}</p> : null}
        </header>

        <div className="flex flex-wrap gap-2" role="group" aria-label={t('import.preview.heading')}>
          {FILTERS.map(({ id, key, count }) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => {
                setFilter(id);
                setPage(1);
              }}
              className={`min-h-11 rounded-full px-4 text-sm font-semibold ring-1 ring-inset transition-colors ${
                filter === id
                  ? 'bg-indigo-600 text-white ring-indigo-600'
                  : 'bg-white text-slate-700 ring-slate-300 hover:bg-slate-50 dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-600'
              }`}
            >
              {t(`import.filters.${key}`)} <span className="ms-1 tabular-nums">{count(batch)}</span>
            </button>
          ))}
        </div>

        {batch.counts.exists > 0 ? (
          <div className="rounded-2xl border border-sky-300 bg-sky-50 p-4 dark:border-sky-800 dark:bg-sky-950/40">
            <h3 className="font-bold text-sky-900 dark:text-sky-100">{t('import.existing.heading')}</h3>
            <p className="mt-1 text-sm text-sky-900/80 dark:text-sky-100/80">{t('import.existing.explain')}</p>
            <label className="mt-3 block text-sm font-medium" htmlFor="excel-default-action">
              {t('import.existing.defaultLabel')}
            </label>
            <select id="excel-default-action" className={`${selectClass} mt-1`} value={defaultAction} onChange={(e) => setDefaultAction(e.target.value as ImportExistingAction)}>
              {IMPORT_EXISTING_ACTIONS.map((action) => (
                <option key={action} value={action}>
                  {actionLabel(action)}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <input
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          placeholder={t('import.preview.search')}
          aria-label={t('import.preview.search')}
          className={inputClass}
        />

        <div className="overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700">
          <table className="w-full min-w-[56rem] text-start text-sm">
            <thead className="bg-slate-100 text-xs uppercase tracking-wide text-slate-600 dark:bg-slate-800 dark:text-slate-300">
              <tr>
                {(['row', 'status', 'barcode', 'name', 'price', 'quantity', 'pack', 'notes', 'action'] as const).map((column) => (
                  <th key={column} scope="col" className="px-3 py-2 text-start font-semibold">
                    {t(`import.columns.${column}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
              {(rows.data?.items ?? []).map((row: ImportRowDto) => (
                <tr key={row.rowNumber} className={row.status === 'INVALID' ? 'bg-red-50/60 dark:bg-red-950/20' : undefined}>
                  <td className="px-3 py-2 tabular-nums">{row.rowNumber}</td>
                  <td className="px-3 py-2">
                    <span className={`inline-block rounded-full px-2.5 py-1 text-xs font-semibold ${BADGE[row.status]}`}>{t(`import.status.${row.status}`)}</span>
                  </td>
                  <td className="ltr-isolate px-3 py-2 font-mono text-xs">{row.barcode ?? row.rawBarcode}</td>
                  <td className="max-w-64 px-3 py-2">{row.name}</td>
                  <td className="px-3 py-2 tabular-nums">{row.unitPriceAgorot === null ? '' : formatILS(row.unitPriceAgorot, locale)}</td>
                  <td className="px-3 py-2 tabular-nums">{row.quantity ?? ''}</td>
                  <td className="px-3 py-2 text-xs">
                    {row.packBarcode && row.unitsPerPack ? t('import.existing.packLink', { units: row.unitsPerPack, barcode: row.packBarcode }) : ''}
                  </td>
                  <td className="min-w-56 px-3 py-2 text-xs">
                    <ul className="space-y-0.5">
                      {row.reasons.map((reason) => (
                        <li key={reason.code + reason.message} className="font-medium text-red-700 dark:text-red-300">
                          {reasonText(reason)}
                        </li>
                      ))}
                      {row.warnings.map((warning) => (
                        <li key={warning.code} className="text-amber-700 dark:text-amber-300">
                          {reasonText(warning)}
                        </li>
                      ))}
                      {row.existing ? (
                        <li className="text-sky-800 dark:text-sky-200">
                          {t('import.existing.now', { name: row.existing.name, price: formatILS(row.existing.unitPriceAgorot, locale), quantity: row.existing.quantity })}
                        </li>
                      ) : null}
                    </ul>
                  </td>
                  <td className="px-3 py-2">
                    {row.status === 'EXISTS' ? (
                      <select
                        aria-label={`${t('import.columns.action')} ${row.rowNumber}`}
                        className={`${selectClass} min-h-10 min-w-44 py-1 text-sm`}
                        value={overrides[row.rowNumber] ?? ''}
                        onChange={(e) => {
                          const value = e.target.value as ImportExistingAction | '';
                          setOverrides((current) => {
                            const next = { ...current };
                            if (value === '') delete next[row.rowNumber];
                            else next[row.rowNumber] = value;
                            return next;
                          });
                        }}
                      >
                        <option value="">{t('import.existing.useDefault', { action: actionLabel(defaultAction) })}</option>
                        {IMPORT_EXISTING_ACTIONS.map((action) => (
                          <option key={action} value={action}>
                            {actionLabel(action)}
                          </option>
                        ))}
                      </select>
                    ) : null}
                  </td>
                </tr>
              ))}
              {rows.isFetched && (rows.data?.items.length ?? 0) === 0 ? (
                <tr>
                  <td colSpan={9} className="px-3 py-8 text-center text-slate-500">
                    {t('import.preview.empty')}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <div className="flex items-center justify-between gap-3">
          <Button variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            {t('import.preview.previous')}
          </Button>
          <span className="text-sm text-slate-600 dark:text-slate-300">{t('import.preview.pageOf', { page, pages })}</span>
          <Button variant="secondary" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
            {t('import.preview.next')}
          </Button>
        </div>

        {error ? (
          <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-medium text-red-800 dark:bg-red-950/40 dark:text-red-200">
            {error}
          </p>
        ) : null}
        <div className="sticky bottom-0 -mx-4 border-t border-slate-200 bg-white/95 px-4 py-3 backdrop-blur dark:border-slate-700 dark:bg-slate-900/95">
          <p className="mb-2 text-sm text-slate-700 dark:text-slate-200">
            {toCreate + toChange === 0
              ? batch.counts.exists > 0
                ? t('import.commit.chooseAction')
                : t('import.commit.nothing')
              : t('import.commit.summary', { create: toCreate, change: toChange })}
          </p>
          <div className="flex flex-wrap gap-3">
            <Button
              loading={busy === 'commit'}
              disabled={toCreate + toChange === 0}
              onClick={() => (toChange > 0 ? setConfirming(true) : void runCommit())}
            >
              {busy === 'commit' ? t('import.commit.working') : t('import.commit.button')}
            </Button>
            <Button variant="secondary" disabled={busy !== null} onClick={() => void cancel()}>
              {t('import.cancel')}
            </Button>
          </div>
        </div>

        <Sheet open={confirming} onClose={() => setConfirming(false)} title={t('import.commit.confirmTitle')}>
          <p className="text-base">{t('import.commit.confirmBody', { count: toChange })}</p>
          <div className="mt-5 flex flex-wrap gap-3">
            <Button onClick={() => void runCommit()}>{t('import.commit.confirmYes')}</Button>
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              {t('import.cancel')}
            </Button>
          </div>
        </Sheet>
      </section>
    );
  }

  // --- idle / uploading -----------------------------------------------------------------------------------------
  const noSession = !sessionLoading && !activeSession;
  return (
    <section className="space-y-5">
      <header>
        <h2 className="text-xl font-bold">{t('import.heading')}</h2>
        <p className="mt-1 text-slate-600 dark:text-slate-300">{t('import.intro')}</p>
      </header>

      {noSession ? (
        <p role="status" className="rounded-xl bg-amber-50 p-4 text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
          {t('import.noSession')}
        </p>
      ) : activeSession ? (
        <p className="text-sm font-medium text-slate-700 dark:text-slate-200">{t('import.intoSession', { name: activeSession.name })}</p>
      ) : null}

      <div className="rounded-2xl border-2 border-dashed border-slate-300 p-6 text-center dark:border-slate-600">
        <input ref={fileInput} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="sr-only" onChange={(e) => void onFile(e)} aria-label={t('import.chooseFile')} />
        <Button size="lg" loading={busy === 'upload'} disabled={noSession} onClick={() => fileInput.current?.click()}>
          {busy === 'upload' ? t('import.uploading') : t('import.chooseFile')}
        </Button>
        <p className="mt-3 text-sm text-slate-500 dark:text-slate-400">{t('import.fileHint', { rows: IMPORT_MAX_ROWS.toLocaleString(locale), mb: IMPORT_MAX_FILE_BYTES / (1024 * 1024) })}</p>
        {busy === 'upload' ? <Spinner className="mx-auto mt-3 size-6" /> : null}
      </div>

      {error ? (
        <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-medium text-red-800 dark:bg-red-950/40 dark:text-red-200">
          {error}
        </p>
      ) : null}

      <div className="space-y-1 text-sm text-slate-600 dark:text-slate-300">
        <p>{t('import.requiredColumns')}</p>
        <p>{t('import.optionalColumns')}</p>
      </div>

      <div className="rounded-2xl bg-slate-100 p-4 dark:bg-slate-800">
        <h3 className="font-semibold">{t('import.templateHeading')}</h3>
        <div className="mt-2 flex flex-wrap gap-3">
          {(['he', 'en'] as const).map((lang) => (
            <Button key={lang} variant="secondary" onClick={() => void downloadTemplate(lang).catch((e: unknown) => setError(describe(e)))}>
              {lang === 'he' ? t('import.templateHe') : t('import.templateEn')}
            </Button>
          ))}
        </div>
      </div>
    </section>
  );
}
