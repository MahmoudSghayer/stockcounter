import { useQueryClient } from '@tanstack/react-query';
import type { ProductDto, ProductResponse } from '@stockcounter/shared';
import { api } from '../../api/client';
import { qk } from '../../api/queryKeys';
import { patchProduct } from '../../realtime/socket';

/** Calls that `api/products.ts` (Wave 1) does not have yet. */
export const packLinksApi = {
  /** Remove a linked pack barcode (never the product's own). The body carries the idempotency key. */
  remove: (productId: string, barcodeId: string, clientOpId: string) =>
    api.delete<ProductResponse>(`/products/${productId}/barcodes/${barcodeId}`, { clientOpId }),
};

/**
 * Put a fresh product snapshot (the answer of a mutation, or the `current` of a 409) into the cache the same way the
 * socket does, so the screen is right even if the live connection is down. An older version never replaces a newer one.
 */
export function useApplyProduct(): (product: ProductDto) => void {
  const queryClient = useQueryClient();
  return (product) => patchProduct(queryClient, product);
}

/** A product was created or linked: lists and session totals change. */
export function useRefreshInventory(): () => void {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: qk.products.all });
    void queryClient.invalidateQueries({ queryKey: qk.sessions.all });
  };
}
