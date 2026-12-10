import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { LiveCountResponse } from '@stockcounter/shared';
import { api } from '../../api/client';

export const liveKeys = {
  all: ['analytics', 'live'] as const,
  one: (sessionId?: string) => ['analytics', 'live', sessionId ?? 'active'] as const,
};

/** A safety net under the socket: if an event is ever missed, the numbers still catch up within this time. */
export const LIVE_POLL_MS = 30_000;

/** The live count-day numbers of the ACTIVE session (or one session by id). Admin only: a Worker's call is a 403. */
export function useLive(sessionId?: string) {
  return useQuery({
    queryKey: liveKeys.one(sessionId),
    queryFn: ({ signal }) => api.get<LiveCountResponse>('/analytics/live', sessionId ? { sessionId } : undefined, signal),
    placeholderData: keepPreviousData,
    refetchInterval: LIVE_POLL_MS,
    staleTime: 0,
  });
}
