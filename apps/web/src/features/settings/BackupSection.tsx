import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { BackupDto, Locale, RestoreResultDto, SettingsResponse } from '@stockcounter/shared';
import { ApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { inputClass } from '../../components/ui/Field';
import { Sheet } from '../../components/ui/Sheet';
import { Spinner } from '../../components/Spinner';
import { createBackup, formatBytes, inspectBackup, isolate, restoreBackup, runIntegrityCheck, settingsKeys, useBackups } from './api';
import { Card, SaveBar, TextSetting, Toggle, useSectionForm } from './controls';

const SCHEDULE_KEYS = ['backup.enabled', 'backup.intervalHours', 'backup.keepLast', 'backup.keepDaily'] as const;

/** Backups: status, schedule and retention, a manual backup, the list, and the guarded restore. */
export function BackupSection({ settings }: { settings: SettingsResponse }) {
  const { t, i18n } = useTranslation('settings');
  const locale: Locale = i18n.resolvedLanguage === 'en' ? 'en' : 'he';
  const errorMessage = useErrorMessage();
  const queryClient = useQueryClient();
  const backups = useBackups();
  const form = useSectionForm(settings, SCHEDULE_KEYS);
  const [note, setNote] = useState('');
  const [working, setWorking] = useState<'backup' | 'check' | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [restoreFile, setRestoreFile] = useState<string | null>(null);

  const status = backups.data?.status;
  const time = (iso: string | null | undefined): string => (iso ? isolate(new Date(iso).toLocaleString(locale)) : '');

  async function backupNow(): Promise<void> {
    setWorking('backup');
    setMessage(null);
    try {
      const { backup, pruned } = await createBackup(note.trim() || undefined);
      setNote('');
      const text = [
        backup.integrityOk === false ? t('backup.actions.failedCheck') : t('backup.actions.created', { file: backup.file }),
        pruned.length > 0 ? t('backup.actions.pruned', { count: pruned.length }) : '',
      ]
        .filter(Boolean)
        .join(' ');
      setMessage({ kind: backup.integrityOk === false ? 'error' : 'ok', text });
      await queryClient.invalidateQueries({ queryKey: settingsKeys.backups });
    } catch (failure) {
      setMessage({ kind: 'error', text: errorMessage(failure) });
    } finally {
      setWorking(null);
    }
  }

  async function checkNow(): Promise<void> {
    setWorking('check');
    setMessage(null);
    try {
      const result = await runIntegrityCheck();
      setMessage(result.ok ? { kind: 'ok', text: t('backup.actions.checkOk') } : { kind: 'error', text: t('backup.actions.checkBad', { message: result.message ?? '' }) });
      await queryClient.invalidateQueries({ queryKey: settingsKeys.backups });
    } catch (failure) {
      setMessage({ kind: 'error', text: errorMessage(failure) });
    } finally {
      setWorking(null);
    }
  }

  const integrity = status?.integrity;
  return (
    <Card title={t('backup.heading')} description={t('backup.intro')}>
      {status?.maintenance ? (
        <p role="alert" className="rounded-xl bg-amber-100 p-3 font-semibold text-amber-900 dark:bg-amber-950/60 dark:text-amber-100">
          {t('backup.maintenance')}
        </p>
      ) : null}

      {status ? (
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-slate-500 dark:text-slate-400">{t('backup.status.lastBackup')}</dt>
            <dd className="font-medium">{status.lastBackupAt ? time(status.lastBackupAt) : t('backup.status.never')}</dd>
          </div>
          <div>
            <dt className="text-slate-500 dark:text-slate-400">{t('backup.status.next')}</dt>
            <dd className="font-medium">{!status.enabled ? t('backup.status.off') : status.nextBackupAt && new Date(status.nextBackupAt) > new Date() ? time(status.nextBackupAt) : t('backup.status.now')}</dd>
          </div>
          <div>
            <dd className="font-medium">{t('backup.status.count', { count: status.backupCount, size: formatBytes(status.totalSizeBytes, locale) })}</dd>
            <dd className="text-slate-500 dark:text-slate-400">{t('backup.status.database', { size: formatBytes(status.databaseSizeBytes, locale) })}</dd>
          </div>
          <div>
            <dt className="text-slate-500 dark:text-slate-400">{t('backup.status.folder')}</dt>
            <dd className="ltr-isolate break-all font-mono text-xs">{status.backupsDir}</dd>
          </div>
          <div className="sm:col-span-2">
            {integrity?.ok === null || integrity === undefined ? (
              <p className="text-slate-600 dark:text-slate-300">{t('backup.status.integrityNever')}</p>
            ) : integrity.ok ? (
              <p className="font-medium text-emerald-700 dark:text-emerald-300">
                {t('backup.status.integrityOk')} · {t('backup.status.integrityAt', { time: time(integrity.lastCheckAt) })}
              </p>
            ) : (
              <p role="alert" className="font-semibold text-red-700 dark:text-red-300">
                {t('backup.status.integrityBad', { message: integrity.message ?? '' })}
              </p>
            )}
            {status.running ? <p className="text-slate-600 dark:text-slate-300">{t('backup.status.running')}</p> : null}
            {status.lastError ? (
              <p role="alert" className="text-red-700 dark:text-red-300">
                {t('backup.status.lastError', { time: time(status.lastError.at), message: status.lastError.message })}
              </p>
            ) : null}
          </div>
        </dl>
      ) : backups.isLoading ? (
        <Spinner />
      ) : null}

      <div className="rounded-xl bg-slate-50 p-4 dark:bg-slate-800/60">
        <h3 className="font-semibold">{t('backup.schedule.heading')}</h3>
        <div className="mt-3 space-y-4">
          <Toggle label={t('backup.schedule.enabled')} checked={form.flag('backup.enabled')} onChange={(v) => form.setFlag('backup.enabled', v)} />
          <div className="grid gap-4 sm:grid-cols-3">
            <TextSetting label={t('backup.schedule.interval')} hint={t('backup.schedule.intervalHint')} inputMode="decimal" value={form.text('backup.intervalHours')} onChange={(v) => form.setText('backup.intervalHours', v)} />
            <TextSetting label={t('backup.schedule.keepLast')} inputMode="numeric" value={form.text('backup.keepLast')} onChange={(v) => form.setText('backup.keepLast', v)} />
            <TextSetting label={t('backup.schedule.keepDaily')} inputMode="numeric" value={form.text('backup.keepDaily')} onChange={(v) => form.setText('backup.keepDaily', v)} />
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400">{t('backup.schedule.keepHint')}</p>
          <SaveBar form={form} />
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-56 flex-1">
          <label htmlFor="backup-note" className="mb-1.5 block text-sm font-medium">
            {t('backup.actions.note')}
          </label>
          <input id="backup-note" className={inputClass} value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
        </div>
        <Button loading={working === 'backup'} disabled={working !== null || status?.maintenance} onClick={() => void backupNow()}>
          {working === 'backup' ? t('backup.actions.backingUp') : t('backup.actions.backupNow')}
        </Button>
        <Button variant="secondary" loading={working === 'check'} disabled={working !== null} onClick={() => void checkNow()}>
          {working === 'check' ? t('backup.actions.checking') : t('backup.actions.checkNow')}
        </Button>
      </div>
      {message ? (
        <p
          role={message.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-xl p-3 text-sm font-medium ${message.kind === 'error' ? 'bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200' : 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100'}`}
        >
          {message.text}
        </p>
      ) : null}

      <div>
        <h3 className="mb-2 font-semibold">{t('backup.list.heading')}</h3>
        {backups.data && backups.data.items.length === 0 ? <p className="text-slate-500">{t('backup.list.empty')}</p> : null}
        {backups.data && backups.data.items.length > 0 ? (
          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-700">
            <table className="w-full min-w-[44rem] text-start text-sm">
              <thead className="bg-slate-100 text-xs uppercase tracking-wide text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                <tr>
                  {(['file', 'kind', 'time', 'size', 'integrity', 'by', 'note'] as const).map((column) => (
                    <th key={column} scope="col" className="px-3 py-2 text-start font-semibold">
                      {t(`backup.list.${column}`)}
                    </th>
                  ))}
                  <th scope="col" className="px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
                {backups.data.items.map((item: BackupDto) => (
                  <tr key={item.file}>
                    <td className="ltr-isolate px-3 py-2 font-mono text-xs">{item.file}</td>
                    <td className="px-3 py-2">{t(`backup.list.kinds.${item.kind}`)}</td>
                    <td className="px-3 py-2">{time(item.createdAt)}</td>
                    <td className="px-3 py-2 tabular-nums">{formatBytes(item.sizeBytes, locale)}</td>
                    <td className="px-3 py-2">
                      {item.integrityOk === null ? (
                        <span className="text-slate-500">{t('backup.list.integrityUnknown')}</span>
                      ) : item.integrityOk ? (
                        <span className="font-medium text-emerald-700 dark:text-emerald-300">{t('backup.list.integrityOk')}</span>
                      ) : (
                        <span className="font-semibold text-red-700 dark:text-red-300">{t('backup.list.integrityBad')}</span>
                      )}
                    </td>
                    <td className="px-3 py-2">{item.createdByName ?? ''}</td>
                    <td className="max-w-48 truncate px-3 py-2" title={item.note ?? ''}>
                      {item.note ?? ''}
                    </td>
                    <td className="px-3 py-2 text-end">
                      <Button variant="secondary" className="min-h-10 px-3 text-sm" disabled={status?.maintenance || status?.running} onClick={() => setRestoreFile(item.file)}>
                        {t('backup.list.restore')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      {restoreFile ? <RestoreSheet file={restoreFile} locale={locale} onClose={() => setRestoreFile(null)} /> : null}
    </Card>
  );
}

function RestoreSheet({ file, locale, onClose }: { file: string; locale: Locale; onClose: () => void }) {
  const { t } = useTranslation('settings');
  const errorMessage = useErrorMessage();
  const inspection = useQuery({ queryKey: settingsKeys.inspect(file), queryFn: () => inspectBackup(file), retry: false });
  const [confirmed, setConfirmed] = useState(false);
  const [phase, setPhase] = useState<'idle' | 'running' | 'done' | 'failed'>('idle');
  const [result, setResult] = useState<RestoreResultDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const data = inspection.data;

  async function run(): Promise<void> {
    setPhase('running');
    setError(null);
    try {
      setResult(await restoreBackup(file));
      setPhase('done');
      // No refetch here: after a restore this login may no longer exist in the restored data, and the app signs the
      // user out on the first 401. The result stays on screen until they press the button (reload).
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status === 422 ? failure.message : errorMessage(failure));
      setPhase('failed');
    }
  }

  return (
    <Sheet open onClose={phase === 'running' ? () => undefined : onClose} title={t('backup.restore.title')}>
      <p className="ltr-isolate font-mono text-sm">{file}</p>
      {inspection.isLoading ? (
        <p className="mt-3 flex items-center gap-2">
          <Spinner className="size-5" /> {t('backup.restore.loading')}
        </p>
      ) : null}
      {data ? (
        <div className="mt-3 space-y-2 text-sm">
          <p>{t('backup.restore.contains', { users: data.counts.users, sessions: data.counts.countSessions, products: data.counts.products, events: data.counts.auditEvents })}</p>
          {data.newestAuditEventAt ? <p>{t('backup.restore.newest', { time: isolate(new Date(data.newestAuditEventAt).toLocaleString(locale)) })}</p> : null}
          {data.migrations.pending.length > 0 ? <p>{t('backup.restore.pending', { count: data.migrations.pending.length })}</p> : null}
          {data.problem ? (
            <p role="alert" className="rounded-xl bg-red-50 p-3 font-semibold text-red-800 dark:bg-red-950/40 dark:text-red-200">
              {t('backup.restore.problem', { problem: data.problem })}
            </p>
          ) : null}
        </div>
      ) : null}
      {inspection.error ? <p role="alert" className="mt-3 text-red-700 dark:text-red-300">{errorMessage(inspection.error)}</p> : null}

      {data?.restorable && phase !== 'done' ? (
        <div className="mt-4 space-y-3">
          <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">{t('backup.restore.warning')}</p>
          <p className="text-sm text-slate-600 dark:text-slate-300">{t('backup.restore.effects')}</p>
          <label className="flex min-h-12 items-center gap-3">
            <input type="checkbox" className="size-5" checked={confirmed} disabled={phase === 'running'} onChange={(e) => setConfirmed(e.target.checked)} />
            <span className="font-medium">{t('backup.restore.confirmCheck')}</span>
          </label>
          <div className="flex flex-wrap gap-3">
            <Button variant="danger" loading={phase === 'running'} disabled={!confirmed} onClick={() => void run()}>
              {phase === 'running' ? t('backup.restore.running') : t('backup.restore.confirm')}
            </Button>
            <Button variant="secondary" disabled={phase === 'running'} onClick={onClose}>
              {t('backup.restore.cancel')}
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'failed' && error ? (
        <p role="alert" className="mt-3 rounded-xl bg-red-50 p-3 text-sm font-medium text-red-800 dark:bg-red-950/40 dark:text-red-200">
          {t('backup.restore.failed', { message: error })}
        </p>
      ) : null}
      {phase === 'done' && result ? (
        <div role="status" className="mt-4 space-y-3 rounded-xl bg-emerald-50 p-4 text-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-100">
          <p className="font-semibold">{t('backup.restore.done', { seconds: Math.max(1, Math.round(result.durationMs / 1000)), file: result.preRestoreFile })}</p>
          {result.signInAgain ? <p>{t('backup.restore.signInAgain')}</p> : null}
          <Button onClick={() => window.location.reload()}>{t('backup.restore.reload')}</Button>
        </div>
      ) : null}
    </Sheet>
  );
}
