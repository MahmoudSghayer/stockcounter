import { lookup } from 'node:dns/promises';
import { getSetting } from '../../../db/app-settings.js';
import type { PrismaClient } from '../../../db/types.js';
import { ISRAEL_TZ, nextLocalTime } from '../net/israel-time.js';
import type { Clock } from '../net/limits.js';
import type { SyncManager } from './manager.js';
import type { SyncSlot } from './types.js';

/**
 * The scheduled job. Twice a day on the configured time zone (default Asia/Jerusalem) it checks that the machine is
 * online and queues the enabled sources of that slot whose last good sync is older than their interval: the large
 * dumps at 03:30, the price files at 08:30 (several portals only list the current day's files). Offline = it does
 * nothing, quietly (the lookups keep working from the local tables) and tries again the next day. The timer is
 * unref'd, so it never keeps the process alive.
 */

export const SYNC_TIMES: ReadonlyArray<{ slot: SyncSlot; hour: number; minute: number }> = [
  { slot: 'night', hour: 3, minute: 30 },
  { slot: 'morning', hour: 8, minute: 30 },
];

export type NightlyOutcome = 'offline' | 'started' | 'nothing-due';

/** Online = the sources' DNS names resolve. Cheap, sends nothing to any site. */
export async function dnsOnlineCheck(): Promise<boolean> {
  try {
    await lookup('static.openfoodfacts.org');
    return true;
  } catch {
    return false;
  }
}

/**
 * A PC that sleeps at night misses both daily slots, and a new version brings sources that never ran. So a few minutes
 * after the server starts, the job runs once for the small sources that are due (see `runOnce`'s `catchUp`).
 */
export const CATCH_UP_AFTER_MS = 3 * 60_000;
/** A server that starts at boot is often up before the Wi-Fi is: while offline the catch-up tries again at this interval... */
export const CATCH_UP_RETRY_MS = 5 * 60_000;
/** ...up to this many times (an hour), then leaves it to the next scheduled slot. */
const CATCH_UP_ATTEMPTS = 12;

export interface NightlyDeps {
  prisma: PrismaClient;
  manager: SyncManager;
  clock: Clock;
  isOnline?: () => Promise<boolean>;
  log?: (message: string) => void;
  /** Delay before the catch-up run after `start()` (default 3 minutes, long enough for the start-up work to settle); 0 = none. */
  catchUpAfterMs?: number;
  /** Wait between catch-up attempts while the PC is offline (default 5 minutes). */
  catchUpRetryMs?: number;
}

export interface NightlyScheduler {
  start(): void;
  stop(): void;
  /**
   * One tick of the job (what the timer runs): the due sources of `slot`, or every due source without one.
   * `catchUp: true` (the run after a start) leaves out the sources whose last run failed, so a download that keeps
   * failing is not repeated at every start, and the big `bulk` downloads, which keep to their own slot.
   * Exposed for tests and for a manual "run the job now".
   */
  runOnce(slot?: SyncSlot, catchUp?: boolean): Promise<NightlyOutcome>;
}

export function createNightlyScheduler(deps: NightlyDeps): NightlyScheduler {
  const isOnline = deps.isOnline ?? dnsOnlineCheck;
  const catchUpAfterMs = deps.catchUpAfterMs ?? CATCH_UP_AFTER_MS;
  const catchUpRetryMs = deps.catchUpRetryMs ?? CATCH_UP_RETRY_MS;
  let timer: NodeJS.Timeout | null = null;
  let catchUpTimer: NodeJS.Timeout | null = null;
  let stopped = true;

  async function zone(): Promise<string> {
    try {
      const tz = await getSetting(deps.prisma, 'app.timezone');
      new Intl.DateTimeFormat('en', { timeZone: tz });
      return tz;
    } catch {
      return ISRAEL_TZ;
    }
  }

  async function runOnce(slot?: SyncSlot, catchUp = false): Promise<NightlyOutcome> {
    if (!(await isOnline())) return 'offline'; // quiet: no log line, no error
    const started = await deps.manager.requestDue(slot, catchUp);
    if (started.length > 0) deps.log?.(`reference scheduled sync queued: ${started.join(', ')}`);
    return started.length > 0 ? 'started' : 'nothing-due';
  }

  /** One catch-up attempt after `delay`; offline (the Wi-Fi is not up yet, or dropped) = try again later, quietly. */
  function scheduleCatchUp(delay: number, attemptsLeft: number): void {
    catchUpTimer = setTimeout(() => {
      catchUpTimer = null;
      runOnce(undefined, true)
        .then((outcome) => {
          if (outcome === 'offline' && attemptsLeft > 1 && !stopped) scheduleCatchUp(catchUpRetryMs, attemptsLeft - 1);
        })
        .catch((error: unknown) => deps.log?.(`reference catch-up failed: ${error instanceof Error ? error.message : String(error)}`));
    }, delay);
    catchUpTimer.unref();
  }

  async function schedule(): Promise<void> {
    if (stopped) return;
    const tz = await zone();
    const from = new Date(deps.clock.now());
    const [next] = SYNC_TIMES.map(({ slot, hour, minute }) => ({ slot, at: nextLocalTime(from, hour, minute, tz).getTime() })).sort(
      (a, b) => a.at - b.at,
    );
    if (next === undefined || stopped) return;
    const delay = Math.max(1000, next.at - deps.clock.now());
    timer = setTimeout(() => {
      void (async () => {
        try {
          await runOnce(next.slot);
        } catch (error) {
          deps.log?.(`reference scheduled job failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        await schedule();
      })();
    }, Math.min(delay, 2 ** 31 - 1));
    timer.unref();
  }

  return {
    runOnce,
    start() {
      if (!stopped) return;
      stopped = false;
      void schedule();
      if (catchUpAfterMs > 0) scheduleCatchUp(catchUpAfterMs, CATCH_UP_ATTEMPTS);
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (catchUpTimer !== null) clearTimeout(catchUpTimer);
      catchUpTimer = null;
    },
  };
}
