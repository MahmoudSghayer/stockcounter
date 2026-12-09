import type { ProductLookupResponse, ScanRequest, ScanResponse } from '@stockcounter/shared';
import { api } from '../../api/client';

/** Typed calls of the scanner page (`/api/scan`). */
export const scanApi = {
  scan: (body: ScanRequest) => api.post<ScanResponse>('/scan', body),
  /** Used when creating a product lost a race ("DUPLICATE_BARCODE"): open the product somebody else just added. */
  findByBarcode: (barcode: string) => api.get<ProductLookupResponse>(`/products/by-barcode/${encodeURIComponent(barcode)}`),
};
