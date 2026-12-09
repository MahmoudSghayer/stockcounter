import { useCallback, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AUDIT_ACTION_CATEGORIES } from '@stockcounter/shared';
import type { AuditAction, AuditActionCategory } from '@stockcounter/shared';
import { Button } from '../../components/ui/Button';
import { Field, inputClass } from '../../components/ui/Field';
import { Sheet } from '../../components/ui/Sheet';
import { cn } from '../../components/ui/cn';
import { useFilterOptions } from './api';
import type { DateMode, UseAnalyticsFilter } from './filter';

const MODES: readonly DateMode[] = ['today', 'yesterday', 'last7', 'last30', 'custom', 'all'];
const CATEGORIES = Object.keys(AUDIT_ACTION_CATEGORIES) as AuditActionCategory[];

/** The barcode box applies on Enter or when it loses focus (not on every keystroke, which would query the server each time). */
function BarcodeInput({ applied, label, placeholder, onCommit }: { applied: string; label: string; placeholder: string; onCommit: (value: string) => void }) {
  const [text, setText] = useState(applied);
  const commit = () => {
    const value = text.trim();
    if (value !== applied) onCommit(value);
  };
  return (
    <Field
      label={label}
      value={text}
      inputMode="numeric"
      dir="ltr"
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        }
      }}
    />
  );
}

interface FilterBarProps {
  state: UseAnalyticsFilter;
  /** The user page fixes the user: no user drop-down there. */
  hideUser?: boolean;
}

function SelectField({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
        {label}
      </label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={cn(inputClass, 'pe-8')}>
        {children}
      </select>
    </div>
  );
}

/**
 * The ONE filter of the analytics screens: date presets or a custom range, user, inventory session, action types and
 * a barcode. It writes to the URL (`useAnalyticsFilter`), and every query on the page reads from it.
 */
export function FilterBar({ state, hideUser = false }: FilterBarProps) {
  const { t } = useTranslation('analytics');
  const { filter, mode, update, reset } = state;
  const { users, sessions } = useFilterOptions();
  const [actionsOpen, setActionsOpen] = useState(false);
  // Stable identity on purpose: <Sheet> re-runs its focus handling whenever `onClose` changes (every URL update here).
  const closeActions = useCallback(() => setActionsOpen(false), []);
  const selected = new Set<AuditAction>(filter.action ?? []);
  const toggleAction = (action: AuditAction) => {
    const next = new Set(selected);
    if (next.has(action)) next.delete(action);
    else next.add(action);
    update({ action: next.size > 0 ? [...next] : undefined });
  };

  return (
    <section aria-label={t('filters.title')} className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div role="group" aria-label={t('filters.date')} className="flex flex-wrap gap-2">
        {MODES.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={mode === value}
            onClick={() => update({ mode: value })}
            className={cn(
              'min-h-11 rounded-full px-4 text-sm font-semibold transition-colors',
              mode === value
                ? 'bg-indigo-600 text-white'
                : 'bg-slate-100 text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700',
            )}
          >
            {t(`filters.presets.${value}`)}
          </button>
        ))}
      </div>

      {mode === 'custom' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('filters.from')} type="date" value={filter.from ?? ''} max={filter.to} onChange={(e) => update({ from: e.target.value || undefined })} />
          <Field label={t('filters.to')} type="date" value={filter.to ?? ''} min={filter.from} onChange={(e) => update({ to: e.target.value || undefined })} />
        </div>
      ) : null}

      <div className={cn('grid gap-3 sm:grid-cols-2', hideUser ? 'lg:grid-cols-3' : 'lg:grid-cols-4')}>
        {hideUser ? null : (
          <SelectField label={t('filters.user')} value={filter.userId ?? ''} onChange={(value) => update({ userId: value || undefined })}>
            <option value="">{t('filters.allUsers')}</option>
            {users.map((user) => (
              <option key={user.id} value={user.id}>
                {user.displayName} ({user.username})
              </option>
            ))}
          </SelectField>
        )}
        <SelectField label={t('filters.session')} value={filter.countSessionId ?? ''} onChange={(value) => update({ countSessionId: value || undefined })}>
          <option value="">{t('filters.allSessions')}</option>
          {sessions.map((session) => (
            <option key={session.id} value={session.id}>
              {session.name}
            </option>
          ))}
        </SelectField>
        <div>
          <span className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">{t('filters.actions')}</span>
          <Button variant="secondary" fullWidth onClick={() => setActionsOpen(true)} aria-haspopup="dialog">
            {selected.size > 0 ? t('filters.actionsCount', { count: selected.size }) : t('filters.allActions')}
          </Button>
        </div>
        {/* keyed by the applied value: when the URL changes from outside (reset, back button) the box starts again from it */}
        <BarcodeInput key={filter.barcode ?? ''} applied={filter.barcode ?? ''} label={t('filters.barcode')} placeholder={t('filters.barcodePlaceholder')} onCommit={(value) => update({ barcode: value || undefined })} />
      </div>

      <div className="flex justify-end">
        <Button variant="ghost" onClick={reset}>
          {t('filters.reset')}
        </Button>
      </div>

      <Sheet open={actionsOpen} onClose={closeActions} title={t('filters.actions')}>
        <div className="space-y-4">
          {CATEGORIES.map((category) => (
            <fieldset key={category}>
              <legend className="mb-1 text-sm font-semibold text-slate-500 dark:text-slate-400">{t(`categories.${category}`)}</legend>
              <div className="grid gap-1 sm:grid-cols-2">
                {AUDIT_ACTION_CATEGORIES[category].map((action) => (
                  <label key={action} className="flex min-h-11 items-center gap-3 rounded-lg px-2 hover:bg-slate-50 dark:hover:bg-slate-800">
                    <input type="checkbox" className="size-5 accent-indigo-600" checked={selected.has(action)} onChange={() => toggleAction(action)} />
                    <span>{t(`actions.${action}`)}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
          <div className="flex gap-3">
            <Button variant="secondary" onClick={() => update({ action: undefined })} disabled={selected.size === 0}>
              {t('filters.clearActions')}
            </Button>
            <Button onClick={closeActions}>{t('filters.done')}</Button>
          </div>
        </div>
      </Sheet>
    </section>
  );
}
