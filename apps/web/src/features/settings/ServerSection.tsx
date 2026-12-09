import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Spinner } from '../../components/Spinner';
import { Button } from '../../components/ui/Button';
import { Sheet } from '../../components/ui/Sheet';
import { restartRuntime, restartServer, useRestartAvailability, waitUntilRestarted } from './api';
import { Card } from './controls';

type Phase = 'confirm' | 'sending' | 'restarting' | 'failed';

/** "Restart server": loads a new build without Windows administrator rights (the launcher starts the server again). */
export function ServerSection() {
  const { t } = useTranslation('settings');
  const availability = useRestartAvailability();
  const [open, setOpen] = useState(false);
  const available = availability.data?.available === true;

  return (
    <Card title={t('server.heading')} description={t('server.intro')}>
      <Button variant="secondary" disabled={!available} onClick={() => setOpen(true)}>
        {t('server.restart')}
      </Button>
      {availability.data?.available === false ? (
        <p className="text-sm text-amber-800 dark:text-amber-200">{t('server.unavailable')}</p>
      ) : null}
      {open ? <RestartSheet onClose={() => setOpen(false)} /> : null}
    </Card>
  );
}

function RestartSheet({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('settings');
  const errorMessage = useErrorMessage();
  const [phase, setPhase] = useState<Phase>('confirm');
  const [error, setError] = useState<string | null>(null);
  const waiting = useRef<AbortController | null>(null);
  // Leaving the page stops the polling.
  useEffect(() => () => waiting.current?.abort(), []);

  async function run(): Promise<void> {
    setPhase('sending');
    setError(null);
    try {
      await restartServer();
    } catch (failure) {
      setError(errorMessage(failure));
      setPhase('confirm');
      return;
    }
    setPhase('restarting');
    const controller = new AbortController();
    waiting.current = controller;
    const back = await waitUntilRestarted(controller.signal);
    if (controller.signal.aborted) return;
    if (back) restartRuntime.reload();
    else setPhase('failed');
  }

  const busy = phase === 'sending' || phase === 'restarting';
  return (
    <Sheet open onClose={busy ? () => undefined : onClose} title={t('server.confirmTitle')}>
      <div className="space-y-4">
        {phase === 'confirm' || phase === 'sending' ? (
          <>
            <p className="text-base text-slate-700 dark:text-slate-200">{t('server.confirmBody')}</p>
            {error ? (
              <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-medium text-red-800 dark:bg-red-950/40 dark:text-red-200">
                {error}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-3">
              <Button variant="danger" loading={phase === 'sending'} onClick={() => void run()}>
                {t('server.confirm')}
              </Button>
              <Button variant="secondary" disabled={phase === 'sending'} onClick={onClose}>
                {t('server.cancel')}
              </Button>
            </div>
          </>
        ) : null}
        {phase === 'restarting' ? (
          <p role="status" className="flex items-center gap-3 text-base font-medium">
            <Spinner className="size-6" /> {t('server.restarting')}
          </p>
        ) : null}
        {phase === 'failed' ? (
          <>
            <p role="alert" className="rounded-xl bg-amber-50 p-3 text-sm font-medium text-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
              {t('server.failed')}
            </p>
            <Button onClick={() => restartRuntime.reload()}>{t('server.reload')}</Button>
          </>
        ) : null}
      </div>
    </Sheet>
  );
}
