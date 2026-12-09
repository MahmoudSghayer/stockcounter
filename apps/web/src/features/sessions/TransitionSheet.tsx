import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { CountSessionDto } from '@stockcounter/shared';
import { ApiError, isApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { ConfirmSheet } from '../products/kit/ConfirmSheet';
import { useClientOp } from '../products/kit/useClientOp';
import { useTransitionSession } from './api';
import type { SessionTransition } from './api';
import { useStatusLabel } from './StatusBadge';

export interface TransitionSheetProps {
  session: CountSessionDto;
  /** The action to confirm; `null` closes the sheet. */
  kind: SessionTransition | null;
  onClose: () => void;
}

/** Confirm completing, reopening or archiving a session. Server refusals (e.g. another session is ACTIVE) are shown in the sheet. */
export function TransitionSheet({ session, kind, onClose }: TransitionSheetProps) {
  const { t } = useTranslation('sessions');
  const errorMessage = useErrorMessage();
  const statusLabel = useStatusLabel();
  const op = useClientOp();
  const transition = useTransitionSession();
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setError(null);
    transition.reset();
    onClose();
  };

  const confirm = async (reason: string): Promise<void> => {
    if (!kind) return;
    setError(null);
    try {
      await transition.mutateAsync({
        id: session.id,
        kind,
        clientOpId: op.idFor(`${session.id}:${kind}:${reason}`),
        ...(reason ? { reason } : {}),
      });
      op.settle();
      close();
    } catch (err) {
      if (!isApiError(err, 'NETWORK')) op.settle();
      // A wrong-state CONFLICT carries the status the session really has ("Only an ACTIVE session can be completed").
      const status = err instanceof ApiError && err.code === 'CONFLICT' ? (err.details as { status?: string } | undefined)?.status : undefined;
      setError(status ? `${errorMessage(err)} ${t('errors.currentStatus', { status: statusLabel(status) })}` : errorMessage(err));
    }
  };

  return (
    <ConfirmSheet
      open={kind !== null}
      title={kind ? t(`transition.${kind}.title`) : ''}
      description={kind ? t(`transition.${kind}.body`, { name: session.name }) : null}
      confirmLabel={kind ? t(`transition.${kind}.confirm`) : ''}
      tone={kind === 'archive' ? 'danger' : 'primary'}
      reasonLabel={t('transition.reason')}
      busy={transition.isPending}
      error={error}
      onConfirm={(reason) => void confirm(reason)}
      onClose={close}
    />
  );
}
