import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useErrorMessage } from '../../api/useErrorMessage';
import { LanguageSwitcher } from '../../components/LanguageSwitcher';
import { ThemeToggle } from '../../components/ThemeToggle';
import { Button } from '../../components/ui/Button';
import { Field } from '../../components/ui/Field';
import { Icon } from '../../components/ui/Icon';
import { useAuth } from './AuthContext';
import { postLoginTarget } from './redirect';

export default function LoginPage() {
  const { t } = useTranslation('auth');
  const { t: tc } = useTranslation('common');
  const { status, login } = useAuth();
  const location = useLocation();
  const errorMessage = useErrorMessage();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const from = (location.state as { from?: unknown } | null)?.from;
  if (status === 'authenticated') return <Navigate to={postLoginTarget(from)} replace />;

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) {
      setError(t('required'));
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await login(username.trim(), password);
    } catch (err) {
      setError(errorMessage(err));
      setPassword('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col bg-gradient-to-b from-indigo-50 to-slate-100 px-4 pb-8 pt-[max(1rem,env(safe-area-inset-top))] dark:from-slate-900 dark:to-slate-950">
      <div className="mx-auto flex w-full max-w-md items-center justify-between">
        <LanguageSwitcher />
        <ThemeToggle />
      </div>

      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex size-16 items-center justify-center rounded-2xl bg-indigo-600 text-white shadow-lg">
            <Icon name="scanner" className="size-9" />
          </div>
          <h1 className="text-3xl font-extrabold text-slate-900 dark:text-slate-50">{tc('appName')}</h1>
        </div>

        <form
          onSubmit={(event) => void onSubmit(event)}
          noValidate
          className="rounded-3xl bg-white p-6 shadow-xl ring-1 ring-slate-200 dark:bg-slate-900 dark:ring-slate-800"
        >
          <h2 className="text-xl font-bold text-slate-900 dark:text-slate-50">{t('title')}</h2>
          <p className="mb-5 mt-1 text-slate-600 dark:text-slate-300">{t('subtitle')}</p>

          <div className="space-y-4">
            <Field
              label={t('username')}
              name="username"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              inputMode="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              disabled={submitting}
              dir="ltr"
            />
            <Field
              label={t('password')}
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={submitting}
              dir="ltr"
              endAdornment={
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? t('hidePassword') : t('showPassword')}
                  aria-pressed={showPassword}
                  className="inline-flex size-11 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <Icon name={showPassword ? 'eyeOff' : 'eye'} className="size-5" />
                </button>
              }
            />
          </div>

          {error ? (
            <p role="alert" className="mt-4 flex items-start gap-2 rounded-xl bg-red-50 p-3 text-sm font-medium text-red-700 dark:bg-red-950/60 dark:text-red-300">
              <Icon name="alert" className="mt-0.5 size-5 shrink-0" />
              <span>{error}</span>
            </p>
          ) : null}

          <Button type="submit" size="lg" fullWidth loading={submitting} className="mt-6">
            {submitting ? t('submitting') : t('submit')}
          </Button>
        </form>
        <Link to="/help/https" className="mt-5 flex min-h-12 items-center justify-center rounded-xl px-3 text-center text-base font-semibold text-indigo-700 hover:underline dark:text-indigo-300" data-testid="login-help-link">
          {t('helpLink')}
        </Link>
      </main>
    </div>
  );
}
