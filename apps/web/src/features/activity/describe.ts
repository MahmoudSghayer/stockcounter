import { AUDIT_ACTION_CATEGORIES } from '@stockcounter/shared';
import type { ActivityEventDto, AuditAction, AuditActionCategory } from '@stockcounter/shared';
import type { Formatters } from '../products/kit/format';

export type EventTone = 'neutral' | 'green' | 'amber' | 'indigo' | 'slate' | 'red';

const QTY_ACTION_SET: ReadonlySet<AuditAction> = new Set<AuditAction>(AUDIT_ACTION_CATEGORIES.QUANTITY);

export function categoryOf(action: AuditAction): AuditActionCategory {
  for (const [category, actions] of Object.entries(AUDIT_ACTION_CATEGORIES) as Array<[AuditActionCategory, readonly AuditAction[]]>) {
    if (actions.includes(action)) return category;
  }
  return 'ADMIN';
}

/** Badge colour of an action: green = units added, red = removed/failed, amber = corrections and price, indigo = structure. */
export function toneOf(action: AuditAction): EventTone {
  switch (action) {
    case 'QTY_ADD':
      return 'green';
    case 'QTY_REMOVE':
    case 'LOGIN_FAILED':
    case 'SESSION_DELETE':
      return 'red';
    case 'QTY_CORRECTION':
    case 'PRICE_CHANGE':
    case 'PRODUCT_NAME_CHANGE':
    case 'PRODUCT_EDIT':
      return 'amber';
    case 'QTY_SET':
    case 'PRODUCT_CREATE':
    case 'PACK_LINK_ADD':
    case 'PACK_LINK_REMOVE':
    case 'SESSION_CREATE':
    case 'SESSION_COMPLETE':
    case 'SESSION_REOPEN':
    case 'SESSION_ARCHIVE':
    case 'SESSION_RESTORE':
      return 'indigo';
    case 'LOGIN':
    case 'LOGOUT':
      return 'slate';
    default:
      return 'neutral';
  }
}

export function isQuantityAction(action: AuditAction): boolean {
  return QTY_ACTION_SET.has(action);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** A short human text for an arbitrary JSON value (used when an action has no dedicated rendering). */
export function summarizeValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value || null;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(summarizeValue).filter((part): part is string => part !== null);
    return parts.length > 0 ? parts.join(', ') : null;
  }
  const record = asRecord(value);
  if (!record) return null;
  const entries = Object.entries(record).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object');
  if (entries.length === 0) return null;
  if (entries.length === 1) return String(entries[0]?.[1]);
  return entries
    .slice(0, 3)
    .map(([key, v]) => `${key}: ${String(v)}`)
    .join(', ');
}

export interface EventChange {
  previous: string | null;
  next: string | null;
  /** Net unit change for quantity events (shown as +5 / −3). */
  delta: number | null;
}

/** What the "Previous" and "New" columns show for one event. */
export function describeChange(
  event: Pick<
    ActivityEventDto,
    'action' | 'prevValue' | 'newValue' | 'qtyBefore' | 'qtyAfter' | 'qtyDelta' | 'priceBeforeAgorot' | 'priceAfterAgorot' | 'unitsPerScan'
  >,
  fmt: Formatters,
  statusLabel: (status: string) => string = (status) => status,
): EventChange {
  const prev = asRecord(event.prevValue);
  const next = asRecord(event.newValue);
  const result: EventChange = { previous: null, next: null, delta: null };

  if (isQuantityAction(event.action)) {
    return {
      previous: event.qtyBefore === null ? null : fmt.number(event.qtyBefore),
      next: event.qtyAfter === null ? null : fmt.number(event.qtyAfter),
      delta: event.qtyDelta,
    };
  }

  switch (event.action) {
    case 'PRICE_CHANGE':
      return {
        previous: event.priceBeforeAgorot === null ? null : fmt.money(event.priceBeforeAgorot),
        next: event.priceAfterAgorot === null ? null : fmt.money(event.priceAfterAgorot),
        delta: null,
      };
    case 'PRODUCT_NAME_CHANGE':
      return { previous: summarizeValue(prev?.name), next: summarizeValue(next?.name), delta: null };
    case 'PRODUCT_CREATE': {
      const price = typeof next?.unitPriceAgorot === 'number' ? next.unitPriceAgorot : event.priceAfterAgorot;
      return { previous: null, next: price === null || price === undefined ? null : fmt.money(price), delta: null };
    }
    case 'PACK_LINK_ADD':
    case 'PACK_LINK_REMOVE': {
      const link = event.action === 'PACK_LINK_ADD' ? next : prev;
      const barcode = typeof link?.barcode === 'string' ? link.barcode : null;
      const units = typeof link?.unitsPerScan === 'number' ? link.unitsPerScan : event.unitsPerScan;
      const text = barcode ? `${barcode} ×${units ?? '?'}` : null;
      return event.action === 'PACK_LINK_ADD' ? { ...result, next: text } : { ...result, previous: text };
    }
    case 'SESSION_CREATE':
    case 'SESSION_COMPLETE':
    case 'SESSION_REOPEN':
    case 'SESSION_ARCHIVE': {
      const from = typeof prev?.status === 'string' ? statusLabel(prev.status) : null;
      const to = typeof next?.status === 'string' ? statusLabel(next.status) : null;
      return { previous: from, next: to ?? summarizeValue(next?.name), delta: null };
    }
    // The status does not change (the action says what happened): show which session it was.
    case 'SESSION_DELETE':
    case 'SESSION_RESTORE':
      return { ...result, next: summarizeValue(next?.name) };
    case 'BARCODE_SCAN':
    case 'LOGIN':
    case 'LOGOUT':
    case 'LOGIN_FAILED':
      return result;
    default:
      return { previous: summarizeValue(event.prevValue), next: summarizeValue(event.newValue), delta: null };
  }
}

/** `+5` / `−3` / `0` with a real minus sign. */
export function formatDelta(delta: number, fmt: Formatters): string {
  if (delta > 0) return `+${fmt.number(delta)}`;
  if (delta < 0) return `−${fmt.number(Math.abs(delta))}`;
  return fmt.number(0);
}
