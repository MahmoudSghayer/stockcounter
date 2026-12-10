import { Suspense, useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useActiveSession } from '../api/sessions';
import { LanguageSwitcher } from '../components/LanguageSwitcher';
import { Spinner } from '../components/Spinner';
import { ThemeToggle } from '../components/ThemeToggle';
import { Icon } from '../components/ui/Icon';
import { Sheet } from '../components/ui/Sheet';
import { cn } from '../components/ui/cn';
import { useAuth } from '../features/auth/AuthContext';
import { ConnectionBadge } from '../offline/ConnectionBadge';
import { useConnectionState } from '../realtime/RealtimeProvider';
import { visibleNavItems } from './nav';
import type { NavId, NavItem } from './nav';

function useNavLabel(): (id: NavId) => string {
  // Every feature owns its namespace; the nav label is each namespace's `title`.
  const { t } = useTranslation([
    'dashboard',
    'scanner',
    'products',
    'catalog',
    'sessions',
    'activity',
    'excel',
    'analytics',
    'live',
    'reference-data',
    'users',
    'settings',
  ]);
  return (id) => {
    switch (id) {
      case 'dashboard':
        return t('dashboard:title');
      case 'scanner':
        return t('scanner:title');
      case 'products':
        return t('products:title');
      case 'catalog':
        return t('catalog:title');
      case 'sessions':
        return t('sessions:title');
      case 'activity':
        return t('activity:title');
      case 'excel':
        return t('excel:title');
      case 'analytics':
        return t('analytics:title');
      case 'live':
        return t('live:title');
      case 'reference-data':
        return t('reference-data:title');
      case 'users':
        return t('users:title');
      case 'settings':
        return t('settings:title');
    }
  };
}

/** Short label for the narrow bottom tab bar: scanner and sessions have a `short` string, the rest fit as is. */
function useTabLabel(): (id: NavId) => string {
  const { t } = useTranslation(['scanner', 'sessions']);
  const full = useNavLabel();
  return (id) => {
    if (id === 'scanner') return t('scanner:short');
    if (id === 'sessions') return t('sessions:short');
    return full(id);
  };
}

function SessionChip() {
  const { t } = useTranslation('common');
  const { data: session, isPending } = useActiveSession();
  if (isPending) return <span className="h-8 w-28 animate-pulse rounded-full bg-slate-200 dark:bg-slate-800" />;
  return (
    <span
      title={session ? t('session.active') : t('session.none')}
      className={cn(
        'inline-flex min-w-0 max-w-[11rem] items-center gap-2 truncate rounded-full px-3 py-1.5 text-sm font-semibold',
        session
          ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
          : 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400',
      )}
    >
      <span className={cn('size-2 shrink-0 rounded-full', session ? 'bg-emerald-500' : 'bg-slate-400')} />
      <span className="truncate">{session ? session.name : t('session.none')}</span>
    </span>
  );
}

function ConnectionDot() {
  const { t } = useTranslation('common');
  const state = useConnectionState();
  const label = t(`connection.${state}`);
  return (
    <span title={label} role="status" aria-label={label} className="inline-flex size-6 items-center justify-center">
      <span
        className={cn(
          'size-2.5 rounded-full',
          state === 'connected' && 'bg-emerald-500',
          state === 'connecting' && 'animate-pulse bg-amber-500',
          state === 'disconnected' && 'bg-red-500',
        )}
      />
    </span>
  );
}

function UserBlock({ onNavigate }: { onNavigate?: () => void }) {
  const { t } = useTranslation('common');
  const { user, logout } = useAuth();
  if (!user) return null;
  return (
    <div className="space-y-2">
      <div className="px-1 text-sm text-slate-500 dark:text-slate-400">
        {t('user.signedInAs')}
        <div className="truncate text-base font-semibold text-slate-900 dark:text-slate-100">{user.displayName}</div>
      </div>
      <button
        type="button"
        onClick={() => {
          onNavigate?.();
          void logout();
        }}
        className="flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-base font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/50"
      >
        <Icon name="logout" className="size-5 rtl:-scale-x-100" />
        {t('user.logout')}
      </button>
    </div>
  );
}

function SidebarLink({ item, label }: { item: NavItem; label: string }) {
  return (
    <NavLink
      to={item.path}
      end={item.path === '/'}
      className={({ isActive }) =>
        cn(
          'flex min-h-12 items-center gap-3 rounded-xl px-3 text-base font-medium transition-colors',
          isActive
            ? 'bg-indigo-600 text-white'
            : 'text-slate-700 hover:bg-slate-200/70 dark:text-slate-200 dark:hover:bg-slate-800',
        )
      }
    >
      <Icon name={item.id} className="size-5" />
      {label}
    </NavLink>
  );
}

