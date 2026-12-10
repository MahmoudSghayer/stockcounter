import { useTranslation } from 'react-i18next';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Spinner } from '../../components/Spinner';
import { useSettings } from './api';
import { BackupSection } from './BackupSection';
import { NetworkSection } from './NetworkSection';
import { GeneralSection, ReferenceSection } from './sections';
import { ServerSection } from './ServerSection';

/** Admin Settings: backups (schedule, retention, manual backup, restore), general, the reference sources and the server restart. */
export default function SettingsPage() {
  const { t } = useTranslation('settings');
  const errorMessage = useErrorMessage();
  const settings = useSettings();
  return (
    <section className="mx-auto max-w-4xl space-y-5 px-4 py-6">
      <header>
        <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-50">{t('title')}</h1>
        <p className="mt-1 text-slate-600 dark:text-slate-300">{t('description')}</p>
      </header>

      {settings.isLoading ? (
        <p role="status" className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
          <Spinner className="size-5" /> {t('loading')}
        </p>
      ) : null}
      {settings.error ? (
        <div role="alert" className="rounded-xl bg-red-50 p-4 text-red-800 dark:bg-red-950/40 dark:text-red-200">
          <p className="font-semibold">{t('errors.load')}</p>
          <p className="text-sm">{errorMessage(settings.error)}</p>
          <Button variant="secondary" className="mt-3" onClick={() => void settings.refetch()}>
            ↻
          </Button>
        </div>
      ) : null}

      {settings.data ? (
        <>
          <BackupSection settings={settings.data} />
          <GeneralSection settings={settings.data} />
          <NetworkSection settings={settings.data} />
          <ReferenceSection settings={settings.data} />
          <ServerSection />
        </>
      ) : null}
    </section>
  );
}
