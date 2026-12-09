import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { createCountSessionSchema } from '@stockcounter/shared';
import { useActiveSession } from '../../api/sessions';
import { isApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Field, inputClass } from '../../components/ui/Field';
import { Sheet } from '../../components/ui/Sheet';
import { useFormatters } from '../products/kit/format';
import { Notice } from '../products/kit/states';
import { useClientOp } from '../products/kit/useClientOp';
import { useStableCallback } from '../products/kit/useStableCallback';
import { useCreateSession, useSessionsList } from './api';
import { useStatusLabel } from './StatusBadge';

export interface CreateSessionSheetProps {
  open: boolean;
  onClose: () => void;
  /** Preselect the session to clone (its products come with quantity 0). */
  copyFromSessionId?: string | undefined;
}

/** Start a new inventory session, empty or cloned from an earlier one. The body is mounted only while open. */
export function CreateSessionSheet(props: CreateSessionSheetProps) {
  const { t } = useTranslation('sessions');
  const stableClose = useStableCallback(props.onClose);
  return (
    <Sheet open={props.open} onClose={stableClose} title={t('create.title')}>
      <CreateBody {...props} />
    </Sheet>
  );
}

function CreateBody({ onClose, copyFromSessionId }: CreateSessionSheetProps) {
  const { t } = useTranslation('sessions');
  const fmt = useFormatters();
  const statusLabel = useStatusLabel();
  const errorMessage = useErrorMessage();
  const navigate = useNavigate();
  const op = useClientOp();
  const create = useCreateSession();
  const { data: active } = useActiveSession();
  const previous = useSessionsList({ pageSize: 100 });
  const [name, setName] = useState(() => t('create.defaultName', { date: fmt.date(new Date()) }));
  const [copyFrom, setCopyFrom] = useState(copyFromSessionId ?? '');
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const body = { name: name.trim(), ...(copyFrom ? { copyFromSessionId: copyFrom } : {}) };
    const valid = createCountSessionSchema.omit({ clientOpId: true }).safeParse(body);
    if (!valid.success) {
      setNameError(t('create.errors.name'));
      return;
    }
    setNameError(undefined);
    setError(null);
    try {
      const { session } = await create.mutateAsync({ clientOpId: op.idFor(JSON.stringify(body)), ...body });
      op.settle();
      onClose();
      void navigate(`/sessions/${session.id}`);
    } catch (err) {
      if (!isApiError(err, 'NETWORK')) op.settle();
      setError(errorMessage(err));
    }
  };

  const blocked = active !== undefined && active !== null;

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
      {blocked ? (
        <Notice tone="warning" role="alert">
          {t('create.activeExists', { name: active.name })}{' '}
          <Link to={`/sessions/${active.id}`} onClick={onClose} className="font-bold underline">
            {t('create.openActive')}
          </Link>
        </Notice>
      ) : null}

      <Field
        label={t('create.name')}
        value={name}
        onChange={(e) => setName(e.target.value)}
        error={nameError}
        maxLength={120}
        autoComplete="off"
        disabled={create.isPending}
      />

      <div>
        <label htmlFor="copy-from" className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
          {t('create.copyFrom')}
        </label>
        <select id="copy-from" value={copyFrom} onChange={(e) => setCopyFrom(e.target.value)} className={inputClass} disabled={create.isPending}>
          <option value="">{t('create.startEmpty')}</option>
          {(previous.data?.items ?? []).map((session) => (
            <option key={session.id} value={session.id}>
              {session.name} · {statusLabel(session.status)} · {t('create.productsCount', { count: session.totals.productCount, formatted: fmt.number(session.totals.productCount) })}
            </option>
          ))}
        </select>
        <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400">{copyFrom ? t('create.copyHint') : t('create.emptyHint')}</p>
      </div>

      {error ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}

      <div className="grid gap-2 sm:grid-cols-2">
        <Button type="submit" size="lg" loading={create.isPending} disabled={blocked}>
          {t('create.submit')}
        </Button>
        <Button size="lg" variant="secondary" disabled={create.isPending} onClick={onClose}>
          {t('create.cancel')}
        </Button>
      </div>
    </form>
  );
}
