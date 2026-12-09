import { useCallback, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { UserDto } from '@stockcounter/shared';
import { useErrorMessage } from '../../api/useErrorMessage';
import { usePreferences } from '../../app/preferences';
import { Button } from '../../components/ui/Button';
import { Icon } from '../../components/ui/Icon';
import { Spinner } from '../../components/Spinner';
import { inputClass } from '../../components/ui/Field';
import { cn } from '../../components/ui/cn';
import { useAuth } from '../auth/AuthContext';
import { formatDateTime } from '../analytics/format';
import { useUsers } from './api';
import { CreateUserSheet } from './CreateUserSheet';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '')).toUpperCase();
}

function Badge({ children, tone, ...rest }: { children: string; tone: 'green' | 'gray' | 'indigo' | 'violet' | 'sky'; 'data-testid'?: string }) {
  return (
    <span
      className={cn(
        'rounded-full px-2.5 py-0.5 text-xs font-semibold',
        tone === 'green' && 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
        tone === 'gray' && 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200',
        tone === 'indigo' && 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300',
        tone === 'violet' && 'bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300',
        tone === 'sky' && 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300',
      )}
      {...rest}
    >
      {children}
    </span>
  );
}

/** The user list: search, one card per user (works one-handed on a phone), and the "new user" sheet. */
export function UserListPage() {
  const { t } = useTranslation('users');
  const { locale } = usePreferences();
  const { user: me } = useAuth();
  const errorMessage = useErrorMessage();
  const navigate = useNavigate();
  const users = useUsers();
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const closeCreate = useCallback(() => setCreating(false), []);

  const shown = useMemo<UserDto[]>(() => {
    const needle = query.trim().toLowerCase();
    const all = users.data ?? [];
    return needle ? all.filter((u) => u.username.includes(needle) || u.displayName.toLowerCase().includes(needle)) : all;
  }, [users.data, query]);

  return (
    <section className="mx-auto max-w-3xl space-y-4 px-4 py-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-50">{t('title')}</h1>
          <p className="mt-1 text-slate-600 dark:text-slate-300">{t('description')}</p>
        </div>
        <Button onClick={() => setCreating(true)}>
          <Icon name="plus" className="size-5" />
          {t('new')}
        </Button>
      </header>

      <div className="relative">
        <Icon name="search" className="pointer-events-none absolute inset-y-0 start-3 my-auto size-5 text-slate-400" />
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('search')} aria-label={t('search')} className={cn(inputClass, 'ps-11')} />
      </div>

      {users.isError ? (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {errorMessage(users.error)}
        </p>
      ) : null}
      {users.isPending ? (
        <div className="flex justify-center py-10">
          <Spinner />
        </div>
      ) : null}
      {users.data && shown.length === 0 ? <p className="py-6 text-center text-slate-500 dark:text-slate-400">{query ? t('noMatches') : t('empty')}</p> : null}

      <ul className="space-y-2" aria-label={t('title')}>
        {shown.map((user) => (
          <li key={user.id}>
            <Link
              to={`/users/${user.id}`}
              className="flex min-h-16 items-center gap-3 rounded-2xl border border-slate-200 bg-white p-3 hover:border-indigo-300 dark:border-slate-800 dark:bg-slate-900 dark:hover:border-indigo-700"
            >
              <span aria-hidden="true" className="flex size-11 shrink-0 items-center justify-center rounded-full bg-indigo-100 font-bold text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">
                {initials(user.displayName)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-slate-900 dark:text-slate-50">{user.displayName}</span>
                  <Badge tone={user.role === 'ADMIN' ? 'violet' : 'sky'} data-testid={`role-${user.username}`}>
                    {t(`role.${user.role}`)}
                  </Badge>
                  {user.id === me?.id ? <Badge tone="indigo">{t('you')}</Badge> : null}
                  <Badge tone={user.isActive ? 'green' : 'gray'}>{user.isActive ? t('status.active') : t('status.inactive')}</Badge>
                </span>
                <span className="block text-sm text-slate-500 dark:text-slate-400">
                  <span className="ltr-isolate">{user.username}</span>
                  {' · '}
                  {t('lastLogin')}: {user.lastLoginAt ? formatDateTime(user.lastLoginAt, locale) : t('never')}
                </span>
              </span>
              <Icon name="chevronDown" className="size-5 shrink-0 -rotate-90 text-slate-400 rtl:rotate-90" />
            </Link>
          </li>
        ))}
      </ul>

      <CreateUserSheet open={creating} onClose={closeCreate} onCreated={(user) => navigate(`/users/${user.id}`)} />
    </section>
  );
}
