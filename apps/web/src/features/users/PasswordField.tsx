import { useState } from 'react';
import type { InputHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';
import { Field } from '../../components/ui/Field';
import { Icon } from '../../components/ui/Icon';

/** A password input with a show / hide button. The value never leaves the form except in the request body. */
export function PasswordField({
  label,
  error,
  hint,
  ...input
}: { label: string; error?: string | undefined; hint?: string | undefined } & Omit<InputHTMLAttributes<HTMLInputElement>, 'id' | 'type'>) {
  const { t } = useTranslation('users');
  const [visible, setVisible] = useState(false);
  return (
    <Field
      label={label}
      error={error}
      hint={hint}
      type={visible ? 'text' : 'password'}
      autoComplete="new-password"
      dir="ltr"
      endAdornment={
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? t('password.hide') : t('password.show')}
          aria-pressed={visible}
          className="inline-flex size-12 items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100"
        >
          <Icon name={visible ? 'eyeOff' : 'eye'} />
        </button>
      }
      {...input}
    />
  );
}
