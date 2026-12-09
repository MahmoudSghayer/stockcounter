import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { DEVICE_ID_HEADER, XLSX_MIME } from '@stockcounter/shared';
import type {
  AnalyticsChartsResponse,
  AnalyticsKpisResponse,
  AnalyticsReport,
  CountSessionListResponse,
  Locale,
  TimelineResponse,
  UserComparisonResponse,
  UserDetailResponse,
  UserListResponse,
} from '@stockcounter/shared';
import { ApiError, api } from '../../api/client';
import { getDeviceId } from '../../api/deviceId';

/** Everything the analytics screens read. All of it follows the same filter query (see `filter.ts`). */
export type FilterQuery = Record<string, string>;

const STALE = 30_000;

export const analyticsKeys = {
  all: ['analytics'] as const,
  kpis: (query: FilterQuery) => ['analytics', 'kpis', query] as const,
  charts: (query: FilterQuery) => ['analytics', 'charts', query] as const,
  users: (query: FilterQuery) => ['analytics', 'users', query] as const,
  userDetail: (userId: string, query: FilterQuery) => ['analytics', 'user', userId, query] as const,
  timeline: (userId: string, query: FilterQuery) => ['analytics', 'timeline', userId, query] as const,
};

export function useKpis(query: FilterQuery) {
  return useQuery({
    queryKey: analyticsKeys.kpis(query),
    queryFn: ({ signal }) => api.get<AnalyticsKpisResponse>('/analytics/kpis', query, signal),
    placeholderData: keepPreviousData,
    staleTime: STALE,
  });
}

export function useCharts(query: FilterQuery) {
  return useQuery({
    queryKey: analyticsKeys.charts(query),
    queryFn: ({ signal }) => api.get<AnalyticsChartsResponse>('/analytics/charts', query, signal),
    placeholderData: keepPreviousData,
    staleTime: STALE,
  });
}

export function useUserComparison(query: FilterQuery) {
  return useQuery({
    queryKey: analyticsKeys.users(query),
    queryFn: ({ signal }) => api.get<UserComparisonResponse>('/analytics/users', query, signal),
    placeholderData: keepPreviousData,
    staleTime: STALE,
  });
}

export function useUserDetail(userId: string, query: FilterQuery) {
  return useQuery({
    queryKey: analyticsKeys.userDetail(userId, query),
    queryFn: ({ signal }) => api.get<UserDetailResponse>(`/analytics/users/${encodeURIComponent(userId)}`, query, signal),
    placeholderData: keepPreviousData,
    staleTime: STALE,
  });
}

export interface TimelineParams {
  order: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

export function useTimeline(userId: string, query: FilterQuery, params: TimelineParams) {
  const full = { ...query, order: params.order, page: String(params.page), pageSize: String(params.pageSize) };
  return useQuery({
    queryKey: analyticsKeys.timeline(userId, full),
    queryFn: ({ signal }) => api.get<TimelineResponse>(`/analytics/users/${encodeURIComponent(userId)}/timeline`, full, signal),
    placeholderData: keepPreviousData,
    staleTime: STALE,
  });
}

/** Users and inventory sessions for the filter drop-downs. */
export function useFilterOptions() {
  const users = useQuery({
    queryKey: ['analytics', 'options', 'users'],
    queryFn: ({ signal }) => api.get<UserListResponse>('/users', undefined, signal),
    staleTime: 60_000,
  });
  const sessions = useQuery({
    queryKey: ['analytics', 'options', 'sessions'],
    queryFn: ({ signal }) => api.get<CountSessionListResponse>('/count-sessions', { pageSize: 200 }, signal),
    staleTime: 60_000,
  });
  return { users: users.data?.users ?? [], sessions: sessions.data?.items ?? [] };
}

function filenameFrom(header: string | null, fallback: string): string {
  const match = header ? /filename="?([^";]+)"?/i.exec(header) : null;
  return match?.[1] ?? fallback;
}

/**
 * Download one Excel report for the current filter (the server writes a REPORT_EXPORT audit event and answers with
 * the .xlsx). Throws `ApiError` (a JSON error body is translated by the caller with `useErrorMessage`).
 */
export async function downloadReport(options: {
  report: AnalyticsReport;
  query: FilterQuery;
  lang: Locale;
  userId?: string;
}): Promise<string> {
  const params = new URLSearchParams({ ...options.query, lang: options.lang });
  if (options.userId) params.set('userId', options.userId);
  let response: Response;
  try {
    response = await fetch(`/api/analytics/exports/${options.report}?${params.toString()}`, {
      credentials: 'same-origin',
      headers: { Accept: XLSX_MIME, [DEVICE_ID_HEADER]: getDeviceId() },
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Network error');
  }
  if (!response.ok) {
    let body: { error?: { code?: string; message?: string; details?: unknown } } | undefined;
    try {
      body = (await response.json()) as typeof body;
    } catch {
      body = undefined;
    }
    throw new ApiError(
      response.status,
      (body?.error?.code as ApiError['code'] | undefined) ?? 'UNKNOWN',
      body?.error?.message ?? `HTTP ${response.status}`,
      body?.error?.details,
    );
  }
  const blob = await response.blob();
  const filename = filenameFrom(response.headers.get('content-disposition'), `stockcounter-${options.report}.xlsx`);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return filename;
}
