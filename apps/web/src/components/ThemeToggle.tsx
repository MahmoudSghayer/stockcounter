import { useTranslation } from 'react-i18next';
import { usePreferences } from '../app/preferences';
import { Icon } from './ui/Icon';
import { cn } from './ui/cn';

/** Light ⇄ dark toggle. Saved per user when logged in. */
export function ThemeToggle({ className }: { className?: string }) {
  const { t } = useTranslation('common');
  const { resolvedTheme, setTheme } = usePreferences();
  const dark = resolvedTheme === 'dark';
  return (
    <button
      type="button"
      onClick={() => setTheme(dark ? 'light' : 'dark')}
      aria-label={t('theme.toggle')}
      aria-pressed={dark}
      className={cn(
        'inline-flex size-12 items-center justify-center rounded-xl text-slate-700 hover:bg-slate-200/70 dark:text-slate-200 dark:hover:bg-slate-800',
        className,
      )}
    >
      <Icon name={dark ? 'sun' : 'moon'} />
    </button>
  );
}
