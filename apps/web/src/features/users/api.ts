import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AuthSessionListResponse,
  CreateUserInput,
  LoginHistoryResponse,
  ResetPasswordInput,
  UpdateUserInput,
  UserListResponse,
  UserResponse,
} from '@stockcounter/shared';
import { api } from '../../api/client';

/** Query keys of the user management screens. */
export const userKeys = {
  all: ['users'] as const,
  list: ['users', 'list'] as const,
  detail: (id: string) => ['users', 'detail', id] as const,
  history: (id: string) => ['users', 'history', id] as const,
  sessions: (id: string) => ['users', 'sessions', id] as const,
};

export function useUsers() {
  return useQuery({
    queryKey: userKeys.list,
    queryFn: ({ signal }) => api.get<UserListResponse>('/users', undefined, signal),
    select: (data) => data.users,
  });
}

export function useUser(id: string) {
  return useQuery({
    queryKey: userKeys.detail(id),
    queryFn: ({ signal }) => api.get<UserResponse>(`/users/${encodeURIComponent(id)}`, undefined, signal),
    select: (data) => data.user,
  });
}

export function useLoginHistory(id: string) {
  return useQuery({
    queryKey: userKeys.history(id),
    queryFn: ({ signal }) => api.get<LoginHistoryResponse>(`/users/${encodeURIComponent(id)}/login-history`, { limit: 100 }, signal),
    select: (data) => data.items,
  });
}

/** Login sessions that can still be used (not revoked, not expired, not idle too long). Refreshed while the page is open. */
export function useLoginSessions(id: string) {
  return useQuery({
    queryKey: userKeys.sessions(id),
    queryFn: ({ signal }) => api.get<AuthSessionListResponse>(`/users/${encodeURIComponent(id)}/sessions`, undefined, signal),
    select: (data) => data.sessions,
    refetchInterval: 30_000,
  });
}

/** A user change also changes the analytics drop-downs and tables, so they are refreshed too. */
function useRefreshUsers() {
  const queryClient = useQueryClient();
  return (id?: string) => {
    void queryClient.invalidateQueries({ queryKey: userKeys.list });
    void queryClient.invalidateQueries({ queryKey: ['analytics'] });
    if (id) {
      void queryClient.invalidateQueries({ queryKey: userKeys.detail(id) });
      void queryClient.invalidateQueries({ queryKey: userKeys.history(id) });
      void queryClient.invalidateQueries({ queryKey: userKeys.sessions(id) });
    }
  };
}

export function useCreateUser() {
  const refresh = useRefreshUsers();
  return useMutation({
    mutationFn: (input: CreateUserInput) => api.post<UserResponse>('/users', input),
    onSuccess: () => refresh(),
  });
}

export function useUpdateUser(id: string) {
  const refresh = useRefreshUsers();
  return useMutation({
    mutationFn: (input: UpdateUserInput) => api.patch<UserResponse>(`/users/${encodeURIComponent(id)}`, input),
    onSuccess: () => refresh(id),
  });
}

export function useResetPassword(id: string) {
  const refresh = useRefreshUsers();
  return useMutation({
    mutationFn: (input: ResetPasswordInput) =>
      api.post<{ ok: true; sessionsRevoked: number }>(`/users/${encodeURIComponent(id)}/reset-password`, input),
    onSuccess: () => refresh(id),
  });
}

/** Activate or deactivate. Deactivating signs the user out everywhere (the server revokes the login sessions). */
export function useSetActive(id: string) {
  const refresh = useRefreshUsers();
  return useMutation({
    mutationFn: (active: boolean) => api.post<UserResponse>(`/users/${encodeURIComponent(id)}/${active ? 'activate' : 'deactivate'}`),
    onSuccess: () => refresh(id),
  });
}

export function useRevokeSession(id: string) {
  const refresh = useRefreshUsers();
  return useMutation({
    mutationFn: (sessionId: string) =>
      api.post<{ ok: true }>(`/users/${encodeURIComponent(id)}/sessions/${encodeURIComponent(sessionId)}/revoke`),
    onSuccess: () => refresh(id),
  });
}
