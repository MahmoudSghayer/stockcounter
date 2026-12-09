import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { AuditEventDetailResponse, AuditListResponse, MyActivityResponse, UserListResponse } from '@stockcounter/shared';
import { api } from '../../api/client';

/**
 * Query keys of the inventory screens' audit reads. They are deliberately NOT under `['audit']`: the app-wide socket
 * invalidates that prefix on EVERY `activity:new`, which would refetch these lists once per event of every user
 * (18 counters scanning = a request storm). These screens update from the live feed instead (see `stream.ts`) and
 * reconcile with the server on a throttle; a socket reconnect still refetches everything.
 */
export const auditKeys = {
  list: (params: object) => ['inventory-ui', 'audit', 'list', params] as const,
  detail: (id: string) => ['inventory-ui', 'audit', 'detail', id] as const,
  users: ['inventory-ui', 'users'] as const,
  today: (userId: string) => ['inventory-ui', 'today', userId] as const,
  recent: (sessionId: string) => ['inventory-ui', 'recent', sessionId] as const,
  mine: ['inventory-ui', 'mine'] as const,
};

/** `GET /api/audit/mine`: the signed-in user's own latest actions, newest first (any role). The server's own type, so drift breaks the build. */
export type MyActionsResponse = MyActivityResponse;

/** Query of `GET /api/audit` (admin only). `action` is one action or a comma separated list. */
export interface AuditParams {
  from?: string | undefined;
  to?: string | undefined;
  userId?: string | undefined;
  countSessionId?: string | undefined;
  action?: string | undefined;
  barcode?: string | undefined;
  productId?: string | undefined;
  q?: string | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
  order?: 'asc' | 'desc' | undefined;
  /** Leave out the events of sessions in the trash (dashboard numbers; the activity log shows everything). */
  hideDeletedSessions?: boolean | undefined;
}

export const auditApi = {
  list: (params: AuditParams, signal?: AbortSignal) => api.get<AuditListResponse>('/audit', params, signal),
  detail: (id: string) => api.get<AuditEventDetailResponse>(`/audit/${id}`),
  mine: (limit: number, signal?: AbortSignal) => api.get<MyActionsResponse>('/audit/mine', { limit }, signal),
};

export function useAuditList(params: AuditParams, enabled = true) {
  return useQuery({
    queryKey: auditKeys.list(params),
    queryFn: ({ signal }) => auditApi.list(params, signal),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useAuditDetail(id: string | null) {
  return useQuery({
    queryKey: auditKeys.detail(id ?? ''),
    queryFn: () => auditApi.detail(id ?? ''),
    enabled: Boolean(id),
  });
}

/** Users for the activity filter (admin only). */
export function useUserOptions(enabled: boolean) {
  return useQuery({
    queryKey: auditKeys.users,
    queryFn: () => api.get<UserListResponse>('/users'),
    enabled,
    staleTime: 5 * 60_000,
    select: (data) => data.users,
  });
}
