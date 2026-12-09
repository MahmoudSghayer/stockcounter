import { useCallback, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { displayNameSchema, passwordSchema, usernameSchema } from '@stockcounter/shared';
import type { AuthSessionDto, LoginHistoryItem, Role, UserDto } from '@stockcounter/shared';
import { isApiError } from '../../api/client';
import { useErrorMessage } from '../../api/useErrorMessage';
import { usePreferences } from '../../app/preferences';
import { Button } from '../../components/ui/Button';
import { Field, inputClass } from '../../components/ui/Field';
import { Sheet } from '../../components/ui/Sheet';
import { Spinner } from '../../components/Spinner';
import { cn } from '../../components/ui/cn';
import { useAuth } from '../auth/AuthContext';
import { formatDateTime } from '../analytics/format';
import { useLoginHistory, useLoginSessions, useResetPassword, useRevokeSession, useSetActive, useUpdateUser, useUser } from './api';
import { ConfirmSheet } from './ConfirmSheet';
import { describeDevice, shortDeviceId } from './device';
import { useUserErrorMessage } from './errors';
import { PasswordField } from './PasswordField';

function Card({ title, children, id }: { title: string; children: React.ReactNode; id: string }) {
  return (
    <section aria-labelledby={id} className="rounded-2xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <h2 id={id} className="mb-3 text-lg font-bold text-slate-900 dark:text-slate-50">
        {title}
      </h2>
      {children}
    </section>
  );
}

// --- edit username / display name ------------------------------------------------------------------------------

function ProfileForm({ user }: { user: UserDto }) {
  const { t } = useTranslation('users');
  const { user: me, logout } = useAuth();
  const errorMessage = useUserErrorMessage();
  const update = useUpdateUser(user.id);
  const [username, setUsername] = useState(user.username);
  const [displayName, setDisplayName] = useState(user.displayName);
  const [role, setRole] = useState<Role>(user.role);
  const [errors, setErrors] = useState<{ username?: string; displayName?: string }>({});
  const [saved, setSaved] = useState(false);
  const [confirmSelf, setConfirmSelf] = useState(false);
  const closeConfirm = useCallback(() => setConfirmSelf(false), []);

  const u = usernameSchema.safeParse(username);
  const d = displayNameSchema.safeParse(displayName);
  const changed = (u.success && u.data !== user.username) || (d.success && d.data !== user.displayName) || role !== user.role;
  // An admin who makes THEMSELVES a Worker loses these screens, so it is confirmed and followed by a fresh login.
  const demotingSelf = user.id === me?.id && user.role === 'ADMIN' && role === 'COUNTER';

  const save = (afterSave?: () => void) => {
    if (!u.success || !d.success) return;
    update.mutate(
      {
        ...(u.data !== user.username ? { username: u.data } : {}),
        ...(d.data !== user.displayName ? { displayName: d.data } : {}),
        ...(role !== user.role ? { role } : {}),
      },
      {
        onSuccess: () => {
          setSaved(true);
          afterSave?.();
        },
      },
    );
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSaved(false);
    const next: typeof errors = {};
    if (!u.success) next.username = t('create.errors.username');
    if (!d.success) next.displayName = t('create.errors.displayName');
    setErrors(next);
    if (!u.success || !d.success) return;
    if (demotingSelf) setConfirmSelf(true);
    else save();
  };

  const taken = isApiError(update.error, 'CONFLICT');
  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <Field
        label={t('create.username')}
        value={username}
        onChange={(e) => {
          setUsername(e.target.value);
          setSaved(false);
        }}
        error={errors.username ?? (taken ? t('create.usernameTaken') : undefined)}
        autoCapitalize="none"
        dir="ltr"
      />
      <Field
        label={t('create.displayName')}
        value={displayName}
        onChange={(e) => {
          setDisplayName(e.target.value);
          setSaved(false);
        }}
        error={errors.displayName}
      />
      <div>
        <label htmlFor="profile-role" className="mb-1.5 block text-sm font-medium text-slate-700 dark:text-slate-200">
          {t('profile.role')}
        </label>
        <select
          id="profile-role"
          value={role}
          onChange={(e) => {
            setRole(e.target.value === 'ADMIN' ? 'ADMIN' : 'COUNTER');
            setSaved(false);
          }}
          className={inputClass}
          aria-describedby="profile-role-hint"
        >
          <option value="COUNTER">{t('role.COUNTER')}</option>
          <option value="ADMIN">{t('role.ADMIN')}</option>
        </select>
        <p id="profile-role-hint" className="mt-1 text-sm text-slate-500 dark:text-slate-400">
          {role === 'ADMIN' ? t('create.roleHintAdmin') : t('create.roleHintWorker')}
        </p>
      </div>
      {update.isError && !taken && !confirmSelf ? (
        <p role="alert" className="text-sm font-medium text-red-600 dark:text-red-400">
          {errorMessage(update.error)}
        </p>
      ) : null}
      {saved ? (
        <p role="status" className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
          {t('profile.saved')}
        </p>
      ) : null}
      <Button type="submit" loading={update.isPending && !confirmSelf} disabled={!changed}>
        {t('profile.save')}
      </Button>
      <ConfirmSheet
        open={confirmSelf}
        title={t('profile.demoteSelfTitle')}
        message={t('profile.demoteSelfMessage')}
        confirmLabel={t('profile.demoteSelfConfirm')}
        danger
        loading={update.isPending}
        error={update.isError ? errorMessage(update.error) : null}
        onClose={closeConfirm}
        onConfirm={() => save(() => void logout())}
      />
    </form>
  );
}

