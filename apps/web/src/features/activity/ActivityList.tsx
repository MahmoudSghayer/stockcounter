import { useTranslation } from 'react-i18next';
import type { AuditEventDto } from '@stockcounter/shared';
import { cn } from '../../components/ui/cn';
import { useFormatters } from '../products/kit/format';
import { Badge } from '../products/kit/states';
import { describeChange, formatDelta, toneOf } from './describe';
import { useActionLabel } from './EventLine';
import { useStatusLabel } from '../sessions/StatusBadge';

export interface ActivityListProps {
  events: AuditEventDto[];
  freshIds: ReadonlySet<string>;
  onOpen: (event: AuditEventDto) => void;
}

function useChange() {
  const fmt = useFormatters();
  const statusLabel = useStatusLabel();
  return (event: AuditEventDto) => {
    const change = describeChange(event, fmt, statusLabel);
    return {
      ...change,
      deltaText: change.delta !== null && change.delta !== 0 ? formatDelta(change.delta, fmt) : null,
    };
  };
}

function ProductCell({ event }: { event: AuditEventDto }) {
  return (
    <div className="min-w-0">
      {event.productName ? <div className="truncate font-medium">{event.productName}</div> : null}
      {event.barcode ? <div className="ltr-isolate text-sm text-slate-500 dark:text-slate-400">{event.barcode}</div> : null}
      {!event.productName && !event.barcode ? <span className="text-slate-400">—</span> : null}
    </div>
  );
}

/** Desktop: a real table with the columns Time, User, Action, Product, Previous, New. */
function ActivityTable({ events, freshIds, onOpen }: ActivityListProps) {
  const { t } = useTranslation('activity');
  const fmt = useFormatters();
  const actionLabel = useActionLabel();
  const changeOf = useChange();
  return (
    <div className="hidden overflow-x-auto rounded-2xl border border-slate-200 bg-white md:block dark:border-slate-800 dark:bg-slate-900">
      <table className="w-full border-collapse text-base">
        <caption className="sr-only">{t('table.caption')}</caption>
        <thead className="bg-slate-50 text-sm font-semibold text-slate-600 dark:bg-slate-800/70 dark:text-slate-300">
          <tr>
            {(['time', 'user', 'action', 'product', 'previous', 'next'] as const).map((column) => (
              <th key={column} scope="col" className="whitespace-nowrap px-4 py-3 text-start">
                {t(`table.columns.${column}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {events.map((event) => {
            const change = changeOf(event);
            return (
              <tr
                key={event.id}
                onClick={() => onOpen(event)}
                className={cn(
                  'cursor-pointer border-t border-slate-100 align-top hover:bg-indigo-50/60 dark:border-slate-800 dark:hover:bg-indigo-950/30',
                  freshIds.has(event.id) && 'bg-indigo-50 dark:bg-indigo-950/40',
                )}
              >
                <td className="whitespace-nowrap px-4 py-3">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(event);
                    }}
                    aria-label={t('table.open', { action: actionLabel(event.action), time: fmt.dateTime(event.createdAt) })}
                    className="ltr-isolate -mx-2 min-h-11 rounded-lg px-2 text-start tabular text-indigo-700 hover:underline dark:text-indigo-300"
                  >
                    {fmt.dateTime(event.createdAt)}
                  </button>
                </td>
                <td className="px-4 py-3">
                  <div className="font-medium">{event.displayName}</div>
                  <div className="ltr-isolate text-sm text-slate-500 dark:text-slate-400">{event.username}</div>
                </td>
                <td className="px-4 py-3">
                  <Badge tone={toneOf(event.action)}>{actionLabel(event.action)}</Badge>
                </td>
                <td className="max-w-xs px-4 py-3">
                  <ProductCell event={event} />
                </td>
                <td className="ltr-isolate whitespace-nowrap px-4 py-3 text-end tabular">{change.previous ?? '—'}</td>
                <td className="ltr-isolate whitespace-nowrap px-4 py-3 text-end tabular">
                  {change.next ?? '—'}
                  {change.deltaText ? <span className="ms-2 text-sm text-slate-500">({change.deltaText})</span> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Phones: one card per event. */
function ActivityCards({ events, freshIds, onOpen }: ActivityListProps) {
  const { t } = useTranslation('activity');
  const fmt = useFormatters();
  const actionLabel = useActionLabel();
  const changeOf = useChange();
  return (
    <ul className="space-y-2 md:hidden" aria-label={t('table.caption')}>
      {events.map((event) => {
        const change = changeOf(event);
        const hasChange = change.previous !== null || change.next !== null;
        return (
          <li key={event.id}>
            <button
              type="button"
              onClick={() => onOpen(event)}
              className={cn(
                'block w-full space-y-1.5 rounded-2xl border border-slate-200 bg-white p-4 text-start active:bg-slate-50 dark:border-slate-800 dark:bg-slate-900 dark:active:bg-slate-800',
                freshIds.has(event.id) && 'border-indigo-300 bg-indigo-50 dark:border-indigo-800 dark:bg-indigo-950/40',
              )}
            >
              <span className="flex items-center justify-between gap-2">
                <Badge tone={toneOf(event.action)}>{actionLabel(event.action)}</Badge>
                <span className="ltr-isolate text-sm tabular text-slate-500 dark:text-slate-400">{fmt.dateTime(event.createdAt)}</span>
              </span>
              <span className="block font-medium">{event.displayName}</span>
              {event.productName || event.barcode ? (
                <span className="block text-sm text-slate-600 dark:text-slate-300">
                  {event.productName ? <span className="font-medium">{event.productName}</span> : null}{' '}
                  {event.barcode ? <span className="ltr-isolate text-slate-500">{event.barcode}</span> : null}
                </span>
              ) : null}
              {hasChange ? (
                <span className="ltr-isolate block text-base font-semibold tabular">
                  {change.previous ?? '—'} → {change.next ?? '—'}
                  {change.deltaText ? <span className="ms-2 text-sm font-normal text-slate-500">({change.deltaText})</span> : null}
                </span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function ActivityList(props: ActivityListProps) {
  return (
    <>
      <ActivityTable {...props} />
      <ActivityCards {...props} />
    </>
  );
}
