import type { Server } from 'node:net';

/** Start `server` on one port. Rejects with the Node error (`EADDRINUSE`, `EACCES`, ...). */
export function listenOn(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

/**
 * Listen on the first of `ports` that can be bound: `[80, 8000]` gives the simple `http://<ip>` address when port 80 is
 * free (no administrator rights are needed for it on Windows) and `http://<ip>:8000` otherwise.
 * Resolves with the port that worked, or `null` when none could be bound (the caller decides if that matters).
 */
export async function listenOnFirstFree(
  server: Server,
  host: string,
  ports: readonly number[],
  onSkip?: (port: number, error: Error) => void,
): Promise<number | null> {
  for (const port of ports) {
    try {
      await listenOn(server, host, port);
      return port;
    } catch (error) {
      onSkip?.(port, error instanceof Error ? error : new Error(String(error)));
    }
  }
  return null;
}
