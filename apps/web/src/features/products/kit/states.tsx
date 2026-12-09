import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { isApiError } from '../../../api/client';
import { useErrorMessage } from '../../../api/useErrorMessage';
import { Spinner } from '../../../components/Spinner';
import { Button } from '../../../components/ui/Button';
import { Icon } from '../../../components/ui/Icon';
import { cn } from '../../../components/ui/cn';

/** Loading, error and empty states shared by the inventory screens. */
export function LoadingBlock({ label, className }: { label?: string; className?: string }) {
  const { t } = useTranslation('products');
  return (
    <div role="status" aria-live="polite" className={cn('flex items-center justify-center gap-3 py-12 text-slate-500 dark:text-slate-400', className)}>
      <Spinner className="size-7" />
      <span>{label ?? t('kit.loading')}</span>
    </div>
  );
}

export function ErrorBlock({ error, onRetry, className }: { error: unknown; onRetry?: () => void; className?: string }) {
  const { t } = useTranslation('products');
  const message = useErrorMessage();
  const forbidden = isApiError(error, 'FORBIDDEN');
  return (
    <div
      role="alert"
      className={cn('space-y-3 rounded-2xl border border-red-200 bg-red-50 p-5 text-center dark:border-red-900 dark:bg-red-950/40', className)}
    >
      <div className="flex items-center justify-center gap-2 font-semibold text-red-800 dark:text-red-200">
        <Icon name="alert" className="size-5" />
        {forbidden ? t('kit.forbidden') : t('kit.loadFailed')}
      </div>
      {!forbidden ? <p className="text-sm text-red-700 dark:text-red-300">{message(error)}</p> : null}
      {onRetry && !forbidden ? (
        <Button variant="secondary" onClick={onRetry}>
          {t('kit.retry')}
        </Button>
      ) : null}
    </div>
  );
}

export function EmptyBlock({
  title,
  description,
  action,
  className,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'space-y-3 rounded-2xl border border-dashed border-slate-300 p-8 text-center dark:border-slate-700',
        className,
      )}
    >
      <p className="text-lg font-semibold text-slate-800 dark:text-slate-100">{title}</p>
      {description ? <p className="text-slate-600 dark:text-slate-400">{description}</p> : null}
      {action ? <div className="flex justify-center pt-1">{action}</div> : null}
    </div>
  );
}

/** A notice strip: `tone` info (blue), warning (amber), success (green) or danger (red). */
export function Notice({
  tone = 'info',
  children,
  className,
  role,
}: {
  tone?: 'info' | 'warning' | 'success' | 'danger';
  children: ReactNode;
  className?: string;
  role?: 'status' | 'alert';
}) {
  const tones = {
    info: 'bg-sky-50 text-sky-900 ring-sky-200 dark:bg-sky-950/40 dark:text-sky-100 dark:ring-sky-900',
    warning: 'bg-amber-50 text-amber-900 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-100 dark:ring-amber-900',
    success: 'bg-emerald-50 text-emerald-900 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-100 dark:ring-emerald-900',
    danger: 'bg-red-50 text-red-800 ring-red-200 dark:bg-red-950/40 dark:text-red-200 dark:ring-red-900',
  } as const;
  return (
    <div role={role} className={cn('rounded-xl px-4 py-3 text-sm font-medium ring-1', tones[tone], className)}>
      {children}
    </div>
  );
}

export function Badge({
  tone = 'neutral',
  children,
  className,
}: {
  tone?: 'neutral' | 'green' | 'amber' | 'indigo' | 'slate' | 'red';
  children: ReactNode;
  className?: string;
}) {
  const tones = {
    neutral: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200',
    slate: 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-100',
    green: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
    amber: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
    indigo: 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200',
    red: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200',
  } as const;
  return (
    <span className={cn('inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold', tones[tone], className)}>{children}</span>
  );
}
