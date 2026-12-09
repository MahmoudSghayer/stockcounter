import type http from 'node:http';
import type https from 'node:https';

export interface GracefulShutdownDeps {
  /** The listening servers, read when the shutdown starts. */
  servers: () => Array<http.Server | https.Server>;
  stopReference: () => Promise<unknown>;
  closeRealtime: () => Promise<unknown>;
  disconnectDb: () => Promise<unknown>;
  exit: (code: number) => void;
  log?: (message: string) => void;
  /** How long requests that are still running may take before their connections are cut (default 8 s). */
  drainMs?: number;
  /** Last resort: `exit(1)` after this long, whatever is stuck (default 10 s). */
  forceExitMs?: number;
}

/**
 * The one way the server stops (SIGINT, SIGTERM and the Settings page's restart): stop accepting, stop the reference
 * module, close realtime, let the requests in flight finish, disconnect the database, exit 0. Calling it again while
 * it runs does nothing.
 */
export function createGracefulShutdown(deps: GracefulShutdownDeps): (reason: string) => void {
  const log = deps.log ?? ((message: string) => console.log(message));
  const drainMs = deps.drainMs ?? 8_000;
  const forceExitMs = deps.forceExitMs ?? 10_000;
  let shuttingDown = false;

  /** A step that fails is reported; the steps after it still run. */
  const step = async (name: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      log(`[server] shutdown: ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`[server] ${reason}, shutting down`);
    const forced = setTimeout(() => deps.exit(1), forceExitMs);
    forced.unref();
    void (async () => {
      const servers = deps.servers();
      // `close` stops accepting at once but waits for every open connection: keep dropping the keep-alive ones that
      // fall idle, or they would hold the shutdown until their timeout.
      const closed = Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
      const dropIdle = setInterval(() => servers.forEach((s) => s.closeIdleConnections()), 100);
      await step('reference module', deps.stopReference);
      // Closing realtime drops the sockets; the requests in flight get until `drainMs` to finish.
      let drainTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all([step('realtime', deps.closeRealtime), closed]),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, drainMs);
        }),
      ]);
      clearTimeout(drainTimer);
      clearInterval(dropIdle);
      servers.forEach((s) => s.closeAllConnections());
      await step('database', deps.disconnectDb);
      clearTimeout(forced);
      deps.exit(0);
    })();
  };
}
