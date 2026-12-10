import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CountSessionDto,
  CountSessionListResponse,
  CountSessionResponse,
  CountSessionStatus,
  DoubleCountsResponse,
  ReviewDoubleCountResponse,
} from '@stockcounter/shared';
import { api } from '../../api/client';
import { qk } from '../../api/queryKeys';

export interface SessionListParams {
  status?: CountSessionStatus | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
  /** 1 = the trash instead of the normal sessions (administrators only). */
  deleted?: 1 | undefined;
}

export type SessionTransition = 'complete' | 'reopen' | 'archive';
export type TrashAction = 'delete' | 'restore';

export const sessionsApi = {
  list: (params: SessionListParams, signal?: AbortSignal) => api.get<CountSessionListResponse>('/count-sessions', params, signal),
  get: (id: string) => api.get<CountSessionResponse>(`/count-sessions/${id}`),
  create: (body: { clientOpId: string; name: string; copyFromSessionId?: string }) =>
    api.post<CountSessionResponse>('/count-sessions', body),
  transition: (id: string, kind: SessionTransition, body: { clientOpId: string; reason?: string }) =>
    api.post<CountSessionResponse>(`/count-sessions/${id}/${kind}`, body),
  trash: (id: string, kind: TrashAction, body: { clientOpId: string }) =>
    api.post<CountSessionResponse>(`/count-sessions/${id}/${kind}`, body),
  doubleCounts: (id: string) => api.get<DoubleCountsResponse>(`/count-sessions/${id}/double-counts`),
  reviewDoubleCount: (id: string, productId: string, body: { clientOpId: string; reviewed: boolean }) =>
    api.post<ReviewDoubleCountResponse>(`/count-sessions/${id}/double-counts/${productId}/review`, body),
};

/** The products two or more workers counted (administrators only: a worker gets 403, so keep `enabled` false for them). */
export function useDoubleCounts(sessionId: string, enabled: boolean) {
  return useQuery({
    queryKey: qk.sessions.doubleCounts(sessionId),
    queryFn: () => sessionsApi.doubleCounts(sessionId),
    enabled,
    retry: false,
  });
}

/** Sessions, newest first. Kept fresh by `session:status` and product events (they invalidate `['count-sessions']`). */
export function useSessionsList(params: SessionListParams, enabled = true) {
  return useQuery({
    queryKey: qk.sessions.list(params),
    queryFn: ({ signal }) => sessionsApi.list(params, signal),
    placeholderData: keepPreviousData,
    enabled,
  });
}

/** One session with its totals. */
export function useSession(id: string | undefined) {
  return useQuery({
    queryKey: qk.sessions.detail(id ?? ''),
    queryFn: () => sessionsApi.get(id ?? ''),
    enabled: Boolean(id),
    select: (data) => data.session,
  });
}

/** After a create/transition: refresh every session query and the products of the (new) active session. */
export function useSessionMutationEffects() {
  const queryClient = useQueryClient();
  return (session: CountSessionDto) => {
    queryClient.setQueryData<CountSessionResponse>(qk.sessions.detail(session.id), { session });
    queryClient.setQueryData(qk.sessions.active, (old: { session: CountSessionDto | null } | undefined) => {
      if (session.status === 'ACTIVE') return { session };
      return old?.session?.id === session.id ? { session: null } : old;
    });
    void queryClient.invalidateQueries({ queryKey: qk.sessions.all });
    void queryClient.invalidateQueries({ queryKey: qk.products.all });
  };
}

export function useCreateSession() {
  const applied = useSessionMutationEffects();
  return useMutation({
    mutationFn: (body: { clientOpId: string; name: string; copyFromSessionId?: string }) => sessionsApi.create(body),
    onSuccess: ({ session }) => applied(session),
  });
}

/**
 * Move a session to the trash or take it out. A deleted session leaves the lists, the products, the dashboard numbers
 * and analytics, so all of those are read again.
 */
export function useTrashSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; kind: TrashAction; clientOpId: string }) =>
      sessionsApi.trash(input.id, input.kind, { clientOpId: input.clientOpId }),
    onSuccess: ({ session }) => {
      queryClient.removeQueries({ queryKey: qk.sessions.detail(session.id) });
      for (const queryKey of [qk.sessions.all, qk.products.all, ['inventory-ui'], ['analytics']]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });
}

export function useTransitionSession() {
  const applied = useSessionMutationEffects();
  return useMutation({
    mutationFn: (input: { id: string; kind: SessionTransition; clientOpId: string; reason?: string }) =>
      sessionsApi.transition(input.id, input.kind, {
        clientOpId: input.clientOpId,
        ...(input.reason ? { reason: input.reason } : {}),
      }),
    onSuccess: ({ session }) => applied(session),
  });
}
