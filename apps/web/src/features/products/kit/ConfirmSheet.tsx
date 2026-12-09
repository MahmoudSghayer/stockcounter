import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../../components/ui/Button';
import { Sheet } from '../../../components/ui/Sheet';
import { inputClass } from '../../../components/ui/Field';
import { cn } from '../../../components/ui/cn';
import { Notice } from './states';
import { useStableCallback } from './useStableCallback';

export interface ConfirmSheetProps {
  open: boolean;
  title: string;
  description?: ReactNode;
  confirmLabel: string;
  tone?: 'primary' | 'danger';
  /** Shows an optional "reason" box; the text is passed to `onConfirm`. */
  reasonLabel?: string;
  busy?: boolean;
  /** Already translated server error, shown above the buttons. */
  error?: ReactNode;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}

/**
 * A confirmation step for destructive or state-changing actions (complete/reopen/archive a session, remove a pack link).
 * The inner body is mounted only while open, so the reason box starts empty on every open.
 */
export function ConfirmSheet(props: ConfirmSheetProps) {
  const { open, title, onClose } = props;
  const stableClose = useStableCallback(onClose);
  return (
    <Sheet open={open} onClose={stableClose} title={title}>
      <ConfirmBody {...props} />
    </Sheet>
  );
}

function ConfirmBody({ description, confirmLabel, tone = 'primary', reasonLabel, busy = false, error, onConfirm, onClose }: ConfirmSheetProps) {
  const { t } = useTranslation('products');
  const [reason, setReason] = useState('');
  return (
    <div className="space-y-4">
      {description ? <div className="text-base text-slate-700 dark:text-slate-200">{description}</div> : null}
      {reasonLabel ? (
        <div>
          <label htmlFor="confirm-reason" className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
            {reasonLabel}
          </label>
          <textarea
            id="confirm-reason"
            rows={2}
            maxLength={500}
            value={reason}
            disabled={busy}
            onChange={(e) => setReason(e.target.value)}
            className={cn(inputClass, 'py-3')}
          />
        </div>
      ) : null}
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-2">
        <Button size="lg" variant={tone === 'danger' ? 'danger' : 'primary'} loading={busy} onClick={() => onConfirm(reason.trim())}>
          {confirmLabel}
        </Button>
        <Button size="lg" variant="secondary" disabled={busy} onClick={onClose}>
          {t('kit.cancel')}
        </Button>
      </div>
    </div>
  );
}
