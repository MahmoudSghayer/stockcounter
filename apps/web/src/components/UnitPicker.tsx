import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_UNIT_LABEL_LENGTH, UNIT_LABEL_PRESETS } from '@stockcounter/shared';
import type { UnitLabelPreset } from '@stockcounter/shared';
import { inputClass } from './ui/Field';
import { cn } from './ui/cn';

const PRESET_KEYS: Record<UnitLabelPreset, 'unit' | 'pack' | 'carton'> = { יחידה: 'unit', מארז: 'pack', קרטון: 'carton' };

function isPreset(value: string | null): value is UnitLabelPreset {
  return value !== null && (UNIT_LABEL_PRESETS as readonly string[]).includes(value);
}

/** A unit as the person's screen shows it: the three quick choices are stored in Hebrew and translated, free text is shown as typed. */
export function useUnitText(): (unit: string | null | undefined) => string {
  const { t } = useTranslation('components');
  return (unit) => (!unit ? '' : isPreset(unit) ? t(`unitPicker.preset.${PRESET_KEYS[unit]}`) : unit);
}

export interface UnitPickerProps {
  /** The chosen unit, or null while nothing is confirmed. */
  value: string | null;
  onChange: (value: string | null) => void;
  /** Highlighted as a suggestion (by kind of product); the person still has to tap it. */
  suggested?: UnitLabelPreset | undefined;
  disabled?: boolean | undefined;
  error?: string | undefined;
}

/**
 * The unit of measure: three BIG quick buttons (יחידה / מארז / קרטון) and "Other" with free text (ק"ג, שק, ...).
 * Nothing is chosen until it is tapped: the suggestion is only outlined.
 */
export function UnitPicker({ value, onChange, suggested, disabled = false, error }: UnitPickerProps) {
  const { t } = useTranslation('components');
  const groupId = useId();
  const custom = value !== null && !isPreset(value);
  // "Other" stays open while the person types, even when the text is still empty.
  const [otherOpen, setOtherOpen] = useState(custom);
  const showOther = otherOpen || custom;

  return (
    <fieldset aria-describedby={error ? `${groupId}-error` : undefined} data-testid="unit-picker">
      <legend className="mb-1 text-sm font-medium text-slate-700 dark:text-slate-200">{t('unitPicker.legend')}</legend>
      <p className="mb-2 text-sm text-slate-500 dark:text-slate-400">{t('unitPicker.hint')}</p>
      <div className="grid grid-cols-3 gap-2">
        {UNIT_LABEL_PRESETS.map((preset) => {
          const selected = value === preset;
          return (
            <button
              key={preset}
              type="button"
              disabled={disabled}
              aria-pressed={selected}
              onClick={() => {
                setOtherOpen(false);
                onChange(preset);
              }}
              className={cn(
                'relative flex min-h-16 select-none flex-col items-center justify-center rounded-2xl border-2 px-2 py-2 text-xl font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                selected
                  ? 'border-indigo-600 bg-indigo-600 text-white'
                  : suggested === preset
                    ? 'border-dashed border-indigo-500 bg-indigo-50 text-indigo-900 hover:bg-indigo-100 dark:bg-indigo-950 dark:text-indigo-100'
                    : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800',
              )}
            >
              {t(`unitPicker.preset.${PRESET_KEYS[preset]}`)}
              {!selected && suggested === preset ? <span className="text-xs font-semibold text-indigo-700 dark:text-indigo-300">{t('unitPicker.suggested')}</span> : null}
            </button>
          );
        })}
      </div>
      <button
        type="button"
        disabled={disabled}
        aria-pressed={showOther}
        onClick={() => {
          setOtherOpen(true);
          if (!custom) onChange(null);
        }}
        className={cn(
          'mt-2 flex min-h-14 w-full select-none items-center justify-center rounded-2xl border-2 px-3 text-lg font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-60',
          showOther
            ? 'border-indigo-600 bg-indigo-50 text-indigo-900 dark:bg-indigo-950 dark:text-indigo-100'
            : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800',
        )}
      >
        {t('unitPicker.other')}
      </button>
      {showOther ? (
        <div className="mt-2">
          <label htmlFor={`${groupId}-other`} className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
            {t('unitPicker.otherLabel')}
          </label>
          <input
            id={`${groupId}-other`}
            value={value ?? ''}
            maxLength={MAX_UNIT_LABEL_LENGTH}
            disabled={disabled}
            placeholder={t('unitPicker.otherPlaceholder')}
            autoComplete="off"
            onChange={(e) => onChange(e.target.value.trim() === '' ? null : e.target.value)}
            className={inputClass}
          />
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
