import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Locale } from '@stockcounter/shared';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { inputClass } from '../../components/ui/Field';
import { downloadExport, downloadNotebook, useExportSessions } from './api';

/** Export any inventory session (the active one is preselected) as the four-sheet workbook. */
export function ExportPanel() {
  const { t, i18n } = useTranslation('excel');
  const uiLocale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  const errorMessage = useErrorMessage();
  const sessions = useExportSessions();
  const [chosenSessionId, setSessionId] = useState('');
  const [lang, setLang] = useState<Locale>(uiLocale);
  const [busy, setBusy] = useState(false);
  const [notebookBusy, setNotebookBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const items = sessions.data?.items ?? [];
  // The chosen session, else the active one, else the newest: derived, so there is no effect to keep in sync.
  const sessionId = items.some((s) => s.id === chosenSessionId) ? chosenSessionId : ((items.find((s) => s.status === 'ACTIVE') ?? items[0])?.id ?? '');

  async function download(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const name = await downloadExport(sessionId, lang);
      setMessage({ kind: 'ok', text: t('export.done', { name }) });
    } catch (failure) {
      setMessage({ kind: 'error', text: errorMessage(failure) });
    } finally {
      setBusy(false);
    }
  }

  async function downloadNotebookFile(): Promise<void> {
    setNotebookBusy(true);
    setMessage(null);
    try {
      const name = await downloadNotebook(sessionId);
      setMessage({ kind: 'ok', text: t('export.notebook.done', { name }) });
    } catch (failure) {
      setMessage({ kind: 'error', text: errorMessage(failure) });
    } finally {
      setNotebookBusy(false);
    }
  }

  const sheetKeys = ['inventory', 'activity', 'summary', 'users'] as const; // administrators only reach this page
  return (
    <section className="space-y-5">
      <header>
        <h2 className="text-xl font-bold">{t('export.heading')}</h2>
        <p className="mt-1 text-slate-600 dark:text-slate-300">{t('export.intro')}</p>
      </header>

      {sessions.isFetched && items.length === 0 ? (
        <p role="status" className="rounded-xl bg-amber-50 p-4 text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
          {t('export.noSessions')}
        </p>
      ) : (
        <>
          <div>
            <label htmlFor="excel-export-session" className="mb-1.5 block text-sm font-medium">
              {t('export.session')}
            </label>
            <select id="excel-export-session" className={`${inputClass} appearance-none pe-8`} value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
              {items.map((session) => (
                <option key={session.id} value={session.id}>
                  {t('export.sessionOption', {
                    name: session.name,
                    status: t(`export.status.${session.status}`),
                    date: new Date(session.createdAt).toLocaleDateString(uiLocale),
                  })}
                </option>
              ))}
            </select>
          </div>

          <fieldset>
            <legend className="mb-1.5 text-sm font-medium">{t('export.language')}</legend>
            <div className="flex flex-wrap gap-3">
              {(['he', 'en'] as const).map((option) => (
                <label key={option} className="flex min-h-12 cursor-pointer items-center gap-2 rounded-xl border border-slate-300 px-4 dark:border-slate-600">
                  <input type="radio" name="excel-export-lang" value={option} checked={lang === option} onChange={() => setLang(option)} className="size-4" />
                  {option === 'he' ? t('export.langHe') : t('export.langEn')}
                </label>
              ))}
            </div>
          </fieldset>

          <div>
            <h3 className="text-sm font-semibold">{t('export.sheetsHeading')}</h3>
            <ol className="mt-1 list-decimal space-y-1 ps-6 text-sm text-slate-600 dark:text-slate-300">
              {sheetKeys.map((key) => (
                <li key={key}>{t(`export.sheets.${key}`)}</li>
              ))}
            </ol>
          </div>

          <Button size="lg" loading={busy} disabled={sessionId === ''} onClick={() => void download()}>
            {busy ? t('export.preparing') : t('export.download')}
          </Button>

          <div className="space-y-3 border-t border-slate-200 pt-5 dark:border-slate-700" data-testid="notebook-export">
            <h3 className="text-lg font-bold">{t('export.notebook.heading')}</h3>
            <p className="text-sm text-slate-600 dark:text-slate-300">{t('export.notebook.intro')}</p>
            <Button size="lg" variant="secondary" loading={notebookBusy} disabled={sessionId === ''} onClick={() => void downloadNotebookFile()}>
              {notebookBusy ? t('export.notebook.preparing') : t('export.notebook.download')}
            </Button>
          </div>
        </>
      )}

      {message ? (
        <p role={message.kind === 'error' ? 'alert' : 'status'} className={`rounded-xl p-3 text-sm font-medium ${message.kind === 'error' ? 'bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200' : 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100'}`}>
          {message.text}
        </p>
      ) : null}
    </section>
  );
}
