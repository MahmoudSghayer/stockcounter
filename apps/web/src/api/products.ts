import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { z } from 'zod';
import type {
  ProductListResponse,
  ProductResponse,
  ProductSnapshotResponse,
  QuantityOperationResponse,
  createProductSchema,
  quantityOperationSchema,
  updateProductSchema,
} from '@stockcounter/shared';
import { api } from './client';
import { qk } from './queryKeys';

/** Request bodies as the client builds them (defaults like `method` are optional here). */
export type QuantityRequest = z.input<typeof quantityOperationSchema>;
export type CreateProductRequest = z.input<typeof createProductSchema>;
/** Name/price edit. `expectedVersion` is REQUIRED (the version you edited): a stale one is a 409. */
export type UpdateProductRequest = z.input<typeof updateProductSchema>;

export interface ProductSearchParams {
  q?: string;
  countSessionId?: string;
  sort?: 'name' | 'barcode' | 'quantity' | 'value' | 'price' | 'updatedAt';
  order?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

/** Thin typed wrappers over `/api/products`. Mutations need a `clientOpId` (see `newClientOpId()`). */
export const productsApi = {
  search: (params: ProductSearchParams, signal?: AbortSignal) =>
    api.get<ProductListResponse>('/products', params, signal),
  get: (id: string) => api.get<ProductResponse>(`/products/${id}`),
  create: (body: CreateProductRequest) => api.post<ProductResponse>('/products', body),
  update: (productId: string, body: UpdateProductRequest) => api.patch<ProductResponse>(`/products/${productId}`, body),
  applyQuantity: (productId: string, body: QuantityRequest, timeoutMs?: number) =>
    api.post<QuantityOperationResponse>(`/products/${productId}/quantity`, body, timeoutMs),
  /** Every product of the ACTIVE session: the phone's offline copy (see `src/offline`). */
  snapshot: (timeoutMs?: number) => api.get<ProductSnapshotResponse>('/products/snapshot', undefined, undefined, timeoutMs),
};

export function useProductSearch(params: ProductSearchParams, enabled = true) {
  return useQuery({
    queryKey: qk.products.list(params),
    queryFn: ({ signal }) => productsApi.search(params, signal),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useProduct(id: string | undefined) {
  return useQuery({
    queryKey: qk.products.detail(id ?? ''),
    queryFn: () => productsApi.get(id ?? ''),
    enabled: Boolean(id),
  });
}
