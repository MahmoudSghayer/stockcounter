/**
 * Rate limiting and caching primitives for the live sources. Every one takes an injectable clock so
 * the tests can move time (1 req/s spacing, a 60 s window, a 24 h cache) without waiting.
 */

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** At most one call per `minIntervalMs`, in order. A caller that would wait too long is refused instead of queued. */
export class SpacedLimiter {
  private nextFree = 0;

  constructor(
    private readonly minIntervalMs: number,
    private readonly clock: Clock,
  ) {}

  /** Wait for a slot. Resolves false (without taking a slot) when the wait would exceed `maxWaitMs`. */
  async acquire(maxWaitMs: number): Promise<boolean> {
    const now = this.clock.now();
    const slot = Math.max(now, this.nextFree);
    const wait = slot - now;
    if (wait > maxWaitMs) return false;
    this.nextFree = slot + this.minIntervalMs; // reserve before sleeping so concurrent callers queue behind us
    if (wait > 0) await this.clock.sleep(wait);
    return true;
  }
}

/** At most `maxCalls` calls in any rolling `windowMs`. Never waits: a refused call is simply skipped. */
export class WindowLimiter {
  private readonly stamps: number[] = [];

  constructor(
    private readonly maxCalls: number,
    private readonly windowMs: number,
    private readonly clock: Pick<Clock, 'now'>,
  ) {}

  tryAcquire(): boolean {
    const now = this.clock.now();
    while (this.stamps.length > 0 && (this.stamps[0] ?? 0) <= now - this.windowMs) this.stamps.shift();
    if (this.stamps.length >= this.maxCalls) return false;
    this.stamps.push(now);
    return true;
  }
}

/**
 * "This source is not reachable right now": after a network failure or a 5xx the live source is skipped
 * for `coolDownMs`, so a scanner on a flaky Wi-Fi does not wait for a timeout on every barcode.
 */
export class Breaker {
  private openUntil = 0;
  private reason: string | null = null;

  constructor(
    private readonly coolDownMs: number,
    private readonly clock: Pick<Clock, 'now'>,
  ) {}

  trip(reason: string, coolDownMs: number = this.coolDownMs): void {
    this.openUntil = Math.max(this.openUntil, this.clock.now() + coolDownMs);
    this.reason = reason;
  }

  isOpen(): boolean {
    return this.clock.now() < this.openUntil;
  }

  get lastReason(): string | null {
    return this.reason;
  }

  reset(): void {
    this.openUntil = 0;
  }
}

/** A bounded in-memory cache with per-entry expiry. Nothing here is ever written to disk. */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly clock: Pick<Clock, 'now'>,
  ) {}

  /** `undefined` = not cached (or expired); a cached "miss" is whatever value the caller stored, e.g. `null`. */
  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.clock.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V, expiresAtMs: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: expiresAtMs });
    if (this.entries.size > this.maxEntries) {
      const now = this.clock.now();
      for (const [k, e] of this.entries) {
        if (e.expiresAt <= now) this.entries.delete(k);
      }
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.keys().next();
        if (oldest.done) break;
        this.entries.delete(oldest.value);
      }
    }
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
