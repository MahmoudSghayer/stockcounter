import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { UPCITEMDB_MAX_DAILY_BUDGET } from '@stockcounter/shared';
import type { ReferenceLiveSource, ReferenceStatusResponse } from '@stockcounter/shared';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { inputClass } from '../../components/ui/Field';
import { cn } from '../../components/ui/cn';
import { useLiveSwitch } from './api';
import { Switch } from './Switch';

const CARD = 'rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-slate-900';

/** A live source's "N of M calls used today" line and the form that changes M. */
function DailyBudget({
  used,
  limit,
  max,
  pending,
  onSave,
}: {
  used: number;
  limit: number;
  max: number;
  pending: boolean;
  onSave: (dailyBudget: number, done: () => void) => void;
}) {
  const { t } = useTranslation('reference-data');
  const [draft, setDraft] = useState<string | null>(null);
  const value = draft ?? String(limit);
  const parsed = Number(value);
  const valid = value.trim() !== '' && Number.isInteger(parsed) && parsed >= 0 && parsed <= max;

  return (
    <>
      <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">{t('live.budgetUsed', { used, limit })}</p>
      <form
        className="mt-3 flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) onSave(parsed, () => setDraft(null));
        }}
      >
        <label className="block flex-1 text-sm font-medium text-slate-700 dark:text-slate-200">
          {t('live.budget')}
          <input
            type="number"
            inputMode="numeric"
            min={0}
            max={max}
            step={1}
            value={value}
            onChange={(event) => setDraft(event.target.value)}
            className={cn(inputClass, 'ltr-isolate mt-1.5')}
          />
        </label>
        <Button type="submit" variant="secondary" disabled={!valid || draft === null} loading={pending}>
          {t('live.saveBudget')}
        </Button>
      </form>
    </>
  );
}

/** The live (never stored) sources: BarcodeOfIsrael's API, WizStore's and UPCitemdb's, the last two with a daily budget. */
export function LiveSources({ live }: { live: ReferenceStatusResponse['live'] }) {
  const { t } = useTranslation('reference-data');
  const errorMessage = useErrorMessage();
  const mutation = useLiveSwitch();
  // A server that has not been restarted since the last update does not send this block yet.
  const upcitemdb = (live as Partial<ReferenceStatusResponse['live']>).upcitemdb;

  const toggle = (id: ReferenceLiveSource, enabled: boolean): void => mutation.mutate({ id, body: { enabled } });
  const saveBudget = (id: ReferenceLiveSource, dailyBudget: number, done: () => void): void =>
    mutation.mutate({ id, body: { dailyBudget } }, { onSuccess: done });

  return (
    <section aria-labelledby="live-heading" className="mt-8">
      <h2 id="live-heading" className="text-xl font-bold text-slate-900 dark:text-slate-50">
        {t('live.heading')}
      </h2>
      <ul className="mt-3 grid gap-4 md:grid-cols-2">
        <li className={CARD} data-testid="live-boi">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-50">{t('live.boi.name')}</h3>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{t('live.boi.description')}</p>
            </div>
            <Switch checked={live.barcodeOfIsrael.enabled} onChange={(next) => toggle('barcodeOfIsrael', next)} label={t('live.boi.name')} disabled={mutation.isPending} />
          </div>
        </li>

        <li className={CARD} data-testid="live-wizstore">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-50">{t('live.wizstore.name')}</h3>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{t('live.wizstore.description')}</p>
            </div>
            <Switch checked={live.wizstore.enabled} onChange={(next) => toggle('wizstore', next)} label={t('live.wizstore.name')} disabled={mutation.isPending} />
          </div>
          <p
            className={cn(
              'mt-3 inline-flex rounded-full px-3 py-1 text-sm font-medium',
              live.wizstore.keyConfigured
                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
            )}
          >
            {live.wizstore.keyConfigured ? t('live.keyConfigured') : t('live.keyMissing')}
          </p>
          <DailyBudget
            used={live.wizstore.usedToday}
            limit={live.wizstore.dailyBudget}
            max={1000}
            pending={mutation.isPending}
            onSave={(dailyBudget, done) => saveBudget('wizstore', dailyBudget, done)}
          />
        </li>

        {upcitemdb ? (
          <li className={CARD} data-testid="live-upcitemdb">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-50">{t('live.upcitemdb.name')}</h3>
                <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{t('live.upcitemdb.description')}</p>
              </div>
              <Switch checked={upcitemdb.enabled} onChange={(next) => toggle('upcitemdb', next)} label={t('live.upcitemdb.name')} disabled={mutation.isPending} />
            </div>
            <DailyBudget
              used={upcitemdb.usedToday}
              limit={upcitemdb.dailyBudget}
              max={UPCITEMDB_MAX_DAILY_BUDGET}
              pending={mutation.isPending}
              onSave={(dailyBudget, done) => saveBudget('upcitemdb', dailyBudget, done)}
            />
          </li>
        ) : null}
      </ul>
      {mutation.error ? (
        <p role="alert" className="mt-3 text-sm font-medium text-red-600 dark:text-red-400">
          {errorMessage(mutation.error)}
        </p>
      ) : null}
    </section>
  );
}
