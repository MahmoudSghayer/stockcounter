import type { QueryClient } from '@tanstack/react-query';
import { io } from 'socket.io-client';
import type { ActivityEventDto, CountSessionDto, Page, ProductDto } from '@stockcounter/shared';
import { qk } from '../api/queryKeys';
import type { AppSocket, ConnectionState } from './types';

type ActivityListener = (event: ActivityEventDto) => void;

// Module-level on purpose: screens subscribe outside React, the client below fans every `activity:new` into them.
const activityListeners = new Set<ActivityListener>();
const reconnectListeners = new Set<() => void>();
const productListeners = new Set<(product: ProductDto) => void>();
const sessionListeners = new Set<() => void>();

/**
 * Subscribe (outside React) to product snapshots (`product:created` / `product:updated`) and to `session:status`: the offline
 * scanner keeps its local copy of the active session current with them. Returns the unsubscribe function.
 */
export function subscribeProductEvents(onProduct: (product: ProductDto) => void, onSessionStatus?: () => void): () => void {
  productListeners.add(onProduct);
  if (onSessionStatus) sessionListeners.add(onSessionStatus);
  return () => {
    productListeners.delete(onProduct);
    if (onSessionStatus) sessionListeners.delete(onSessionStatus);
  };
}

/**
 * Subscribe (outside React) to the sanitized payload of `activity:new` arriving on the app-wide socket, so a screen never
 * has to open a second connection. `onReconnect` fires after the socket came back from a drop (events may have been
 * missed: refetch). Returns the unsubscribe function. Nothing is delivered while the user is logged out.
 */
export function subscribeActivity(onEvent: ActivityListener, onReconnect?: () => void): () => void {
  activityListeners.add(onEvent);
  if (onReconnect) reconnectListeners.add(onReconnect);
  return () => {
    activityListeners.delete(onEvent);
    if (onReconnect) reconnectListeners.delete(onReconnect);
  };
}

/** Call every listener; one that throws must not stop the others (or the cache updates around the call). */
function notifyAll<T extends unknown[]>(listeners: ReadonlySet<(...args: T) => void>, ...args: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(...args);
    } catch (error) {
      console.error('realtime listener failed', error);
    }
  }
}

/** Replace a product in the cached detail and lists, but never with an OLDER version. */
export function patchProduct(queryClient: QueryClient, product: ProductDto): void {
  queryClient.setQueryData<{ product: ProductDto } | undefined>(qk.products.detail(product.id), (old) =>
    !old || product.version >= old.product.version ? { product } : old,
  );
  queryClient.setQueriesData<Page<ProductDto> | undefined>({ queryKey: ['products', 'list'] }, (old) => {
    if (!old?.items) return old;
    return {
      ...old,
      items: old.items.map((item) => (item.id === product.id && product.version >= item.version ? product : item)),
    };
  });
  // session totals (units / value) depend on product quantities
  void queryClient.invalidateQueries({ queryKey: qk.sessions.all });
}

/**
 * Socket.IO client wired to the TanStack Query cache. The server stays the source of truth:
 * events patch what is cached, and after a RECONNECT everything is refetched.
 * The cookie authenticates the handshake, so connect only when logged in.
 */
export function createRealtimeClient(queryClient: QueryClient, onState: (state: ConnectionState) => void) {
  const socket: AppSocket = io({
    path: '/socket.io',
    withCredentials: true,
    autoConnect: false,
    // The DEFAULT transports: connect with long-polling, then upgrade to a WebSocket. When the WebSocket cannot be used
    // (a flaky Wi-Fi, a proxy, an iPhone that distrusts the page's certificate) the connection simply stays on
    // polling and live updates keep working. The server accepts same-origin polling (see `isSameOriginPolling`).
  });
  let connectedBefore = false;

  socket.on('connect', () => {
    onState('connected');
    if (connectedBefore) {
      void queryClient.invalidateQueries(); // missed events: refetch it all
      notifyAll(reconnectListeners);
    }
    connectedBefore = true;
  });
  socket.on('disconnect', () => onState('disconnected'));
  socket.on('connect_error', () => onState('disconnected'));
  socket.io.on('reconnect_attempt', () => onState('connecting'));

  socket.on('product:created', ({ product }) => {
    queryClient.setQueryData<{ product: ProductDto }>(qk.products.detail(product.id), { product });
    void queryClient.invalidateQueries({ queryKey: ['products', 'list'] });
    void queryClient.invalidateQueries({ queryKey: qk.sessions.all });
    notifyAll(productListeners, product);
  });

  socket.on('product:updated', ({ product }) => {
    patchProduct(queryClient, product);
    notifyAll(productListeners, product);
  });

  socket.on('activity:new', ({ event }) => {
    void queryClient.invalidateQueries({ queryKey: qk.audit.all });
    notifyAll(activityListeners, event);
  });

  socket.on('session:status', ({ session }) => {
    // News about ANOTHER session (archived, deleted, restored) must not blank the active one while people count in it.
    queryClient.setQueryData<{ session: CountSessionDto | null }>(qk.sessions.active, (old) => {
      if (session.status === 'ACTIVE') return { session };
      return old?.session && old.session.id !== session.id ? old : { session: null };
    });
    void queryClient.invalidateQueries({ queryKey: qk.sessions.all });
    void queryClient.invalidateQueries({ queryKey: qk.products.all });
    notifyAll(sessionListeners);
  });

  return {
    socket,
    connect(): void {
      onState('connecting');
      socket.connect();
    },
    disconnect(): void {
      socket.disconnect();
      connectedBefore = false;
      onState('disconnected');
    },
  };
}
