import { randomId } from '../api/deviceId';
import type { OfflineStore } from './types';

/** Holding it means "this tab is the one sending the queue". */
export interface Lease {
  release(): Promise<void>;
}

/** `acquire()` resolves with a lease, or `null` when another tab (or another run) already holds it: skip, do not wait. */
export interface QueueLock {
  acquire(): Promise<Lease | null>;
}

const LOCK_NAME = 'stockcounter-offline-queue';
export const LEASE_TTL_MS = 30_000;
const LEASE_RENEW_MS = 10_000;

/**
 * Serializes queue processing across tabs and across a phone that wakes from sleep with an old page still alive.
 * Web Locks where the browser has them (secure pages: the https address); otherwise an IndexedDB lease with an expiry, so a
 * tab that died holding it can never block the queue for longer than `LEASE_TTL_MS`. Even if two senders ever overlapped,
 * the server's `clientOpId` bookkeeping would still count each op once: the lock only avoids wasted work.
 */
export function createQueueLock(store: OfflineStore): QueueLock {
  const locks = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { locks?: LockManager }).locks;
  if (locks?.request) {
    return {
      acquire: () =>
        new Promise<Lease | null>((resolve, reject) => {
          locks
            .request(LOCK_NAME, { ifAvailable: true }, (lock) => {
              if (!lock) {
                resolve(null);
                return undefined;
              }
              // The lock is held for as long as this promise is pending.
              return new Promise<void>((held) => resolve({ release: () => Promise.resolve(held()) }));
            })
            .catch(reject);
        }),
    };
  }
  return createLeaseLock(store);
}

export function createLeaseLock(store: OfflineStore, now: () => number = Date.now): QueueLock {
  return {
    async acquire(): Promise<Lease | null> {
      const owner = randomId();
      if (!(await store.tryAcquireLease(owner, LEASE_TTL_MS, now()))) return null;
      const timer = setInterval(() => void store.tryAcquireLease(owner, LEASE_TTL_MS, now()), LEASE_RENEW_MS);
      return {
        release: async () => {
          clearInterval(timer);
          await store.releaseLease(owner);
        },
      };
    },
  };
}
