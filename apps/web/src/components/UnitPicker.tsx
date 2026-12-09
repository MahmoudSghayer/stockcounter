import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DEFAULT_UNIT_LABEL, MAX_UNIT_DENOMINATOR, UNIT_LABEL_QUICK, isUnitLabel, unitLabelFromDigits } from '@stockcounter/shared';
import { inputClass } from './ui/Field';
import { cn } from './ui/cn';

const isQuick = (value: string | null): boolean => value !== null && (UNIT_LABEL_QUICK as readonly string[]).includes(value);

export interface UnitPickerProps {
  /** The confirmed unit ("1/N"), or null while nothing is confirmed (an older stored label is NOT passed in: the editor must pick a new one). */
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean | undefined;
  error?: string | undefined;
}

/**
 * The unit of measure: three BIG quick buttons (1/1, 1/6, 1/24) and a custom "1/__" where the worker types digits only
 * (1 to 999). 1/1 is highlighted as the default, but nothing is chosen until it is tapped. The label is stored as exactly "1/N"
 * and never changes the quantity math.
 */
export function UnitPicker({ value, onChange, disabled = false, error }: UnitPickerProps) {
  const { t } = useTranslation('components');
  const groupId = useId();
  const customValue = isUnitLabel(value) && !isQuick(value);
  // The custom box stays open while the person types, even when the text is still empty or not valid yet.
  const [customOpen, setCustomOpen] = useState(customValue);
  const [digits, setDigits] = useState(customValue && value ? value.slice(2) : '');
  const showCustom = customOpen || customValue;
  const digitsInvalid = digits !== '' && unitLabelFromDigits(digits) === null;

  return (
    <fieldset aria-describedby={error ? `${groupId}-error` : undefined} data-testid="unit-picker">
      <legend className="mb-1 text-sm font-medium text-slate-700 dark:text-slate-200">{t('unitPicker.legend')}</legend>
      <p className="mb-2 text-sm text-slate-500 dark:text-slate-400">{t('unitPicker.hint')}</p>
      <div className="grid grid-cols-3 gap-2" dir="ltr">
        {UNIT_LABEL_QUICK.map((unit) => {
          const selected = value === unit;
          const isDefault = unit === DEFAULT_UNIT_LABEL;
          return (
            <button
              key={unit}
              type="button"
              disabled={disabled}
              aria-pressed={selected}
              onClick={() => {
                setCustomOpen(false);
                setDigits('');
                onChange(unit);
              }}
              className={cn(
                'relative flex min-h-16 select-none flex-col items-center justify-center rounded-2xl border-2 px-2 py-2 text-2xl font-bold tabular transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                selected
                  ? 'border-indigo-600 bg-indigo-600 text-white'
                  : isDefault
                    ? 'border-dashed border-indigo-500 bg-indigo-50 text-indigo-900 hover:bg-indigo-100 dark:bg-indigo-950 dark:text-indigo-100'
                    : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800',
              )}
            >
              {unit}
              {!selected && isDefault ? <span className="text-xs font-semibold text-indigo-700 dark:text-indigo-300">{t('unitPicker.suggested')}</span> : null}
            </button>
          );
        })}
      </div>
      <button
        type="button"
        disabled={disabled}
        aria-pressed={showCustom}
        onClick={() => {
          setCustomOpen(true);
          if (!customValue) onChange(null);
        }}
        dir="ltr"
        className={cn(
          'mt-2 flex min-h-14 w-full select-none items-center justify-center rounded-2xl border-2 px-3 text-xl font-bold tabular transition-colors disabled:cursor-not-allowed disabled:opacity-60',
          showCustom
            ? 'border-indigo-600 bg-indigo-50 text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100'
            : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800',
        )}
      >
        {t('unitPicker.custom')}
      </button>
      {showCustom ? (
        <div className="mt-2">
          <label htmlFor={`${groupId}-custom`} className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
            {t('unitPicker.customLabel')}
          </label>
          <div className="flex items-center gap-2" dir="ltr">
            <span className="text-2xl font-bold tabular text-slate-700 dark:text-slate-200" aria-hidden="true">
              1/
            </span>
            <input
              id={`${groupId}-custom`}
              value={digits}
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={String(MAX_UNIT_DENOMINATOR).length + 1}
              disabled={disabled}
              placeholder={t('unitPicker.customPlaceholder')}
              autoComplete="off"
              aria-invalid={digitsInvalid}
              aria-describedby={digitsInvalid ? `${groupId}-custom-error` : undefined}
              onChange={(e) => {
                // Digits only: letters and symbols are dropped as they are typed.
                const next = e.target.value.replace(/[^0-9]/g, '');
                setDigits(next);
                onChange(unitLabelFromDigits(next));
              }}
              className={cn(inputClass, 'text-center text-2xl font-bold tabular')}
            />
          </div>
          {digitsInvalid ? (
            <p id={`${groupId}-custom-error`} role="alert" className="mt-2 text-sm font-medium text-red-600 dark:text-red-400">
              {t('unitPicker.customError')}
            </p>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p id={`${groupId}-error`} role="alert" className="mt-2 text-sm font-medium text-red-600 dark:text-red-400">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}
