import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { ActivityEventDto, AuditEventDto } from '@stockcounter/shared';
import { Sheet } from '../../components/ui/Sheet';
import { cn } from '../../components/ui/cn';
import { useFormatters } from '../products/kit/format';
import { Badge, ErrorBlock, LoadingBlock } from '../products/kit/states';
import { useSession } from '../sessions/api';
import { useAuditDetail } from './api';
import { describeChange, formatDelta, toneOf } from './describe';
import { ChangeText, useActionLabel } from './EventLine';
import { useStatusLabel } from '../sessions/StatusBadge';
import { useStableCallback } from '../products/kit/useStableCallback';

/** What the drawer can show before the full row (with device and IP) arrives: the broadcast fields. */
type PreviewEvent = ActivityEventDto & Partial<Pick<AuditEventDto, 'authSessionId' | 'deviceId' | 'ip' | 'meta'>>;

function Row({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-slate-100 py-2.5 last:border-b-0 dark:border-slate-800">
      <dt className="shrink-0 text-sm text-slate-500 dark:text-slate-400">{label}</dt>
      <dd className={cn('min-w-0 break-words text-end font-medium', mono && 'ltr-isolate tabular')}>{children}</dd>
    </div>
  );
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function SessionName({ id }: { id: string }) {
  const { data: session } = useSession(id);
  return (
    <Link to={`/sessions/${id}`} className="font-semibold text-indigo-700 underline-offset-2 hover:underline dark:text-indigo-300">
      {session?.name ?? id}
    </Link>
  );
}

function Details({ event }: { event: PreviewEvent }) {
  const { t } = useTranslation('activity');
  const fmt = useFormatters();
  const actionLabel = useActionLabel();
  const statusLabel = useStatusLabel();
  const change = describeChange(event, fmt, statusLabel);
  const hasQty = event.qtyBefore !== null || event.qtyAfter !== null || event.qtyDelta !== null;
  const hasPrice = event.priceBeforeAgorot !== null || event.priceAfterAgorot !== null;
  return (
    <dl>
      <Row label={t('drawer.time')} mono>
        {fmt.dateTime(event.createdAt)}
      </Row>
      <Row label={t('drawer.user')}>
        {event.displayName} <span className="ltr-isolate text-sm text-slate-500">({event.username})</span>
      </Row>
      <Row label={t('drawer.action')}>
        <Badge tone={toneOf(event.action)}>{actionLabel(event.action)}</Badge>
      </Row>
      {event.method ? <Row label={t('drawer.method')}>{t(`drawer.methods.${event.method}`)}</Row> : null}
      {event.countSessionId ? (
        <Row label={t('drawer.session')}>
          <SessionName id={event.countSessionId} />
        </Row>
      ) : null}
      {event.productId ? (
        <Row label={t('drawer.product')}>
          <Link to={`/products/${event.productId}`} className="font-semibold text-indigo-700 underline-offset-2 hover:underline dark:text-indigo-300">
            {event.productName ?? event.productId}
          </Link>
        </Row>
      ) : null}
      {event.barcode ? (
        <Row label={t('drawer.barcode')} mono>
          {event.barcode}
        </Row>
      ) : null}
      {event.unitsPerScan !== null ? (
        <Row label={t('drawer.unitsPerScan')} mono>
          ×{fmt.number(event.unitsPerScan)}
        </Row>
      ) : null}
      {hasQty ? (
        <>
          <Row label={t('drawer.qtyBefore')} mono>
            {event.qtyBefore === null ? '—' : fmt.number(event.qtyBefore)}
          </Row>
          <Row label={t('drawer.qtyDelta')} mono>
            {event.qtyDelta === null ? '—' : formatDelta(event.qtyDelta, fmt)}
          </Row>
          <Row label={t('drawer.qtyAfter')} mono>
            {event.qtyAfter === null ? '—' : fmt.number(event.qtyAfter)}
          </Row>
        </>
      ) : null}
      {hasPrice ? (
        <>
          <Row label={t('drawer.priceBefore')} mono>
            {fmt.money(event.priceBeforeAgorot)}
          </Row>
          <Row label={t('drawer.priceAfter')} mono>
            {fmt.money(event.priceAfterAgorot)}
          </Row>
        </>
      ) : null}
      {change.previous !== null || change.next !== null ? (
        <Row label={t('drawer.change')}>
          <ChangeText event={event} />
        </Row>
      ) : null}
      {event.reason ? <Row label={t('drawer.reason')}>{event.reason}</Row> : null}
      {event.prevValue !== null && event.prevValue !== undefined ? (
        <div className="py-2.5">
          <dt className="mb-1 text-sm text-slate-500 dark:text-slate-400">{t('drawer.prevValue')}</dt>
          <dd>
            <pre className="ltr-isolate max-h-40 overflow-auto rounded-xl bg-slate-100 p-3 text-xs dark:bg-slate-800">{prettyJson(event.prevValue)}</pre>
          </dd>
        </div>
      ) : null}
      {event.newValue !== null && event.newValue !== undefined ? (
        <div className="py-2.5">
          <dt className="mb-1 text-sm text-slate-500 dark:text-slate-400">{t('drawer.newValue')}</dt>
          <dd>
            <pre className="ltr-isolate max-h-40 overflow-auto rounded-xl bg-slate-100 p-3 text-xs dark:bg-slate-800">{prettyJson(event.newValue)}</pre>
          </dd>
        </div>
      ) : null}
      {event.deviceId ? (
        <Row label={t('drawer.device')} mono>
          {event.deviceId}
        </Row>
      ) : null}
      {event.ip ? (
        <Row label={t('drawer.ip')} mono>
          {event.ip}
        </Row>
      ) : null}
      <Row label={t('drawer.operation')} mono>
        {event.operationId}
      </Row>
    </dl>
  );
}

export interface EventDrawerProps {
  /** The event to show; `null` closes the drawer. */
  eventId: string | null;
  /** The row the list already has, shown at once while the full detail loads. */
  preview?: ActivityEventDto | undefined;
  onClose: () => void;
  /** Switch to another event of the same operation. */
  onOpenEvent: (id: string) => void;
}

/** Everything about one audit event, plus the other rows written by the same operation. */
export function EventDrawer({ eventId, preview, onClose, onOpenEvent }: EventDrawerProps) {
  const { t } = useTranslation('activity');
  const fmt = useFormatters();
  const actionLabel = useActionLabel();
  const detail = useAuditDetail(eventId);
  const stableClose = useStableCallback(onClose);
  const event: PreviewEvent | undefined = detail.data?.event ?? (preview?.id === eventId ? preview : undefined);
  const related = detail.data?.related ?? [];

  return (
    <Sheet open={eventId !== null} onClose={stableClose} title={t('drawer.title')}>
      <div className="space-y-5">
        {event ? <Details event={event} /> : detail.isError ? <ErrorBlock error={detail.error} onRetry={() => void detail.refetch()} /> : <LoadingBlock />}
        {event && detail.isError ? <ErrorBlock error={detail.error} onRetry={() => void detail.refetch()} /> : null}
        {related.length > 0 ? (
          <section aria-labelledby="same-operation" className="space-y-2">
            <h3 id="same-operation" className="text-sm font-bold text-slate-700 dark:text-slate-200">
              {t('drawer.sameOperation', { count: related.length })}
            </h3>
            <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 dark:divide-slate-800 dark:border-slate-700">
              {related.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    onClick={() => onOpenEvent(row.id)}
                    className="flex min-h-14 w-full items-center justify-between gap-3 px-4 py-2 text-start hover:bg-slate-50 dark:hover:bg-slate-800"
                  >
                    <span className="min-w-0">
                      <span className="block font-medium">{actionLabel(row.action)}</span>
                      <span className="block truncate text-sm text-slate-500 dark:text-slate-400">{row.productName ?? row.barcode ?? row.displayName}</span>
                    </span>
                    <span className="ltr-isolate shrink-0 text-sm tabular text-slate-500">{fmt.time(row.createdAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </Sheet>
  );
}
