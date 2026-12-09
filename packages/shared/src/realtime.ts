import type { ActivityEventDto } from './audit.js';
import type { CountSessionDto } from './count-sessions.js';
import type { ProductDto } from './products.js';

/** Socket.IO room for one CountSession. Product and activity events go here. */
export function countSessionRoom(countSessionId: string): string {
  return `session:${countSessionId}`;
}

/** Every authenticated socket joins this room (receives `session:status`). */
export const APP_ROOM = 'app';

export interface ProductCreatedPayload {
  countSessionId: string;
  product: ProductDto;
}

/** Full snapshot (including `version`): clients replace their cached copy if the version is newer. */
export interface ProductUpdatedPayload {
  countSessionId: string;
  product: ProductDto;
}

export interface ActivityNewPayload {
  countSessionId: string | null;
  /** Sanitized: no ip / deviceId / authSessionId / meta (see `ActivityEventDto`). */
  event: ActivityEventDto;
}

export interface SessionStatusPayload {
  session: CountSessionDto;
}

export interface JoinSessionAck {
  ok: boolean;
  error?: string;
}

export interface ServerToClientEvents {
  'product:created': (payload: ProductCreatedPayload) => void;
  'product:updated': (payload: ProductUpdatedPayload) => void;
  'activity:new': (payload: ActivityNewPayload) => void;
  'session:status': (payload: SessionStatusPayload) => void;
}

export interface ClientToServerEvents {
  /** Subscribe to a CountSession room (the ACTIVE one is joined automatically on connect). */
  'session:join': (payload: { countSessionId: string }, ack?: (res: JoinSessionAck) => void) => void;
  'session:leave': (payload: { countSessionId: string }) => void;
}

export const SOCKET_EVENTS = {
  productCreated: 'product:created',
  productUpdated: 'product:updated',
  activityNew: 'activity:new',
  sessionStatus: 'session:status',
  sessionJoin: 'session:join',
  sessionLeave: 'session:leave',
} as const;
