import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AUDIT_ACTION_CATEGORIES } from '@stockcounter/shared';
import type { AuditActionCategory, UserDto } from '@stockcounter/shared';
import { Button } from '../../components/ui/Button';
import { Field, inputClass } from '../../components/ui/Field';
import { cn } from '../../components/ui/cn';
import { DebouncedField } from '../products/kit/DebouncedField';
import { DATE_PRESETS, isReversedRange } from './dateRange';
import type { DatePreset } from './dateRange';
import { DEFAULT_ACTIVITY_FILTERS } from './filters';
import type { ActivityFilters as Filters } from './filters';
import { useActionLabel } from './EventLine';

export interface ActivityFiltersProps {
  filters: Filters;
  users: UserDto[] | undefined;
  onChange: (patch: Partial<Filters>) => void;
}

const CATEGORIES = Object.keys(AUDIT_ACTION_CATEGORIES) as AuditActionCategory[];

function SelectField({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
        {label}
      </label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={inputClass}>
        {children}
      </select>
    </div>
  );
}

/** Date presets, user, action, barcode and text search of the activity log. Every change resets to page 1. */
export function ActivityFilters({ filters, users, onChange }: ActivityFiltersProps) {
  const { t } = useTranslation('activity');
  const actionLabel = useActionLabel();
  // Bumped by "reset" so the text boxes drop what was typed.
  const [resetCount, setResetCount] = useState(0);
  const reversed = filters.preset === 'custom' && isReversedRange(filters.customFrom, filters.customTo);
  const isDefault = JSON.stringify({ ...filters, page: 1 }) === JSON.stringify(DEFAULT_ACTIVITY_FILTERS);

  return (
    <form
      role="search"
      aria-label={t('filters.title')}
      onSubmit={(e) => e.preventDefault()}
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
    >
      <div role="group" aria-label={t('filters.dateRange')} className="flex flex-wrap gap-2">
        {DATE_PRESETS.map((preset: DatePreset) => (
          <button
            key={preset}
            type="button"
            aria-pressed={filters.preset === preset}
            onClick={() => onChange({ preset })}
            className={cn(
              'min-h-12 rounded-full px-4 text-base font-semibold transition-colors',
              filters.preset === preset
                ? 'bg-indigo-600 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700',
            )}
          >
            {t(`filters.presets.${preset}`)}
          </button>
        ))}
      </div>

      {filters.preset === 'custom' ? (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-3">
            <Field
              label={t('filters.from')}
              type="date"
              dir="ltr"
              value={filters.customFrom}
              onChange={(e) => onChange({ customFrom: e.target.value })}
            />
            <Field
              label={t('filters.to')}
              type="date"
              dir="ltr"
              value={filters.customTo}
              onChange={(e) => onChange({ customTo: e.target.value })}
            />
          </div>
          {reversed ? (
            <p role="alert" className="text-sm font-medium text-red-600 dark:text-red-400">
              {t('filters.reversedRange')}
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SelectField label={t('filters.user')} value={filters.userId} onChange={(userId) => onChange({ userId })}>
          <option value="">{t('filters.allUsers')}</option>
          {(users ?? []).map((user) => (
            <option key={user.id} value={user.id}>
              {user.displayName} ({user.username})
            </option>
          ))}
        </SelectField>
        <SelectField label={t('filters.action')} value={filters.actionKey} onChange={(actionKey) => onChange({ actionKey })}>
          <option value="">{t('filters.allActions')}</option>
          {CATEGORIES.map((category) => (
            <optgroup key={category} label={t(`categories.${category}`)}>
              <option value={`cat:${category}`}>{t('filters.wholeCategory', { category: t(`categories.${category}`) })}</option>
              {AUDIT_ACTION_CATEGORIES[category].map((action) => (
                <option key={action} value={action}>
                  {actionLabel(action)}
                </option>
              ))}
            </optgroup>
          ))}
        </SelectField>
        <DebouncedField
          key={`barcode-${resetCount}`}
          label={t('filters.barcode')}
          value={filters.barcode}
          onCommit={(barcode) => onChange({ barcode })}
          inputMode="numeric"
          dir="ltr"
          autoComplete="off"
        />
        <DebouncedField
          key={`q-${resetCount}`}
          label={t('filters.search')}
          type="search"
          value={filters.q}
          onCommit={(q) => onChange({ q })}
          placeholder={t('filters.searchPlaceholder')}
          autoComplete="off"
        />
      </div>

      {filters.productId || filters.countSessionId ? (
        <p className="text-sm text-slate-600 dark:text-slate-300">{t('filters.scoped')}</p>
      ) : null}

      {!isDefault ? (
        <Button
          variant="ghost"
          onClick={() => {
            setResetCount((n) => n + 1);
            onChange({ ...DEFAULT_ACTIVITY_FILTERS });
          }}
        >
          {t('filters.reset')}
        </Button>
      ) : null}
    </form>
  );
}
