import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, onNetworkResult } from '../api/client';
import { productsApi } from '../api/products';
import { qk } from '../api/queryKeys';
import { useAuth } from '../features/auth/AuthContext';
import { scanApi } from '../features/scanner/api';
import { useConnectionState } from '../realtime/RealtimeProvider';
import { subscribeProductEvents } from '../realtime/socket';
import { OfflineEngine } from './engine';
import type { EngineApi, EngineState } from './engine';
import { openOfflineStore } from './store';
import type { OfflineStore } from './types';

/** Exported so tests can supply an engine built on an in-memory store; the app uses `OfflineProvider`. */
export const OfflineEngineContext = createContext<OfflineEngine | null>(null);

/** The real calls behind the engine. `/api/health` needs no login: it only proves the server answers. */
const engineApi: EngineApi = {
  snapshot: () => productsApi.snapshot(30_000),
  applyQuantity: (productId, body, timeoutMs) => productsApi.applyQuantity(productId, body, timeoutMs),
  scan: (body) => scanApi.scan(body),
  health: () => api.get('/health', undefined, undefined, 5_000),
};

/**
 * Starts the offline engine for the signed-in user: opens IndexedDB, loads the local copy and the queue, and wires the
 * triggers that make it send: the browser's `online` / `offline`, the page becoming visible again (a phone waking up), any
 * API answer or failure, the socket coming back, and product events (to keep the local copy current).
 * Logging out stops the engine but never clears the queue: counts that are still waiting are sent after the next sign-in.
 */
export function OfflineProvider({ children }: { children: ReactNode }) {
  const { status, user } = useAuth();
  const queryClient = useQueryClient();
  const connection = useConnectionState();
  const [engine, setEngine] = useState<OfflineEngine | null>(null);
  const userId = status === 'authenticated' ? user?.id : undefined;

  useEffect(() => {
    if (!userId) return undefined;
    let cancelled = false;
    let store: OfflineStore | null = null;
    let created: OfflineEngine | null = null;
    const cleanups: Array<() => void> = [];

    void (async () => {
      store = await openOfflineStore();
      if (cancelled) return store.close();
      const next = new OfflineEngine({
        store,
        api: engineApi,
        userId,
        onSynced: () => {
          void queryClient.invalidateQueries({ queryKey: qk.products.all });
          void queryClient.invalidateQueries({ queryKey: qk.sessions.all });
          void queryClient.invalidateQueries({ queryKey: qk.audit.all });
        },
      });
      await next.start();
      if (cancelled) {
        next.dispose();
        return store.close();
      }
      created = next;

      cleanups.push(onNetworkResult((reachable) => next.reportReachable(reachable)));
      const goOnline = (): void => next.setBrowserOnline(true);
      const goOffline = (): void => next.setBrowserOnline(false);
      const wake = (): void => {
        if (document.visibilityState === 'visible') void next.checkNow();
      };
      window.addEventListener('online', goOnline);
      window.addEventListener('offline', goOffline);
      document.addEventListener('visibilitychange', wake);
      cleanups.push(() => {
        window.removeEventListener('online', goOnline);
        window.removeEventListener('offline', goOffline);
        document.removeEventListener('visibilitychange', wake);
      });
      cleanups.push(subscribeProductEvents((product) => next.patchProduct(product), () => void next.refreshCache()));

      setEngine(next);
      void next.refreshCache(); // a fresh local copy on load
      void next.flush(); // and whatever an earlier visit left waiting
    })();

    return () => {
      cancelled = true;
      for (const cleanup of cleanups) cleanup();
      created?.dispose();
      store?.close();
      setEngine(null);
    };
  }, [userId, queryClient]);

  // The socket (re)connected: the server is there. Send what waits and take a fresh copy.
  useEffect(() => {
    if (connection === 'connected' && engine) void engine.checkNow();
  }, [connection, engine]);

  return <OfflineEngineContext.Provider value={engine}>{children}</OfflineEngineContext.Provider>;
}

/** The offline engine, or `null` outside the provider (tests, the login page): everything then works online-only, as before. */
export function useOfflineEngine(): OfflineEngine | null {
  return useContext(OfflineEngineContext);
}

const noopSubscribe = (): (() => void) => () => undefined;
const nullSnapshot = (): null => null;

/** Live engine state (connection, queue, counts), or `null` when there is no engine. */
export function useOfflineState(): EngineState | null {
  const engine = useOfflineEngine();
  return useSyncExternalStore<EngineState | null>(engine ? engine.subscribe : noopSubscribe, engine ? engine.getSnapshot : nullSnapshot);
}
