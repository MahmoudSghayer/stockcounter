import { useQueryClient } from '@tanstack/react-query';
import { DEVICE_ID_HEADER } from '@stockcounter/shared';
import type {
  CatalogCreateResponse,
  CatalogDuplicateDetails,
  CatalogImportCommitInput,
  CatalogImportPreview,
  CatalogImportResult,
  CatalogListResponse,
  CatalogLookupResponse,
  CatalogSummaryResponse,
  CatalogItemDto,
  NameSuggestResponse,
} from '@stockcounter/shared';
import { ApiError, api } from '../../api/client';
import { getDeviceId } from '../../api/deviceId';
import { qk } from '../../api/queryKeys';
import { downloadFile } from '../excel/api';

/** Query keys of the catalog (all under `['catalog']`, so one invalidation refreshes the page). */
export const catalogKeys = {
  all: ['catalog'] as const,
  summary: ['catalog', 'summary'] as const,
  list: (params: object) => ['catalog', 'list', params] as const,
};

export interface CatalogCreateBody {
  clientOpId: string;
  barcode?: string | undefined;
  name: string;
  unitLabel: string;
  priceAgorot: number;
  /** Also create the product in the ACTIVE count (the "+" button of the scanner and products pages). */
  addToCount?: boolean;
  source?: 'SCAN' | 'MANUAL';
  method?: 'CAMERA' | 'MANUAL';
}

/** Typed calls of the catalog (`/api/catalog`). */
export const catalogApi = {
  lookup: (barcode: string) => api.get<CatalogLookupResponse>('/catalog/lookup', { barcode }, undefined, 12_000),
  summary: () => api.get<CatalogSummaryResponse>('/catalog/summary'),
  suggest: (q: string) => api.get<NameSuggestResponse>('/catalog/suggest', { q, limit: 8 }, undefined, 8_000),
  list: (query: { q?: string | undefined; incomplete?: boolean | undefined; page?: number; pageSize?: number }) =>
    api.get<CatalogListResponse>('/catalog/items', query),
  create: (body: CatalogCreateBody) => api.post<CatalogCreateResponse>('/catalog/items', body),
  update: (id: string, body: { name?: string; unitLabel?: string; priceAgorot?: number }) =>
    api.patch<{ item: CatalogItemDto }>(`/catalog/items/${id}`, body),
  remove: (id: string) => api.delete<unknown>(`/catalog/items/${id}`),
  cancelImport: (id: string) => api.delete<unknown>(`/catalog/import/${id}`),
  commitImport: (id: string, body: CatalogImportCommitInput) => api.post<CatalogImportResult>(`/catalog/import/${id}/commit`, body),
  downloadTemplate: (lang: 'he' | 'en') => downloadFile('/catalog/import/template', { lang }, `stockcounter-catalog-template-${lang}.xlsx`),
  /** The supplier list as multipart form data (the JSON client cannot send a file). */
  async uploadList(file: File): Promise<CatalogImportPreview> {
    const form = new FormData();
    form.append('file', file, file.name);
    let response: Response;
    try {
      response = await fetch('/api/catalog/import/preview', {
        method: 'POST',
        body: form,
        credentials: 'same-origin',
        headers: { Accept: 'application/json', [DEVICE_ID_HEADER]: getDeviceId() },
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
    return (await response.json()) as CatalogImportPreview;
  },
};

/** The catalog changed (an item added, edited, deleted or imported): the page's numbers and list are refetched. */
export function useRefreshCatalog(): () => void {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
  };
}

/** A product was created in the active count through the catalog: the product lists and session totals change too. */
export function useRefreshInventoryAndCatalog(): () => void {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
    void queryClient.invalidateQueries({ queryKey: qk.products.all });
    void queryClient.invalidateQueries({ queryKey: qk.sessions.all });
  };
}

/** The "this barcode already exists" payload of a 409, or null. */
export function duplicateDetails(error: unknown): CatalogDuplicateDetails | null {
  if (!(error instanceof ApiError) || error.code !== 'DUPLICATE_BARCODE') return null;
  const details = error.details as Partial<CatalogDuplicateDetails> | undefined;
  if (!details || typeof details.barcode !== 'string') return null;
  return { barcode: details.barcode, existing: details.existing ?? null, product: details.product ?? null };
}
