import type { AppContext } from '../../context.js';
import { runLiveIntegrityCheck, runScheduledBackupIfDue, runtimeOf } from './service.js';

export interface SchedulerOptions {
  /** How often the scheduler looks at the clock (default 1 minute). */
  tickMs?: number;
  /** Interval of the periodic live integrity check (default 6 hours). */
  integrityEveryMs?: number;
  /** When the first live integrity check runs after start (default 2 minutes: not during start-up). */
  firstIntegrityDelayMs?: number;
}

export interface SchedulerHandle {
  stop(): void;
}

const started = new WeakMap<AppContext, SchedulerHandle>();

/**
 * Automatic backups (schedule and retention come from Settings) and the periodic integrity check of the live
 * database. One scheduler per AppContext; the timers are `unref`ed so they never keep the process alive.
 * `createBackupRouter` starts it (outside tests) because `server.ts` is not part of this module.
 */
export function startBackupScheduler(ctx: AppContext, options: SchedulerOptions = {}): SchedulerHandle {
  const existing = started.get(ctx);
  if (existing) return existing;

  const tickMs = options.tickMs ?? 60_000;
  const integrityEveryMs = options.integrityEveryMs ?? 6 * 3_600_000;
  const firstIntegrityDelayMs = options.firstIntegrityDelayMs ?? 120_000;
  const runtime = runtimeOf(ctx);
  runtime.integrity.nextCheckAt = new Date(ctx.now().getTime() + firstIntegrityDelayMs);

  let ticking = false;
  const tick = (): void => {
    if (ticking) return;
    ticking = true;
    runScheduledBackupIfDue(ctx)
      .catch((error: unknown) => {
        console.error('[backup] scheduled backup failed', error);
      })
      .finally(() => {
        ticking = false;
      });
  };
  const check = (): void => {
    try {
      if (!ctx.state.maintenance) runLiveIntegrityCheck(ctx, integrityEveryMs);
    } catch (error) {
      console.error('[integrity] check failed to run', error);
    }
  };

  const tickTimer = setInterval(tick, tickMs);
  const firstCheck = setTimeout(() => {
    check();
    integrityTimer = setInterval(check, integrityEveryMs);
    integrityTimer.unref();
  }, firstIntegrityDelayMs);
  let integrityTimer: NodeJS.Timeout | null = null;
  tickTimer.unref();
  firstCheck.unref();
  // The first backup is due ~30 s after a start without any backup.
  const firstTick = setTimeout(tick, 30_000);
  firstTick.unref();

  const handle: SchedulerHandle = {
    stop() {
      clearInterval(tickTimer);
      clearTimeout(firstCheck);
      clearTimeout(firstTick);
      if (integrityTimer) clearInterval(integrityTimer);
      started.delete(ctx);
    },
  };
  started.set(ctx, handle);
  return handle;
}
