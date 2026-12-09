import type {
  ActivityNewPayload,
  ProductCreatedPayload,
  ProductUpdatedPayload,
  SessionStatusPayload,
} from '@stockcounter/shared';

/**
 * Typed realtime emitters. Services call these ONLY AFTER the database
 * transaction has committed (use `AfterCommit.defer(...)`, see db/transaction.ts)
 * so a client can never see an event for data that was rolled back.
 */
export interface Realtime {
  emitProductCreated(payload: ProductCreatedPayload): void;
  emitProductUpdated(payload: ProductUpdatedPayload): void;
  emitActivityNew(payload: ActivityNewPayload): void;
  emitSessionStatus(payload: SessionStatusPayload): void;
  /** Disconnect every socket of a user (used when the user is deactivated). */
  disconnectUser(userId: string): void;
  /** Disconnect the sockets that belong to one login session (revoke / logout). */
  disconnectAuthSession(authSessionId: string): void;
}

/** Does nothing. Used by scripts and by tests that do not care about sockets. */
export function createNoopRealtime(): Realtime {
  return {
    emitProductCreated: () => undefined,
    emitProductUpdated: () => undefined,
    emitActivityNew: () => undefined,
    emitSessionStatus: () => undefined,
    disconnectUser: () => undefined,
    disconnectAuthSession: () => undefined,
  };
}

export type RecordedRealtimeEvent =
  | { type: 'product:created'; payload: ProductCreatedPayload }
  | { type: 'product:updated'; payload: ProductUpdatedPayload }
  | { type: 'activity:new'; payload: ActivityNewPayload }
  | { type: 'session:status'; payload: SessionStatusPayload }
  | { type: 'disconnect:user'; userId: string }
  | { type: 'disconnect:authSession'; authSessionId: string };

/** Test double that records every emission in order. */
export function createRecordingRealtime(): Realtime & { events: RecordedRealtimeEvent[]; clear(): void } {
  const events: RecordedRealtimeEvent[] = [];
  return {
    events,
    clear: () => {
      events.length = 0;
    },
    emitProductCreated: (payload) => void events.push({ type: 'product:created', payload }),
    emitProductUpdated: (payload) => void events.push({ type: 'product:updated', payload }),
    emitActivityNew: (payload) => void events.push({ type: 'activity:new', payload }),
    emitSessionStatus: (payload) => void events.push({ type: 'session:status', payload }),
    disconnectUser: (userId) => void events.push({ type: 'disconnect:user', userId }),
    disconnectAuthSession: (authSessionId) => void events.push({ type: 'disconnect:authSession', authSessionId }),
  };
}
