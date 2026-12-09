import { withTransaction } from '../../../db/transaction.js';
import type { PrismaClient } from '../../../db/types.js';
import { ISRAEL_TZ, localDay } from '../net/israel-time.js';
import type { Clock } from '../net/limits.js';

/**
 * Calls made per Israel day to one limited live API, kept in memory and mirrored to one AppSetting row
 * (`{ day, count }`: a counter, never product data), so a restart does not forget what was already used.
 */
export class UsageCounter {
  private day = '';
  private count = 0;
  private loading: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly clock: Pick<Clock, 'now'>,
    /** The AppSetting row. Not part of the frozen settings list on purpose. */
    private readonly key: string,
  ) {}

  private today(): string {
    return localDay(new Date(this.clock.now()), ISRAEL_TZ);
  }

  ensureLoaded(): Promise<void> {
    this.loading ??= this.load();
    return this.loading;
  }

  private async load(): Promise<void> {
    try {
      const row = await this.prisma.appSetting.findUnique({ where: { key: this.key } });
      if (row) {
        const parsed = JSON.parse(row.value) as { day?: unknown; count?: unknown };
        if (typeof parsed.day === 'string' && typeof parsed.count === 'number' && Number.isInteger(parsed.count)) {
          this.day = parsed.day;
          this.count = Math.max(0, parsed.count);
        }
      }
    } catch {
      // an unreadable counter starts from zero; the budget is a courtesy limit, not a security boundary
    }
  }

  used(): number {
    return this.day === this.today() ? this.count : 0;
  }

  /** Count one call against today's budget. Synchronous, so concurrent lookups cannot overshoot it. */
  tryReserve(budget: number): boolean {
    const today = this.today();
    if (this.day !== today) {
      this.day = today;
      this.count = 0;
    }
    if (this.count >= budget) return false;
    this.count += 1;
    this.persist();
    return true;
  }

  private persist(): void {
    const value = JSON.stringify({ day: this.day, count: this.count });
    this.writing = this.writing
      .then(() =>
        withTransaction(this.prisma, async (tx) => {
          await tx.appSetting.upsert({
            where: { key: this.key },
            create: { key: this.key, value, updatedById: null },
            update: { value, updatedAt: new Date(), updatedById: null },
          });
        }),
      )
      .catch((error: unknown) => {
        console.warn(`[reference] could not persist the usage counter ${this.key}:`, error instanceof Error ? error.message : error);
      });
  }

  /** Wait for pending counter writes (tests, shutdown). */
  flush(): Promise<void> {
    return this.writing;
  }
}
