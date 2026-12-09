import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { SettingScalar, SettingsResponse } from '@stockcounter/shared';
import { ApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { inputClass } from '../../components/ui/Field';
import { cn } from '../../components/ui/cn';
import { usePatchSettings } from './api';

/** A titled card: every settings group is one. */
export function Card({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-900">
      <h2 className="text-lg font-bold text-slate-900 dark:text-slate-50">{title}</h2>
      {description ? <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">{description}</p> : null}
      <div className="mt-4 space-y-4">{children}</div>
    </section>
  );
}

/** An on/off switch with a label and an optional hint. */
export function Toggle({ label, hint, checked, onChange, disabled }: { label: string; hint?: string; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div>
        <label htmlFor={id} className="font-medium text-slate-900 dark:text-slate-100">
          {label}
        </label>
        {hint ? <p className="text-sm text-slate-500 dark:text-slate-400">{hint}</p> : null}
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative inline-flex h-8 w-14 shrink-0 items-center rounded-full transition-colors disabled:opacity-50',
          checked ? 'bg-indigo-600' : 'bg-slate-300 dark:bg-slate-600',
        )}
      >
        <span className={cn('inline-block size-6 rounded-full bg-white shadow transition-transform', checked ? 'ltr:translate-x-7 rtl:-translate-x-7' : 'ltr:translate-x-1 rtl:-translate-x-1')} />
      </button>
    </div>
  );
}

/** A text/number input with a label and a hint. Numbers are kept as text while typing. */
export function TextSetting({
  label,
  hint,
  value,
  onChange,
  inputMode,
  dir,
  list,
  placeholder,
  type = 'text',
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  inputMode?: 'decimal' | 'numeric' | 'url' | 'text';
  dir?: 'ltr' | 'rtl';
  list?: string;
  placeholder?: string;
  type?: 'text' | 'password';
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
        {label}
      </label>
      <input id={id} type={type} className={inputClass} value={value} inputMode={inputMode} dir={dir} list={list} placeholder={placeholder} autoComplete="off" onChange={(e) => onChange(e.target.value)} />
      {hint ? <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{hint}</p> : null}
    </div>
  );
}

type Draft = Record<string, string | boolean>;

/**
 * Edit the settings of one card: the draft lives here, only CHANGED keys are sent, and the server answer replaces
 * the cache. Validation problems come back from the server (the same schemas the API uses) and are listed.
 */
export function useSectionForm(settings: SettingsResponse, keys: readonly string[]) {
  const patch = usePatchSettings();
  const [draft, setDraft] = useState<Draft>({});
  const [savedAt, setSavedAt] = useState<number | null>(null);

  const same = (a: unknown, b: unknown): boolean => (typeof b === 'number' ? Number(a) === b && String(a).trim() !== '' : a === b);
  const dirtyKeys = keys.filter((key) => key in draft && !same(draft[key], settings.values[key]));
  const text = (key: string): string => String(key in draft ? draft[key] : settings.values[key]);
  const flag = (key: string): boolean => Boolean(key in draft ? draft[key] : settings.values[key]);

  async function save(): Promise<void> {
    const changes: Record<string, SettingScalar> = {};
    for (const key of dirtyKeys) {
      const original = settings.values[key];
      const value = draft[key]!;
      changes[key] = typeof original === 'number' ? Number(value) : typeof original === 'boolean' ? Boolean(value) : String(value).trim();
    }
    if (Object.keys(changes).length === 0) return;
    await patch.mutateAsync({ changes });
    setDraft({});
    setSavedAt(Date.now());
  }

  return {
    text,
    flag,
    setText: (key: string, value: string) => {
      setSavedAt(null);
      setDraft((d) => ({ ...d, [key]: value }));
    },
    setFlag: (key: string, value: boolean) => {
      setSavedAt(null);
      setDraft((d) => ({ ...d, [key]: value }));
    },
    dirty: dirtyKeys.length > 0,
    reset: () => {
      setDraft({});
      patch.reset();
    },
    save,
    saving: patch.isPending,
    error: patch.error,
    savedAt,
  };
}

export type SectionForm = ReturnType<typeof useSectionForm>;

/** Save / discard buttons + the result of the last save for one card. */
export function SaveBar({ form }: { form: SectionForm }) {
  const { t } = useTranslation('settings');
  const errorMessage = useErrorMessage();
  const issues =
    form.error instanceof ApiError && form.error.code === 'VALIDATION_ERROR'
      ? ((form.error.details as { issues?: Array<{ path: string; message: string }> } | undefined)?.issues ?? [])
      : [];
  return (
    <div className="space-y-2 border-t border-slate-200 pt-4 dark:border-slate-700">
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={!form.dirty} loading={form.saving} onClick={() => void form.save().catch(() => undefined)}>
          {form.saving ? t('form.saving') : t('form.save')}
        </Button>
        <Button variant="ghost" disabled={!form.dirty || form.saving} onClick={form.reset}>
          {t('form.reset')}
        </Button>
        {form.savedAt && !form.dirty ? (
          <span role="status" className="text-sm font-medium text-emerald-700 dark:text-emerald-300">
            {t('form.saved')}
          </span>
        ) : null}
      </div>
      {form.error ? (
        <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-200">
          <p className="font-semibold">{issues.length > 0 ? t('form.invalid') : errorMessage(form.error)}</p>
          {issues.length > 0 ? (
            <ul className="mt-1 list-disc ps-5">
              {issues.map((issue) => (
                <li key={issue.path + issue.message}>
                  <span className="ltr-isolate font-mono text-xs">{issue.path.replace(/^changes\./, '')}</span>: {issue.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
