import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { downloadNotebook } from './api';
import { SessionSelect, useSessionChoice } from './SessionSelect';

/**
 * The owner's printable count book: the count written into their own Excel template (35 rows per sheet).
 * It has its own tab so it is found at a glance, not at the bottom of the workbook export.
 */
export function NotebookPanel({ initialSessionId }: { initialSessionId?: string }) {
  const { t } = useTranslation('excel');
  const errorMessage = useErrorMessage();
  const choice = useSessionChoice(initialSessionId);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  async function download(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const name = await downloadNotebook(choice.sessionId);
      setMessage({ kind: 'ok', text: t('export.notebook.done', { name }) });
    } catch (failure) {
      setMessage({ kind: 'error', text: errorMessage(failure) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-5" data-testid="notebook-export">
      <header>
        <h2 className="text-xl font-bold">{t('export.notebook.heading')}</h2>
        <p className="mt-1 text-slate-600 dark:text-slate-300">{t('export.notebook.intro')}</p>
      </header>

      {choice.isFetched && choice.items.length === 0 ? (
        <p role="status" className="rounded-xl bg-amber-50 p-4 text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
          {t('export.noSessions')}
        </p>
      ) : (
        <>
          <SessionSelect choice={choice} id="excel-notebook-session" />
          <Button size="lg" loading={busy} disabled={choice.sessionId === ''} onClick={() => void download()}>
            {busy ? t('export.notebook.preparing') : t('export.notebook.download')}
          </Button>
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
