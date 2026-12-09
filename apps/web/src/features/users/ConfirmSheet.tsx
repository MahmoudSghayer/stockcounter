import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/Button';
import { Sheet } from '../../components/ui/Sheet';

export interface ConfirmSheetProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  /** A destructive action (deactivate, revoke) gets the red button. */
  danger?: boolean;
  loading?: boolean;
  /** Error from the last attempt, already translated. */
  error?: string | null;
  onConfirm: () => void;
  onClose: () => void;
}

/** "Are you sure?" sheet: explains what will happen, and only the confirm button does it. */
export function ConfirmSheet({ open, title, message, confirmLabel, danger = false, loading = false, error, onConfirm, onClose }: ConfirmSheetProps) {
  const { t } = useTranslation('common');
  return (
    <Sheet open={open} onClose={onClose} title={title}>
      <p className="text-slate-700 dark:text-slate-200">{message}</p>
      {error ? (
        <p role="alert" className="mt-3 text-sm font-medium text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}
      <div className="mt-5 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <Button variant="secondary" onClick={onClose} disabled={loading}>
          {t('cancel')}
        </Button>
        <Button variant={danger ? 'danger' : 'primary'} onClick={onConfirm} loading={loading}>
          {confirmLabel}
        </Button>
      </div>
    </Sheet>
  );
}
