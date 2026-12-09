import { useCallback, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { displayNameSchema, passwordSchema, usernameSchema } from '@stockcounter/shared';
import type { Locale, Role, UserDto } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { Button } from '../../components/ui/Button';
import { Field, inputClass } from '../../components/ui/Field';
import { Sheet } from '../../components/ui/Sheet';
import { useCreateUser } from './api';
import { PasswordField } from './PasswordField';

interface FormErrors {
  username?: string;
  displayName?: string;
  password?: string;
}

/** The "new user" form. Checked here with the same schemas as the server (which checks again), shown in the UI language. */
export function CreateUserSheet({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (user: UserDto) => void }) {
  const { t } = useTranslation('users');
  const errorMessage = useErrorMessage();
  const create = useCreateUser();
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [locale, setLocale] = useState<Locale>('he');
  // New accounts are Workers; an admin has to pick Admin on purpose.
  const [role, setRole] = useState<Role>('COUNTER');
  const [errors, setErrors] = useState<FormErrors>({});

  const { reset: resetMutation } = create;
  const clear = useCallback(() => {
    setUsername('');
    setDisplayName('');
    setPassword('');
    setLocale('he');
    setRole('COUNTER');
    setErrors({});
    resetMutation();
  }, [resetMutation]);
  // Stable identity on purpose: <Sheet> re-runs its focus handling whenever `onClose` changes, which would pull the
  // focus out of the input being typed in on every keystroke.
  const close = useCallback(() => {
    clear();
    onClose();
  }, [clear, onClose]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const next: FormErrors = {};
    const u = usernameSchema.safeParse(username);
    const d = displayNameSchema.safeParse(displayName);
    const p = passwordSchema.safeParse(password);
    if (!u.success) next.username = t('create.errors.username');
    if (!d.success) next.displayName = t('create.errors.displayName');
    if (!p.success) next.password = t('create.errors.password');
    setErrors(next);
    if (!u.success || !d.success || !p.success) return;
    create.mutate(
      { username: u.data, displayName: d.data, password: p.data, role, locale },
      {
        onSuccess: ({ user }) => {
          clear();
          onCreated(user);
        },
      },
    );
  };

  const taken = isApiError(create.error, 'CONFLICT');
  const failure = create.isError && !taken ? errorMessage(create.error) : null;

  return (
    <Sheet open={open} onClose={close} title={t('create.title')}>
      <form onSubmit={submit} noValidate className="space-y-4">
        <Field
          label={t('create.username')}
          hint={t('create.usernameHint')}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          error={errors.username ?? (taken ? t('create.usernameTaken') : undefined)}
          autoComplete="off"
          autoCapitalize="none"
          dir="ltr"
          required
        />
        <Field label={t('create.displayName')} value={displayName} onChange={(e) => setDisplayName(e.target.value)} error={errors.displayName} autoComplete="off" required />
        <PasswordField label={t('create.password')} hint={t('create.passwordHint')} value={password} onChange={(e) => setPassword(e.target.value)} error={errors.password} required />
        <div>
          <label htmlFor="create-user-role" className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
            {t('create.role')}
          </label>
          <select id="create-user-role" value={role} onChange={(e) => setRole(e.target.value === 'ADMIN' ? 'ADMIN' : 'COUNTER')} className={inputClass} aria-describedby="create-user-role-hint">
            <option value="COUNTER">{t('role.COUNTER')}</option>
            <option value="ADMIN">{t('role.ADMIN')}</option>
          </select>
          <p id="create-user-role-hint" className="mt-1 text-sm text-slate-500 dark:text-slate-400">
            {role === 'ADMIN' ? t('create.roleHintAdmin') : t('create.roleHintWorker')}
          </p>
        </div>
        <div>
          <label htmlFor="create-user-language" className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
            {t('create.language')}
          </label>
          <select id="create-user-language" value={locale} onChange={(e) => setLocale(e.target.value === 'en' ? 'en' : 'he')} className={inputClass}>
            <option value="he">עברית</option>
            <option value="en">English</option>
          </select>
        </div>
        {failure ? (
          <p role="alert" className="text-sm font-medium text-red-600 dark:text-red-400">
            {failure}
          </p>
        ) : null}
        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Button variant="secondary" onClick={close} disabled={create.isPending}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" loading={create.isPending}>
            {t('create.submit')}
          </Button>
        </div>
      </form>
    </Sheet>
  );
}
