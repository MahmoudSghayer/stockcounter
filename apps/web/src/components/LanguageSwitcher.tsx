import { useTranslation } from 'react-i18next';
import { usePreferences } from '../app/preferences';
import { LANGUAGE_LABELS } from '../i18n/languages';
import { Icon } from './ui/Icon';
import { cn } from './ui/cn';

/** Hebrew ⇄ English toggle (shows the language you would switch TO). Saved per user when logged in. */
export function LanguageSwitcher({ className }: { className?: string }) {
  const { t } = useTranslation('common');
  const { locale, setLocale } = usePreferences();
  const target = locale === 'he' ? 'en' : 'he';
  return (
    <button
      type="button"
      onClick={() => setLocale(target)}
      aria-label={t('language.switchTo')}
      lang={target}
      className={cn(
        'inline-flex min-h-12 items-center gap-2 rounded-xl px-3 text-base font-semibold text-slate-700 hover:bg-slate-200/70 dark:text-slate-200 dark:hover:bg-slate-800',
        className,
      )}
    >
      <Icon name="globe" className="size-5" />
      {LANGUAGE_LABELS[target].native}
    </button>
  );
}
