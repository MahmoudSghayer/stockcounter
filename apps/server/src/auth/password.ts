import bcrypt from 'bcrypt';
import { Errors } from '../errors.js';
import { QueueFullError, Semaphore } from '../util/semaphore.js';

/** Production cost per ARCHITECTURE.md. Tests lower it through `config.bcryptCost`. */
export const DEFAULT_BCRYPT_COST = 12;

/** Default cap on simultaneous bcrypt operations, and on how many may wait behind them. */
export const DEFAULT_BCRYPT_CONCURRENCY = 4;
const DEFAULT_MAX_QUEUE = 100;

/**
 * Every bcrypt call (login compares, password hashes, the timing-equalising dummy hash) goes through
 * this ONE gate. bcrypt runs on the libuv threadpool at ~0.5 s per cost-12 hash, so without a cap a
 * burst of login attempts (even from many IPs) would saturate the CPU and starve the whole API.
 */
const bcryptGate = new Semaphore(DEFAULT_BCRYPT_CONCURRENCY, DEFAULT_MAX_QUEUE);

export function configureBcrypt(options: { concurrency: number; maxQueue?: number }): void {
  bcryptGate.configure(options.concurrency, options.maxQueue ?? DEFAULT_MAX_QUEUE);
}

async function gated<T>(task: () => Promise<T>): Promise<T> {
  try {
    return await bcryptGate.run(task);
  } catch (error) {
    // Queue overflow: shed load with a 429 instead of piling up work.
    if (error instanceof QueueFullError) throw Errors.rateLimited(5);
    throw error;
  }
}

export function hashPassword(password: string, cost: number = DEFAULT_BCRYPT_COST): Promise<string> {
  return gated(() => bcrypt.hash(password, cost));
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return gated(() => bcrypt.compare(password, hash));
}

/**
 * A valid bcrypt hash of a random string, used to spend the same CPU time when the
 * username does not exist, so response timing does not reveal which usernames are real.
 */
let dummyHash: Promise<string> | undefined;
export function getDummyHash(cost: number = DEFAULT_BCRYPT_COST): Promise<string> {
  dummyHash ??= hashPassword(`dummy-${Math.random()}-${Date.now()}`, cost);
  return dummyHash;
}
