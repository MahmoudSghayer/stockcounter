import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { CountSessionDto } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Field } from '../../components/ui/Field';
import { Sheet } from '../../components/ui/Sheet';
import { Notice } from '../products/kit/states';
import { useClientOp } from '../products/kit/useClientOp';
import { useStableCallback } from '../products/kit/useStableCallback';
import { useTrashSession } from './api';

export interface DeleteSessionSheetProps {
  /** The session to move to the trash; `null` closes the sheet. */
  session: CountSessionDto | null;
  onClose: () => void;
  onDeleted?: ((session: CountSessionDto) => void) | undefined;
}

/** "Delete" = move to the trash. The administrator has to type the session's name first. */
export function DeleteSessionSheet({ session, onClose, onDeleted }: DeleteSessionSheetProps) {
  const { t } = useTranslation('sessions');
  const stableClose = useStableCallback(onClose);
  return (
    <Sheet open={session !== null} onClose={stableClose} title={t('delete.title')}>
      {session ? <DeleteBody session={session} onClose={onClose} onDeleted={onDeleted} /> : null}
    </Sheet>
  );
}

function DeleteBody({ session, onClose, onDeleted }: DeleteSessionSheetProps & { session: CountSessionDto }) {
  const { t } = useTranslation('sessions');
  const errorMessage = useErrorMessage();
  const op = useClientOp();
  const trash = useTrashSession();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const matches = typed.trim() === session.name.trim();

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!matches || trash.isPending) return;
    setError(null);
    try {
      await trash.mutateAsync({ id: session.id, kind: 'delete', clientOpId: op.idFor(`${session.id}:delete`) });
      op.settle();
      onClose();
      onDeleted?.(session);
    } catch (err) {
      if (!isApiError(err, 'NETWORK')) op.settle();
      setError(errorMessage(err));
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
      <p className="text-base text-slate-700 dark:text-slate-200">{t('delete.body', { name: session.name })}</p>
      <Field
        label={t('delete.typeName')}
        hint={session.name}
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        autoComplete="off"
        dir="auto"
        disabled={trash.isPending}
      />
      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}
      <div className="grid gap-2 sm:grid-cols-2">
        <Button type="submit" size="lg" variant="danger" loading={trash.isPending} disabled={!matches}>
          {t('delete.confirm')}
        </Button>
        <Button size="lg" variant="secondary" disabled={trash.isPending} onClick={onClose}>
          {t('delete.cancel')}
        </Button>
      </div>
    </form>
  );
}
