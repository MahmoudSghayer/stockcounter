import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  ReferenceLiveSource,
  ReferenceLiveUpdate,
  ReferenceLookupResponse,
  ReferenceSearchResponse,
  ReferenceSourceDto,
  ReferenceStatusResponse,
  ReferenceSyncResponse,
  StoredReferenceSource,
} from '@stockcounter/shared';
import { api } from '../../api/client';

/** Thin typed wrappers over `/api/reference` and the hooks the admin page uses. Admin endpoints need an ADMIN login. */
export const referenceApi = {
  status: (signal?: AbortSignal) => api.get<ReferenceStatusResponse>('/reference/status', undefined, signal),
  sync: (source?: StoredReferenceSource) => api.post<ReferenceSyncResponse>('/reference/sync', source ? { source } : {}),
  setSource: (id: StoredReferenceSource, enabled: boolean) => api.patch<ReferenceSourceDto>(`/reference/sources/${id}`, { enabled }),
  setLive: (id: ReferenceLiveSource, body: ReferenceLiveUpdate) => api.patch<ReferenceStatusResponse>(`/reference/live/${id}`, body),
  lookup: (barcode: string) => api.get<ReferenceLookupResponse>(`/reference/lookup/${encodeURIComponent(barcode)}`),
  search: (q: string, limit = 10) => api.get<ReferenceSearchResponse>('/reference/search', { q, limit }),
};

export const referenceKeys = { status: ['reference', 'status'] as const };

/** The status while a sync runs is polled every 2 s; otherwise it is only refreshed on focus. */
export function useReferenceStatus() {
  return useQuery({
    queryKey: referenceKeys.status,
    queryFn: ({ signal }) => referenceApi.status(signal),
    refetchInterval: (query) => (query.state.data?.syncing ? 2000 : false),
  });
}

export function useSync() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (source?: StoredReferenceSource) => referenceApi.sync(source),
    onSettled: () => client.invalidateQueries({ queryKey: referenceKeys.status }),
  });
}

export function useSourceSwitch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: StoredReferenceSource; enabled: boolean }) => referenceApi.setSource(id, enabled),
    onSettled: () => client.invalidateQueries({ queryKey: referenceKeys.status }),
  });
}

export function useLiveSwitch() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: ReferenceLiveSource; body: ReferenceLiveUpdate }) => referenceApi.setLive(id, body),
    onSuccess: (status) => client.setQueryData(referenceKeys.status, status),
    onSettled: () => client.invalidateQueries({ queryKey: referenceKeys.status }),
  });
}
