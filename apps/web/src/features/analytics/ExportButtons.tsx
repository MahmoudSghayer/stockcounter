import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AnalyticsReport, Locale } from '@stockcounter/shared';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { downloadReport } from './api';
import type { FilterQuery } from './api';

/**
 * One button per Excel report (SPEC §11G). Each downloads the report for the CURRENT filter; the server writes a
 * REPORT_EXPORT audit event for every download. Hebrew sessions get Hebrew labels and a right-to-left workbook.
 */
export function ExportButtons({
  reports,
  query,
  lang,
  userId,
}: {
  reports: readonly AnalyticsReport[];
  query: FilterQuery;
  lang: Locale;
  userId?: string;
}) {
  const { t } = useTranslation('analytics');
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState<AnalyticsReport | null>(null);
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const run = async (report: AnalyticsReport) => {
    setBusy(report);
    setStatus(null);
    try {
      const file = await downloadReport({ report, query, lang, ...(userId ? { userId } : {}) });
      setStatus({ kind: 'ok', text: t('export.done', { file }) });
    } catch (error) {
      setStatus({ kind: 'error', text: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-label={t('export.title')} className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {reports.map((report) => (
          <Button key={report} variant="secondary" loading={busy === report} disabled={busy !== null} onClick={() => void run(report)}>
            {t(`export.reports.${report}`)}
          </Button>
        ))}
      </div>
      {status ? (
        <p role={status.kind === 'error' ? 'alert' : 'status'} className={status.kind === 'error' ? 'text-sm font-medium text-red-600 dark:text-red-400' : 'text-sm text-emerald-700 dark:text-emerald-400'}>
          {status.text}
        </p>
      ) : null}
    </section>
  );
}
