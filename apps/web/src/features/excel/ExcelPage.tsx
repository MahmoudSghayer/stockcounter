import { lazy, Suspense, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Route, Routes } from 'react-router-dom';
import { Spinner } from '../../components/Spinner';
import { RequireAdmin } from '../auth/RequireAuth';

const ImportPanel = lazy(() => import('./ImportPanel').then((m) => ({ default: m.ImportPanel })));
const ExportPanel = lazy(() => import('./ExportPanel').then((m) => ({ default: m.ExportPanel })));

type Tab = 'import' | 'export';

/**
 * Excel import and export are for administrators (workers scan, count and edit products). The router and nav
 * entries are not part of this feature, so the page guards itself with the same screen the other admin pages show;
 * the server answers 403 to a worker on every Excel endpoint anyway.
 */
export default function ExcelPage() {
  return (
    <Routes>
      <Route element={<RequireAdmin />}>
        <Route path="*" element={<ExcelWorkspace />} />
      </Route>
    </Routes>
  );
}

/** Import (preview, per-row choices, one-transaction commit) and the four-sheet export. */
function ExcelWorkspace() {
  const { t } = useTranslation('excel');
  const [tab, setTab] = useState<Tab>('import');
  return (
    <section className="mx-auto max-w-5xl px-4 py-6">
      <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-50">{t('title')}</h1>
      <p className="mt-1 text-slate-600 dark:text-slate-300">{t('description')}</p>

      <div role="tablist" aria-label={t('tabs.label')} className="mt-5 flex gap-2 border-b border-slate-200 dark:border-slate-700">
        {(['import', 'export'] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`excel-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`excel-panel-${id}`}
            onClick={() => setTab(id)}
            className={`min-h-12 border-b-4 px-5 text-base font-semibold transition-colors ${
              tab === id
                ? 'border-indigo-600 text-indigo-700 dark:border-indigo-400 dark:text-indigo-300'
                : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-slate-50'
            }`}
          >
            {t(`tabs.${id}`)}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`excel-panel-${tab}`} aria-labelledby={`excel-tab-${tab}`} className="pt-5">
        <Suspense fallback={<Spinner className="mx-auto size-8" />}>{tab === 'import' ? <ImportPanel /> : <ExportPanel />}</Suspense>
      </div>
    </section>
  );
}
