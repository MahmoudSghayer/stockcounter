import { useQuery } from '@tanstack/react-query';
import type { CountSessionDto } from '@stockcounter/shared';
import { api } from './client';
import { qk } from './queryKeys';

/** The ACTIVE inventory session (or `null`). Kept fresh by the `session:status` socket event. */
export function useActiveSession(enabled = true) {
  return useQuery({
    queryKey: qk.sessions.active,
    queryFn: () => api.get<{ session: CountSessionDto | null }>('/count-sessions/active'),
    enabled,
    select: (data) => data.session,
  });
}