function Sidebar() {
  const { t } = useTranslation('common');
  const { user } = useAuth();
  const label = useNavLabel();
  return (
    <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 flex-col gap-4 border-e border-slate-200 bg-white p-4 md:flex dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-center gap-3 px-1 py-2">
        <div className="flex size-10 items-center justify-center rounded-xl bg-indigo-600 text-white">
          <Icon name="scanner" className="size-6" />
        </div>
        <span className="text-xl font-extrabold">{t('appName')}</span>
      </div>
      <nav aria-label={t('nav.main')} className="flex flex-1 flex-col gap-1 overflow-y-auto">
        {visibleNavItems(user?.role).map((item) => (
          <SidebarLink key={item.id} item={item} label={label(item.id)} />
        ))}
      </nav>
      <div className="space-y-3 border-t border-slate-200 pt-3 dark:border-slate-800">
        <div className="flex items-center justify-between">
          <LanguageSwitcher />
          <ThemeToggle />
        </div>
        <UserBlock />
      </div>
    </aside>
  );
}

function TopBar() {
  const { t } = useTranslation('common');
  return (
    <header className="sticky top-0 z-30 flex items-center justify-between gap-3 border-b border-slate-200 bg-white/90 px-4 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))] backdrop-blur md:justify-end dark:border-slate-800 dark:bg-slate-900/90">
      <span className="text-lg font-extrabold md:hidden">{t('appName')}</span>
      <div className="flex items-center gap-2">
        <SessionChip />
        <ConnectionBadge fallback={<ConnectionDot />} />
      </div>
    </header>
  );
}

function BottomTabs() {
  const { t } = useTranslation('common');
  const { user } = useAuth();
  const label = useTabLabel();
  const [moreOpen, setMoreOpen] = useState(false);
  const items = visibleNavItems(user?.role);
  const byId = (id: NavId) => items.find((i) => i.id === id);
  const overflow = items.filter((i) => !i.tab);

  const tab = (item: NavItem | undefined) =>
    item ? (
      <NavLink
        key={item.id}
        to={item.path}
        end={item.path === '/'}
        className={({ isActive }) =>
          cn(
            'flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 text-xs font-semibold',
            isActive ? 'text-indigo-600 dark:text-indigo-400' : 'text-slate-500 dark:text-slate-400',
          )
        }
      >
        <Icon name={item.id} className="size-6" />
        <span className="max-w-full truncate">{label(item.id)}</span>
      </NavLink>
    ) : null;

  const scanner = byId('scanner');
  return (
    <>
      <nav
        aria-label={t('nav.mobile')}
        className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden dark:border-slate-800 dark:bg-slate-900/95"
      >
        <div className="grid grid-cols-5 items-end">
          {tab(byId('dashboard'))}
          {tab(byId('products'))}
          {scanner ? (
            <NavLink
              to={scanner.path}
              aria-label={label('scanner')}
              className="relative flex flex-col items-center justify-end pb-1 text-xs font-bold text-indigo-600 dark:text-indigo-400"
            >
              <span className="-mt-7 flex size-16 items-center justify-center rounded-full bg-indigo-600 text-white shadow-lg ring-4 ring-slate-50 dark:ring-slate-950">
                <Icon name="scanner" className="size-8" />
              </span>
              <span className="mt-0.5">{label('scanner')}</span>
            </NavLink>
          ) : (
            <span />
          )}
          {tab(byId('sessions'))}
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            className="flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 text-xs font-semibold text-slate-500 dark:text-slate-400"
          >
            <Icon name="more" className="size-6" />
            {t('more')}
          </button>
        </div>
      </nav>

      <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title={t('more')}>
        <div className="space-y-5">
          <div className="grid gap-1">
            {overflow.map((item) => (
              <NavLink
                key={item.id}
                to={item.path}
                onClick={() => setMoreOpen(false)}
                className={({ isActive }) =>
                  cn(
                    'flex min-h-14 items-center gap-3 rounded-xl px-3 text-lg font-medium',
                    isActive
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-800 hover:bg-slate-100 dark:text-slate-100 dark:hover:bg-slate-800',
                  )
                }
              >
                <Icon name={item.id} />
                {label(item.id)}
              </NavLink>
            ))}
          </div>
          <div className="flex items-center justify-between border-t border-slate-200 pt-3 dark:border-slate-800">
            <LanguageSwitcher />
            <ThemeToggle />
          </div>
          <UserBlock onNavigate={() => setMoreOpen(false)} />
        </div>
      </Sheet>
    </>
  );
}

/** The authenticated shell: sidebar on desktop, top bar + bottom tab bar (Scanner prominent) on mobile. */
export function AppLayout() {
  return (
    <div className="min-h-dvh bg-slate-50 text-slate-900 md:flex dark:bg-slate-950 dark:text-slate-100">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        <main className="flex-1 pb-28 md:pb-10">
          <Suspense
            fallback={
              <div className="flex justify-center py-16">
                <Spinner className="size-10" />
              </div>
            }
          >
            <Outlet />
          </Suspense>
        </main>
      </div>
      <BottomTabs />
    </div>
  );
}
