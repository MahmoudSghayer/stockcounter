import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { ActivityEventDto } from '@stockcounter/shared';
import { cn } from '../../components/ui/cn';
import { useFormatters } from '../products/kit/format';
import { Badge } from '../products/kit/states';
import { describeChange, formatDelta, toneOf } from './describe';
import { useStatusLabel } from '../sessions/StatusBadge';

/** The translated name of an audit action ("Quantity added"). */
export function useActionLabel(): (action: ActivityEventDto['action']) => string {
  const { t } = useTranslation('activity');
  return (action) => t(`actions.${action}`);
}

/** `10 → 15` (or `+5` with it) as plain, direction-isolated text. Renders nothing for events without a change. */
export function ChangeText({ event, className }: { event: ActivityEventDto; className?: string }) {
  const fmt = useFormatters();
  const statusLabel = useStatusLabel();
  const change = describeChange(event, fmt, statusLabel);
  if (change.previous === null && change.next === null) return null;
  return (
    <span className={cn('ltr-isolate tabular', className)}>
      {change.previous ?? '—'} → {change.next ?? '—'}
      {change.delta !== null && change.delta !== 0 ? ` (${formatDelta(change.delta, fmt)})` : ''}
    </span>
  );
}

export interface EventLineProps {
  event: ActivityEventDto;
  /** Highlight a just-arrived event. */
  fresh?: boolean;
  /** Make the whole line a link (e.g. to `/activity?event=ID`) or a button. */
  to?: string;
  onClick?: () => void;
}

/** One compact event: time, who, what, which product, the change. Used by the dashboard feed and the product history. */
export function EventLine({ event, fresh = false, to, onClick }: EventLineProps) {
  const fmt = useFormatters();
  const actionLabel = useActionLabel();
  const body = (
    <>
      <span className="ltr-isolate w-12 shrink-0 pt-0.5 text-sm tabular text-slate-500 dark:text-slate-400">{fmt.time(event.createdAt)}</span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Badge tone={toneOf(event.action)}>{actionLabel(event.action)}</Badge>
          <span className="truncate font-medium text-slate-900 dark:text-slate-100">{event.displayName}</span>
        </span>
        <span className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-sm text-slate-600 dark:text-slate-300">
          {event.productName ? <span className="truncate font-medium">{event.productName}</span> : null}
          {!event.productName && event.barcode ? <span className="ltr-isolate">{event.barcode}</span> : null}
          <ChangeText event={event} />
        </span>
      </span>
    </>
  );
  const itemClass = cn(
    'flex w-full items-start gap-3 rounded-xl px-3 py-3 text-start',
    fresh && 'bg-indigo-50 ring-1 ring-indigo-200 dark:bg-indigo-950/40 dark:ring-indigo-900',
    (to || onClick) && 'hover:bg-slate-50 dark:hover:bg-slate-800/60',
  );
  return (
    <li>
      {to ? (
        <Link to={to} className={itemClass}>
          {body}
        </Link>
      ) : onClick ? (
        <button type="button" onClick={onClick} className={itemClass}>
          {body}
        </button>
      ) : (
        <div className={itemClass}>{body}</div>
      )}
    </li>
  );
}
