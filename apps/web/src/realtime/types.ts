import type { Socket } from 'socket.io-client';
import type { ClientToServerEvents, ServerToClientEvents } from '@stockcounter/shared';

/** The typed Socket.IO client socket (event names and payloads come from `@stockcounter/shared`). */
export type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';
