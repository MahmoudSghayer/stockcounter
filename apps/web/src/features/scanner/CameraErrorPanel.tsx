import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import type { CameraErrorKind } from './cameraErrors';

/**
 * What the person sees when the LIVE camera cannot start: WHAT is wrong and WHAT to do, per cause (permission denied, no
 * camera, camera busy, unsupported browser). The phone's own camera app is never used; "Try again" and the manual barcode
 * entry (below the panel) are the ways on.
 */
export function CameraErrorPanel({ kind, onRetry }: { kind: CameraErrorKind; onRetry: () => void }) {
  const { t } = useTranslation('scanner');
  return (
    <section
      role="alert"
      className="space-y-4 rounded-3xl border-2 border-amber-400 bg-amber-50 p-5 text-amber-950 dark:border-amber-500 dark:bg-amber-950/40 dark:text-amber-50"
    >
      <h2 className="flex items-start gap-3 text-lg font-bold">
        <Icon name="alert" className="mt-0.5 size-6 shrink-0" />
        <span>{t(`errors.${kind}.title`)}</span>
      </h2>
      <p>{t(`errors.${kind}.body`)}</p>

      {kind === 'denied' ? (
        <ul className="space-y-2 text-sm">
          <li>{t('errors.denied.android')}</li>
          <li>{t('errors.denied.iphone')}</li>
        </ul>
      ) : null}

      <Button size="lg" fullWidth onClick={onRetry}>
        {t('camera.retry')}
      </Button>
      <p className="text-sm opacity-80">{t('errors.manualInstead')}</p>
    </section>
  );
}
