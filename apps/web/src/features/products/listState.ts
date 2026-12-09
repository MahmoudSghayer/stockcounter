import { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PRODUCT_KINDS } from '@stockcounter/shared';
import type { ProductKind } from '@stockcounter/shared';
import type { ProductSearchParams } from '../../api/products';

export const PRODUCT_SORTS = ['name', 'barcode', 'quantity', 'value', 'price', 'updatedAt'] as const;
export type ProductSort = (typeof PRODUCT_SORTS)[number];
export const PRODUCT_PAGE_SIZE = 30;

/** What the user chose in the product list: search text, kind filter, sort and page. */
export interface ListState {
  q: string;
  kind: ProductKind | '';
  sort: ProductSort;
  order: 'asc' | 'desc';
  page: number;
}

export const DEFAULT_LIST_STATE: ListState = { q: '', kind: '', sort: 'name', order: 'asc', page: 1 };
export type ListChange = (patch: Partial<ListState>) => void;

/** Any change except a page change goes back to page 1. */
function merge(state: ListState, patch: Partial<ListState>): ListState {
  return { ...state, ...patch, page: patch.page ?? 1 };
}

/** The list state kept in the address bar (`/products?q=milk&kind=PACK`), so Back from a product restores the search. */
export function useUrlListState(): [ListState, ListChange] {
  const [params, setParams] = useSearchParams();
  const state = useMemo<ListState>(() => {
    const kind = params.get('kind');
    const sort = params.get('sort');
    const page = Number(params.get('page'));
    return {
      q: params.get('q') ?? '',
      kind: PRODUCT_KINDS.find((k) => k === kind) ?? '',
      sort: PRODUCT_SORTS.find((s) => s === sort) ?? DEFAULT_LIST_STATE.sort,
      order: params.get('order') === 'desc' ? 'desc' : 'asc',
      page: Number.isInteger(page) && page >= 1 ? page : 1,
    };
  }, [params]);
  const change = useCallback<ListChange>(
    (patch) => {
      const next = merge(state, patch);
      setParams(
        (previous) => {
          const out = new URLSearchParams(previous);
          const set = (key: string, value: string, fallback: string) => (value === fallback ? out.delete(key) : out.set(key, value));
          set('q', next.q, '');
          set('kind', next.kind, '');
          set('sort', next.sort, DEFAULT_LIST_STATE.sort);
          set('order', next.order, DEFAULT_LIST_STATE.order);
          set('page', String(next.page), '1');
          return out;
        },
        { replace: true },
      );
    },
    [state, setParams],
  );
  return [state, change];
}

/** The same state kept in memory, for a list embedded in another page (a past session's products). */
export function useLocalListState(): [ListState, ListChange] {
  const [state, setState] = useState<ListState>(DEFAULT_LIST_STATE);
  const change = useCallback<ListChange>((patch) => setState((previous) => merge(previous, patch)), []);
  return [state, change];
}

/** `GET /api/products` query for a list state. */
export function toSearchParams(state: ListState, countSessionId?: string): ProductSearchParams {
  return {
    ...(state.q ? { q: state.q } : {}),
    ...(state.kind ? { kind: state.kind } : {}),
    ...(countSessionId ? { countSessionId } : {}),
    sort: state.sort,
    order: state.order,
    page: state.page,
    pageSize: PRODUCT_PAGE_SIZE,
  };
}