// --- reset password ---------------------------------------------------------------------------------------------

function ResetPasswordSheet({ user, open, onClose }: { user: UserDto; open: boolean; onClose: () => void }) {
  const { t } = useTranslation('users');
  const errorMessage = useErrorMessage();
  const reset = useResetPassword(user.id);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<{ password?: string; confirm?: string }>({});
  const [result, setResult] = useState<number | null>(null);

  const { reset: resetMutation } = reset;
  // Stable identity on purpose: <Sheet> re-runs its focus handling whenever `onClose` changes, which would pull the
  // focus out of the input being typed in on every keystroke.
  const close = useCallback(() => {
    setPassword('');
    setConfirm('');
    setErrors({});
    setResult(null);
    resetMutation();
    onClose();
  }, [resetMutation, onClose]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = passwordSchema.safeParse(password);
    const next: typeof errors = {};
    if (!parsed.success) next.password = t('create.errors.password');
    else if (password !== confirm) next.confirm = t('resetPassword.mismatch');
    setErrors(next);
    if (!parsed.success || next.confirm) return;
    reset.mutate({ newPassword: parsed.data }, { onSuccess: (res) => setResult(res.sessionsRevoked) });
  };

  return (
    <Sheet open={open} onClose={close} title={t('resetPassword.title', { name: user.displayName })}>
      {result !== null ? (
        <div className="space-y-4">
          <p role="status" className="text-emerald-700 dark:text-emerald-400">
            {t('resetPassword.done', { count: result })}
          </p>
          <Button onClick={close}>{t('common.close')}</Button>
        </div>
      ) : (
        <form onSubmit={submit} noValidate className="space-y-4">
          <p className="text-sm text-slate-600 dark:text-slate-300">{t('resetPassword.hint')}</p>
          <PasswordField label={t('resetPassword.newPassword')} hint={t('create.passwordHint')} value={password} onChange={(e) => setPassword(e.target.value)} error={errors.password} required />
          <PasswordField label={t('resetPassword.confirm')} value={confirm} onChange={(e) => setConfirm(e.target.value)} error={errors.confirm} required />
          {reset.isError ? (
            <p role="alert" className="text-sm font-medium text-red-600 dark:text-red-400">
              {errorMessage(reset.error)}
            </p>
          ) : null}
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={close} disabled={reset.isPending}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="danger" loading={reset.isPending}>
              {t('resetPassword.submit')}
            </Button>
          </div>
        </form>
      )}
    </Sheet>
  );
}

// --- login history ------------------------------------------------------------------------------------------------

