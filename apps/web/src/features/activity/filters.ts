import { AUDIT_ACTION_CATEGORIES } from '@stockcounter/shared';
import type { ActivityEventDto, AuditActionCategory } from '@stockcounter/shared';
import type { AuditParams } from './api';
import { rangeForPreset } from './dateRange';
import type { DatePreset } from './dateRange';

export const ACTIVITY_PAGE_SIZE = 30;

export interface ActivityFilters {
  preset: DatePreset;
  /** `YYYY-MM-DD`, only used by the `custom` preset. */
  customFrom: string;
  customTo: string;
  userId: string;
  /** `''` = all, `cat:QUANTITY` = a whole category, otherwise one audit action. */
  actionKey: string;
  barcode: string;
  q: string;
  productId: string;
  countSessionId: string;
  page: number;
}

export const DEFAULT_ACTIVITY_FILTERS: ActivityFilters = {
  preset: 'today',
  customFrom: '',
  customTo: '',
  userId: '',
  actionKey: '',
  barcode: '',
  q: '',
  productId: '',
  countSessionId: '',
  page: 1,
};

/** The `action` query value for a filter key: one action or a comma separated category. */
export function actionParam(actionKey: string): string | undefined {
  if (!actionKey) return undefined;
  if (actionKey.startsWith('cat:')) {
    const category = actionKey.slice(4) as AuditActionCategory;
    const actions = AUDIT_ACTION_CATEGORIES[category] as readonly string[] | undefined;
    return actions ? actions.join(',') : undefined;
  }
  return actionKey;
}

/** `GET /api/audit` query for the current filters. Empty fields are left out. */
export function buildAuditParams(filters: ActivityFilters, now: Date): AuditParams {
  const range = rangeForPreset(filters.preset, now, { from: filters.customFrom, to: filters.customTo });
  return {
    ...(range.from ? { from: range.from } : {}),
    ...(range.to ? { to: range.to } : {}),
    ...(filters.userId ? { userId: filters.userId } : {}),
    ...(filters.countSessionId ? { countSessionId: filters.countSessionId } : {}),
    ...(filters.productId ? { productId: filters.productId } : {}),
    ...(filters.barcode ? { barcode: filters.barcode } : {}),
    ...(filters.q ? { q: filters.q } : {}),
    ...(actionParam(filters.actionKey) ? { action: actionParam(filters.actionKey) } : {}),
    order: 'desc',
    page: filters.page,
    pageSize: ACTIVITY_PAGE_SIZE,
  };
}

/** Do the current filters (as sent to the server) accept this live event? Used to prepend new events to page 1. */
export function eventMatches(event: ActivityEventDto, params: AuditParams): boolean {
  const at = new Date(event.createdAt).getTime();
  if (params.from && at < new Date(params.from).getTime()) return false;
  if (params.to && at > new Date(params.to).getTime()) return false;
  if (params.userId && event.userId !== params.userId) return false;
  if (params.countSessionId && event.countSessionId !== params.countSessionId) return false;
  if (params.productId && event.productId !== params.productId) return false;
  if (params.barcode && event.barcode !== params.barcode) return false;
  if (params.action && !params.action.split(',').includes(event.action)) return false;
  if (params.q) {
    const needle = params.q.toLowerCase();
    const haystack = [event.username, event.displayName, event.barcode, event.reason, event.productName, event.action];
    if (!haystack.some((value) => value?.toLowerCase().includes(needle))) return false;
  }
  return true;
}
