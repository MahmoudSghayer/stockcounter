import type { PrismaClient } from '../generated/prisma/client.js';
import type { Tx } from './types.js';

/**
 * Side effects that must only run AFTER the surrounding transaction commits
 * (realtime emits, disconnects). Queue them with `defer()`; `withTransaction`
 * runs them once the transaction has committed, and drops them if it rolled back.
 */
export class AfterCommit {
  private readonly callbacks: Array<() => void> = [];

  defer(callback: () => void): void {
    this.callbacks.push(callback);
  }

  /** Runs the queued callbacks. A failing callback never affects the others or the caller. */
  flush(): void {
    for (const callback of this.callbacks.splice(0)) {
      try {
        callback();
      } catch (error) {
        console.error('[after-commit callback failed]', error);
      }
    }
  }
}

export interface TransactionOptions {
  /** How long to wait for a connection/lock slot before failing (ms). */
  maxWait?: number;
  /** Max duration of the whole transaction (ms). */
  timeout?: number;
}

/**
 * Run `fn` in an interactive transaction. Anything queued on `after` runs only if
 * and after the transaction commits. Rolls back (and drops `after`) if `fn` throws.
 */
export async function withTransaction<T>(
  prisma: PrismaClient,
  fn: (tx: Tx, after: AfterCommit) => Promise<T>,
  options: TransactionOptions = {},
): Promise<T> {
  const after = new AfterCommit();
  const result = await prisma.$transaction((tx) => fn(tx, after), {
    maxWait: options.maxWait ?? 15_000,
    timeout: options.timeout ?? 30_000,
  });
  after.flush();
  return result;
}
