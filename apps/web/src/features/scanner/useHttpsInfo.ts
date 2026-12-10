import { useQuery } from '@tanstack/react-query';
import type { HealthNetworkInfo } from '@stockcounter/shared';
import { api } from '../../api/client';

interface HealthResponse {
  status: string;
  /** Present only when the server has HTTPS configured: the port of the secure address. */
  https?: { port: number };
  /** The fixed phone name and the IP fallback (only where the server runs the name service). */
  network?: HealthNetworkInfo;
}

/** Is this page a secure context (https, localhost)? Only then may the browser open a live camera. */
export function isSecurePage(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext;
}

function useHealth(enabled: boolean) {
  return useQuery({
    queryKey: ['health', 'https'],
    queryFn: () => api.get<HealthResponse>('/health'),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

/** The HTTPS port the server offers (from the public `/api/health`), or null while unknown / when there is no HTTPS. */
export function useHttpsPort(enabled = true): number | null {
  return useHealth(enabled).data?.https?.port ?? null;
}

/** What phones open: the fixed name (`extramarket.local`, null when it is not answered) and the PC's IP addresses. Null while unknown. */
export function useNetworkInfo(): HealthNetworkInfo | null {
  return useHealth(true).data?.network ?? null;
}

/** `http://<host>[:<port>]` for a phone address (port 80 needs no suffix). */
export function phoneAddress(host: string, httpPort: number | null): string {
  return `http://${host}${httpPort === null || httpPort === 80 ? '' : `:${httpPort}`}`;
}

/** `https://<this host>:<port><path>`: the same PC, the secure port. */
export function httpsUrl(port: number, path = '/scanner'): string {
  return `https://${window.location.hostname}:${port}${path}`;
}
