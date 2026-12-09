import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../components/ui/cn';
import { useOfflineState } from './OfflineProvider';
import { SyncPanel } from './SyncPanel';

/**
 * The connection badge in the top bar: online (a green dot), offline (red), or "waiting to send: N" (amber), and "needs
 * attention: N" for items the server refused. Tapping it opens the sync panel. Without the offline engine (the login page,
 * tests) `fallback` is shown instead.
 */
export function ConnectionBadge({ fallback }: { fallback: ReactNode }) {
  const { t } = useTranslation('scanner');
  const state = useOfflineState();
  const [open, setOpen] = useState(false);
  if (!state) return <>{fallback}</>;

  const offline = !state.online;
  const tone = offline ? 'offline' : state.errorCount > 0 ? 'errors' : state.waitingCount > 0 ? 'waiting' : 'online';
  const text =
    tone === 'offline'
      ? state.waitingCount > 0
        ? `${t('offline.badge.offline')} · ${state.waitingCount}`
        : t('offline.badge.offline')
      : tone === 'errors'
        ? t('offline.badge.errors', { count: state.errorCount })
        : tone === 'waiting'
          ? t(state.syncing ? 'offline.badge.syncing' : 'offline.badge.waiting', { count: state.waitingCount })
          : t('offline.badge.online');

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="connection-badge"
        data-state={tone}
        aria-label={`${text}. ${t('offline.badge.open')}`}
        className={cn(
          'inline-flex min-h-9 items-center gap-2 rounded-full px-3 py-1 text-sm font-semibold',
          tone === 'online' && 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
          tone === 'waiting' && 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
          (tone === 'offline' || tone === 'errors') && 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200',
        )}
      >
        <span
          className={cn(
            'size-2.5 shrink-0 rounded-full',
            tone === 'online' && 'bg-emerald-500',
            tone === 'waiting' && 'animate-pulse bg-amber-500',
            (tone === 'offline' || tone === 'errors') && 'bg-red-500',
          )}
        />
        <span className={tone === 'online' ? 'hidden min-[420px]:inline' : undefined}>{text}</span>
      </button>
      <SyncPanel open={open} onClose={() => setOpen(false)} />
    </>
  );
}
