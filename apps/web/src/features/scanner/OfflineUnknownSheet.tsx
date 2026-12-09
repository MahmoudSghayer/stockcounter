import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_QUANTITY } from '@stockcounter/shared';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { Sheet } from '../../components/ui/Sheet';
import { inputClass } from '../../components/ui/Field';
import { cn } from '../../components/ui/cn';

export interface OfflineUnknownSheetProps {
  barcode: string;
  /** Units of this barcode already saved for identifying (earlier scans in this offline stretch). */
  alreadyWaiting: number;
  onSave: (amount: number) => void | Promise<void>;
  onClose: () => void;
}

/**
 * A barcode that is not in the phone's local copy while there is no connection. The worker can still count it: the scan is
 * saved WITH its count in the "to identify" list, and once online it goes through the normal unknown-product flow
 * (suggestions, name, price, unit) and then the count is applied. Nothing is dropped.
 */
export function OfflineUnknownSheet({ barcode, alreadyWaiting, onSave, onClose }: OfflineUnknownSheetProps) {
  const { t } = useTranslation('scanner');
  const [text, setText] = useState('1');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const amount = /^\d{1,7}$/.test(text) ? Number(text) : null;
  const valid = amount !== null && amount >= 1 && amount <= MAX_QUANTITY;
  const bump = (delta: number): void => setText(String(Math.max(1, (amount ?? 1) + delta)));
  const stepClass =
    'inline-flex size-16 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-800 active:bg-slate-200 dark:bg-slate-800 dark:text-slate-100';

  const save = async (): Promise<void> => {
    if (amount === null || !valid) return;
    setSaving(true);
    setFailed(false);
    try {
      await onSave(amount);
    } catch {
      setFailed(true); // the phone could not store it: the sheet stays open so nothing is lost silently
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet open onClose={onClose} title={t('offline.unknown.title')}>
      <div className="space-y-5" data-testid="offline-unknown">
        <p className="rounded-2xl bg-amber-50 p-3 text-sm font-semibold text-amber-900 dark:bg-amber-950/50 dark:text-amber-100">{t('offline.unknown.body')}</p>
        <p className="ltr-isolate text-center text-xl font-bold tabular" dir="ltr">
          {barcode}
        </p>
        {alreadyWaiting > 0 ? <p className="text-center text-sm text-slate-600 dark:text-slate-300">{t('offline.unknown.already', { count: alreadyWaiting })}</p> : null}
        <div>
          <label htmlFor="offline-unknown-count" className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
            {t('offline.unknown.count')}
          </label>
          <div className="flex items-stretch gap-2">
            <button type="button" className={stepClass} onClick={() => bump(-1)} disabled={saving} aria-label="-1">
              <Icon name="minus" className="size-8" />
            </button>
            <input
              id="offline-unknown-count"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              value={text}
              disabled={saving}
              onChange={(e) => setText(e.target.value.replace(/[^\d]/g, ''))}
              className={cn(inputClass, 'min-h-16 text-center text-3xl font-bold tabular')}
              dir="ltr"
            />
            <button type="button" className={stepClass} onClick={() => bump(1)} disabled={saving} aria-label="+1">
              <Icon name="plus" className="size-8" />
            </button>
          </div>
        </div>
        <Button size="lg" fullWidth onClick={() => void save()} loading={saving} disabled={!valid} data-testid="offline-unknown-save">
          {t('offline.unknown.save')}
        </Button>
        {failed ? (
          <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300">
            {t('scan.failed')}
          </p>
        ) : null}
      </div>
    </Sheet>
  );
}