function History({ id }: { id: string }) {
  const { t } = useTranslation('users');
  const { locale } = usePreferences();
  const errorMessage = useErrorMessage();
  const history = useLoginHistory(id);
  if (history.isPending) return <Spinner />;
  if (history.isError) return <p role="alert" className="text-red-600 dark:text-red-400">{errorMessage(history.error)}</p>;
  if (history.data.length === 0) return <p className="text-slate-500 dark:text-slate-400">{t('history.empty')}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-max text-start text-sm">
        <thead>
          <tr className="text-slate-500 dark:text-slate-400">
            {(['time', 'event', 'ip', 'device', 'reason'] as const).map((col) => (
              <th key={col} scope="col" className="px-2 py-2 text-start font-semibold">
                {t(`history.${col}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {history.data.map((item: LoginHistoryItem) => (
            <tr key={item.id} className="border-t border-slate-100 dark:border-slate-800">
              <td className="whitespace-nowrap px-2 py-2">{formatDateTime(item.createdAt, locale)}</td>
              <td className={cn('px-2 py-2 font-medium', item.action === 'LOGIN_FAILED' && 'text-red-600 dark:text-red-400')}>{t(`history.events.${item.action}`)}</td>
              <td className="px-2 py-2"><span className="ltr-isolate">{item.ip ?? '—'}</span></td>
              <td className="px-2 py-2"><span className="ltr-isolate">{shortDeviceId(item.deviceId) ?? '—'}</span></td>
              <td className="px-2 py-2">{item.reason ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// --- active login sessions and devices -----------------------------------------------------------------------------

function Sessions({ user }: { user: UserDto }) {
  const { t } = useTranslation('users');
  const { locale } = usePreferences();
  const errorMessage = useErrorMessage();
  const sessions = useLoginSessions(user.id);
  const revoke = useRevokeSession(user.id);
  const [target, setTarget] = useState<AuthSessionDto | null>(null);

  if (sessions.isPending) return <Spinner />;
  if (sessions.isError) return <p role="alert" className="text-red-600 dark:text-red-400">{errorMessage(sessions.error)}</p>;
  return (
    <>
      {sessions.data.length === 0 ? <p className="text-slate-500 dark:text-slate-400">{t('sessions.empty')}</p> : null}
      <ul className="space-y-2">
        {sessions.data.map((session) => {
          const device = describeDevice(session.userAgent);
          const label = device.browser && device.os ? t('sessions.device', { browser: device.browser, os: device.os }) : (device.browser ?? device.os ?? t('sessions.unknownDevice'));
          return (
            <li key={session.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 p-3 dark:border-slate-800">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 font-semibold">
                  {label}
                  {session.isCurrent ? <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-semibold text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300">{t('sessions.current')}</span> : null}
                </p>
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  <span className="ltr-isolate">{session.ip ?? '—'}</span>
                  {shortDeviceId(session.deviceId) ? <> · {t('sessions.deviceId')} <span className="ltr-isolate">{shortDeviceId(session.deviceId)}</span></> : null}
                </p>
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  {t('sessions.signedIn')}: {formatDateTime(session.createdAt, locale)} · {t('sessions.lastSeen')}: {formatDateTime(session.lastSeenAt, locale)}
                </p>
              </div>
              <Button variant="danger" onClick={() => setTarget(session)} aria-label={`${t('sessions.revoke')} ${label}`}>
                {t('sessions.revoke')}
              </Button>
            </li>
          );
        })}
      </ul>
      <ConfirmSheet
        open={target !== null}
        title={t('sessions.revokeTitle')}
        message={target?.isCurrent ? t('sessions.revokeCurrent') : t('sessions.revokeMessage', { name: user.displayName })}
        confirmLabel={t('sessions.revoke')}
        danger
        loading={revoke.isPending}
        error={revoke.isError ? errorMessage(revoke.error) : null}
        onClose={() => {
          setTarget(null);
          revoke.reset();
        }}
        onConfirm={() => {
          if (target) revoke.mutate(target.id, { onSuccess: () => setTarget(null) });
        }}
      />
    </>
  );
}

// --- the page --------------------------------------------------------------------------------------------------------

/** One user's account page: edit, reset password, activate / deactivate (with confirmation), history, devices. */
export function UserDetailPage() {
  const { t } = useTranslation('users');
  const { id = '' } = useParams();
  const { user: me } = useAuth();
  const { locale } = usePreferences();
  const errorMessage = useUserErrorMessage();
  const query = useUser(id);
  const setActive = useSetActive(id);
  const [resetting, setResetting] = useState(false);
  const [confirmActive, setConfirmActive] = useState(false);
  const closeReset = useCallback(() => setResetting(false), []);

  const user = query.data;
  const isMe = user?.id === me?.id;
  const deactivating = user?.isActive ?? true;

  return (
    <section className="mx-auto max-w-3xl space-y-4 px-4 py-6">
      <Link to="/users" className="inline-flex min-h-11 items-center gap-1 text-indigo-700 hover:underline dark:text-indigo-300">
        <span aria-hidden="true" className="rtl:rotate-180">←</span>
        {t('back')}
      </Link>

      {query.isError ? <p role="alert" className="text-red-600 dark:text-red-400">{errorMessage(query.error)}</p> : null}
      {query.isPending ? (
        <div className="flex justify-center py-10">
          <Spinner className="size-8" />
        </div>
      ) : null}

      {user ? (
        <>
          <header className="flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-50">{user.displayName}</h1>
              <p className="text-slate-500 dark:text-slate-400"><span className="ltr-isolate">{user.username}</span> · {t(`role.${user.role}`)}</p>
            </div>
            <span className={cn('rounded-full px-3 py-1 text-sm font-semibold', user.isActive ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300' : 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200')}>
              {user.isActive ? t('status.active') : t('status.inactive')}
            </span>
          </header>

          <Card id="profile-title" title={t('profile.title')}>
            <ProfileForm user={user} />
          </Card>

          <Card id="account-title" title={t('account.title')}>
            <div className="flex flex-wrap gap-3">
              <Button variant="secondary" onClick={() => setResetting(true)}>
                {t('resetPassword.open')}
              </Button>
              <Button variant={deactivating ? 'danger' : 'primary'} onClick={() => setConfirmActive(true)} disabled={deactivating && isMe}>
                {deactivating ? t('deactivate.button') : t('activate.button')}
              </Button>
              <Link to={`/analytics/users/${user.id}`} className="inline-flex min-h-12 items-center rounded-xl px-4 font-semibold text-indigo-700 hover:bg-indigo-50 dark:text-indigo-300 dark:hover:bg-indigo-950/40">
                {t('account.analytics')}
              </Link>
            </div>
            {deactivating && isMe ? <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">{t('deactivate.self')}</p> : null}
            <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
              {t('account.created')}: {formatDateTime(user.createdAt, locale)} · {t('lastLogin')}: {user.lastLoginAt ? formatDateTime(user.lastLoginAt, locale) : t('never')}
            </p>
          </Card>

          <Card id="sessions-title" title={t('sessions.title')}>
            <p className="mb-3 text-sm text-slate-500 dark:text-slate-400">{t('sessions.hint')}</p>
            <Sessions user={user} />
          </Card>

          <Card id="history-title" title={t('history.title')}>
            <History id={user.id} />
          </Card>

          <ResetPasswordSheet user={user} open={resetting} onClose={closeReset} />
          <ConfirmSheet
            open={confirmActive}
            title={deactivating ? t('deactivate.title', { name: user.displayName }) : t('activate.title', { name: user.displayName })}
            message={deactivating ? t('deactivate.message', { name: user.displayName }) : t('activate.message', { name: user.displayName })}
            confirmLabel={deactivating ? t('deactivate.confirm') : t('activate.confirm')}
            danger={deactivating}
            loading={setActive.isPending}
            error={setActive.isError ? errorMessage(setActive.error) : null}
            onClose={() => {
              setConfirmActive(false);
              setActive.reset();
            }}
            onConfirm={() => setActive.mutate(!deactivating, { onSuccess: () => setConfirmActive(false) })}
          />
        </>
      ) : null}
    </section>
  );
}

