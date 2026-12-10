/**
 * TanStack Query keys. The socket client patches the cache by these keys (see realtime/socket.ts):
 * - `['products','list', params]`  → data is `Page<ProductDto>`
 * - `['products','detail', id]`    → data is `{ product: ProductDto }`
 * - `['count-sessions','active']`  → data is `{ session: CountSessionDto | null }`
 * Keep those shapes when you add hooks, so real-time updates keep working.
 */
export const qk = {
  products: {
    all: ['products'] as const,
    list: (params: object) => ['products', 'list', params] as const,
    detail: (id: string) => ['products', 'detail', id] as const,
  },
  sessions: {
    all: ['count-sessions'] as const,
    active: ['count-sessions', 'active'] as const,
    list: (params: object) => ['count-sessions', 'list', params] as const,
    detail: (id: string) => ['count-sessions', 'detail', id] as const,
    /** Starts with `count-sessions`: a session or product event refreshes it with the rest. */
    doubleCounts: (id: string) => ['count-sessions', 'double-counts', id] as const,
  },
  audit: {
    all: ['audit'] as const,
    list: (params: object) => ['audit', 'list', params] as const,
  },
};
