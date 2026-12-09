import { useAuth } from '../../auth/AuthContext';

/**
 * Administrators (`ADMIN`) can do everything; workers (`COUNTER`) can scan, count, create products and edit names and
 * prices, but cannot start, complete, reopen or archive sessions and cannot read the full activity log. The server
 * enforces this too (403); the screens only hide what would be refused.
 */
export function useIsAdmin(): boolean {
  return useAuth().user?.role === 'ADMIN';
}
