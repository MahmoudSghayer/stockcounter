export class QueueFullError extends Error {
  constructor() {
    super('too many queued operations');
    this.name = 'QueueFullError';
  }
}

/**
 * Counting semaphore with a FIFO wait queue: at most `max` tasks run at once, the rest wait their
 * turn, and when more than `maxQueue` are already waiting `run` rejects with `QueueFullError`
 * instead of queueing without bound.
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    private max: number,
    private maxQueue: number = Number.POSITIVE_INFINITY,
  ) {}

  configure(max: number, maxQueue: number = Number.POSITIVE_INFINITY): void {
    this.max = max;
    this.maxQueue = maxQueue;
  }

  get running(): number {
    return this.active;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      if (this.waiters.length >= this.maxQueue) throw new QueueFullError();
      // The finishing task hands its slot to us, so `active` stays counted.
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}
