import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ANALYTICS_PRESETS, AUDIT_ACTIONS, DEFAULT_TIMEZONE, localDateSchema } from '@stockcounter/shared';
import type { AnalyticsFilterState, AnalyticsPreset, AuditAction } from '@stockcounter/shared';

/**
 * The shared analytics filter, kept in the URL (`/analytics?preset=last7&userId=...`) so a reload, a shared link and
 * the trip dashboard → user page → back all keep it. Every query on the page is built from this one object.
 */

export const DEFAULT_PRESET: AnalyticsPreset = 'last7';

/** What the date part of the filter is: a preset, a custom range, or no date limit. */
export type DateMode = AnalyticsPreset | 'custom' | 'all';

export interface ParsedFilter {
  filter: AnalyticsFilterState;
  mode: DateMode;
}

const isPreset = (value: string | null): value is AnalyticsPreset =>
  value !== null && (ANALYTICS_PRESETS as readonly string[]).includes(value);

const validDay = (value: string | null): string | undefined =>
  value && localDateSchema.safeParse(value).success ? value : undefined;

/** URL → filter. No date in the URL means the default preset; `preset=all` means no date limit. */
export function parseFilter(params: URLSearchParams): ParsedFilter {
  const from = validDay(params.get('from'));
  const to = validDay(params.get('to'));
  const presetParam = params.get('preset');
  let mode: DateMode;
  let preset: AnalyticsPreset | undefined;
  if (from || to) {
    mode = 'custom';
  } else if (presetParam === 'all') {
    mode = 'all';
  } else if (isPreset(presetParam)) {
    mode = presetParam;
    preset = presetParam;
  } else {
    mode = DEFAULT_PRESET;
    preset = DEFAULT_PRESET;
  }
  const actions = (params.get('action') ?? '')
    .split(',')
    .filter((a): a is AuditAction => (AUDIT_ACTIONS as readonly string[]).includes(a));
  return {
    mode,
    filter: {
      preset,
      from,
      to,
      userId: params.get('userId') || undefined,
      countSessionId: params.get('countSessionId') || undefined,
      action: actions.length > 0 ? actions : undefined,
      barcode: params.get('barcode')?.trim() || undefined,
    },
  };
}

/** Filter → URL params (the inverse of `parseFilter`). */
export function toParams(parsed: ParsedFilter): URLSearchParams {
  const { filter, mode } = parsed;
  const params = new URLSearchParams();
  if (mode === 'all') params.set('preset', 'all');
  else if (mode === 'custom') {
    if (filter.from) params.set('from', filter.from);
    if (filter.to) params.set('to', filter.to);
  } else params.set('preset', mode);
  if (filter.userId) params.set('userId', filter.userId);
  if (filter.countSessionId) params.set('countSessionId', filter.countSessionId);
  if (filter.action && filter.action.length > 0) params.set('action', filter.action.join(','));
  if (filter.barcode) params.set('barcode', filter.barcode);
  return params;
}

/** The query string object every analytics endpoint takes (only the parts that are set). */
export function filterToQuery(filter: AnalyticsFilterState): Record<string, string> {
  const query: Record<string, string> = {};
  if (filter.preset) query.preset = filter.preset;
  if (filter.from) query.from = filter.from;
  if (filter.to) query.to = filter.to;
  if (filter.userId) query.userId = filter.userId;
  if (filter.countSessionId) query.countSessionId = filter.countSessionId;
  if (filter.action && filter.action.length > 0) query.action = filter.action.join(',');
  if (filter.barcode) query.barcode = filter.barcode;
  return query;
}

/** `YYYY-MM-DD` of the current day in the business timezone. */
export function todayKey(now: Date = new Date(), timeZone: string = DEFAULT_TIMEZONE): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export function shiftDay(day: string, days: number): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export interface UseAnalyticsFilter {
  filter: AnalyticsFilterState;
  mode: DateMode;
  /** Stable query object for API calls. */
  query: Record<string, string>;
  /** The URL query string for links that must keep the filter (without `userId` unless asked). */
  search: (options?: { keepUser?: boolean }) => string;
  update: (patch: Partial<AnalyticsFilterState> & { mode?: DateMode }) => void;
  reset: () => void;
}

/**
 * The filter, backed by the URL. `update` merges a patch. Choosing a date mode clears the other date fields
 * (a custom range starts as the last 7 days); editing `from` / `to` switches to the custom mode.
 */
export function useAnalyticsFilter(): UseAnalyticsFilter {
  const [params, setParams] = useSearchParams();
  const parsed = useMemo(() => parseFilter(params), [params]);
  const query = useMemo(() => filterToQuery(parsed.filter), [parsed.filter]);

  const update = useCallback<UseAnalyticsFilter['update']>(
    (patch) => {
      setParams(
        (previous) => {
          const current = parseFilter(previous);
          const { mode, ...rest } = patch;
          let next: ParsedFilter = { mode: mode ?? current.mode, filter: { ...current.filter, ...rest } };
          if (mode === 'custom') {
            const today = todayKey();
            next = {
              mode,
              filter: { ...next.filter, preset: undefined, from: rest.from ?? shiftDay(today, -6), to: rest.to ?? today },
            };
          } else if (mode) {
            next = { mode, filter: { ...next.filter, preset: mode === 'all' ? undefined : mode, from: undefined, to: undefined } };
          } else if (rest.from !== undefined || rest.to !== undefined) {
            next = { mode: 'custom', filter: { ...next.filter, preset: undefined } };
          }
          return toParams(next);
        },
        { replace: true },
      );
    },
    [setParams],
  );

  const reset = useCallback(() => setParams(new URLSearchParams(), { replace: true }), [setParams]);

  const search = useCallback(
    (options: { keepUser?: boolean } = {}) => {
      const next = toParams(parsed);
      if (!options.keepUser) next.delete('userId');
      const text = next.toString();
      return text ? `?${text}` : '';
    },
    [parsed],
  );

  return { filter: parsed.filter, mode: parsed.mode, query, search, update, reset };
}
