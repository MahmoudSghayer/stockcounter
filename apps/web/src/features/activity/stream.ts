import { useEffect, useRef } from 'react';
import type { ActivityEventDto } from '@stockcounter/shared';
import { subscribeActivity } from '../../realtime/socket';

/**
 * A live feed of `activity:new` for the inventory screens.
 *
 * It listens on the app-wide socket (`realtime/socket.ts`, opened by `RealtimeProvider` while the user is logged in)
 * through `subscribeActivity`, so no screen opens a connection of its own. The server only ever sends the sanitized
 * `ActivityEventDto`.
 */

/** React hook: calls `onEvent` for every live activity event while mounted (the callback may change every render). */
export function useActivityStream(
  onEvent: (event: ActivityEventDto) => void,
  options: { onReconnect?: () => void; enabled?: boolean } = {},
): void {
  const eventRef = useRef(onEvent);
  const reconnectRef = useRef(options.onReconnect);
  useEffect(() => {
    eventRef.current = onEvent;
    reconnectRef.current = options.onReconnect;
  });
  const enabled = options.enabled ?? true;
  useEffect(() => {
    if (!enabled) return undefined;
    return subscribeActivity(
      (event) => eventRef.current(event),
      () => reconnectRef.current?.(),
    );
  }, [enabled]);
}
