import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui/Button';

/** Chrome cannot link to its own pages: the address is shown as text to copy. */
export const FLAG_PAGE = 'chrome://flags/#unsafely-treat-insecure-origin-as-secure';

/**
 * A large, selectable box with a Copy button. `navigator.clipboard` does not exist on plain http, so Copy tries it, then
 * the old `execCommand('copy')`, and otherwise leaves the text SELECTED with a hint (press and hold, tap Copy).
 */
function CopyBox({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation('scanner');
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<'idle' | 'copied' | 'selected'>('idle');

  const copy = async (): Promise<void> => {
    const field = input.current;
    if (!field) return;
    field.focus();
    field.select();
    field.setSelectionRange(0, value.length);
    try {
      if (typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        setState('copied');
        return;
      }
    } catch {
      // blocked on this page: use the fallbacks below
    }
    try {
      if (document.execCommand('copy')) {
        setState('copied');
        return;
      }
    } catch {
      // not allowed either
    }
    setState('selected');
  };

  return (
    <div className="space-y-1.5">
      <p className="text-sm font-semibold">{label}</p>
      <div className="flex gap-2">
        <input
          ref={input}
          readOnly
          dir="ltr"
          value={value}
          aria-label={label}
          onFocus={(e) => e.currentTarget.select()}
          className="min-h-14 min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 font-mono text-base text-slate-900 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100"
        />
        <Button type="button" size="lg" variant="secondary" onClick={() => void copy()}>
          {state === 'copied' ? t('flag.copied') : t('flag.copy')}
        </Button>
      </div>
      {state === 'selected' ? <p role="status" className="text-sm text-slate-600 dark:text-slate-300">{t('flag.selected')}</p> : null}
    </div>
  );
}

/**
 * "Enable live scanning (1-minute setup)": shown only on Android Chrome over plain http. It lets the person allow THIS
 * address once in Chrome's flags; after Relaunch the page sees `isSecureContext === true` and goes live by itself.
 */
export function AndroidFlagCard({ origin = window.location.origin }: { origin?: string }) {
  const { t } = useTranslation('scanner');
  return (
    <section className="space-y-4 rounded-3xl border-2 border-indigo-300 bg-indigo-50 p-5 text-indigo-950 dark:border-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-50">
      <h2 className="text-lg font-bold">{t('flag.title')}</h2>
      <p className="text-sm">{t('flag.intro')}</p>
      <CopyBox label={t('flag.originLabel')} value={origin} />
      <CopyBox label={t('flag.flagLabel')} value={FLAG_PAGE} />
      <p className="text-sm font-medium">{t('flag.step3')}</p>
      <p className="text-sm font-medium">{t('flag.step4')}</p>
      <p className="text-xs opacity-80">{t('flag.footnote')}</p>
    </section>
  );
}
