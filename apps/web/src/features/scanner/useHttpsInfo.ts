import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';

interface HealthResponse {
  status: string;
  /** Present only when the server has HTTPS configured: the port of the secure address. */
  https?: { port: number };
}

/** Is this page a secure context (https, localhost)? Only then may the browser open a live camera. */
export function isSecurePage(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext;
}

/** The HTTPS port the server offers (from the public `/api/health`), or null while unknown / when there is no HTTPS. */
export function useHttpsPort(enabled = true): number | null {
  const health = useQuery({
    queryKey: ['health', 'https'],
    queryFn: () => api.get<HealthResponse>('/health'),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
  return health.data?.https?.port ?? null;
}

/** `https://<this host>:<port><path>`: the same PC, the secure port. */
export function httpsUrl(port: number, path = '/scanner'): string {
  return `https://${window.location.hostname}:${port}${path}`;
}
