import type { ProductLookupResponse, ScanRequest, ScanResponse } from '@stockcounter/shared';
import { api } from '../../api/client';

/** Typed calls of the scanner page (`/api/scan`). */
export const scanApi = {
  /** 10 s at most: a Wi-Fi that dropped silently must turn into "offline" quickly, not into a spinner. */
  scan: (body: ScanRequest) => api.post<ScanResponse>('/scan', body, 10_000),
  /** Used when creating a product lost a race ("DUPLICATE_BARCODE"): open the product somebody else just added. */
  findByBarcode: (barcode: string) => api.get<ProductLookupResponse>(`/products/by-barcode/${encodeURIComponent(barcode)}`),
};
