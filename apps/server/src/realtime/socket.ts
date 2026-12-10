import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Server as HttpsServer } from 'node:https';
import { Server } from 'socket.io';
import { APP_ROOM, countSessionRoom, idSchema } from '@stockcounter/shared';
import type {
  ActivityNewPayload,
  ClientToServerEvents,
  ProductCreatedPayload,
  ProductUpdatedPayload,
  ServerToClientEvents,
  SessionStatusPayload,
} from '@stockcounter/shared';
import { readSessionToken } from '../auth/cookies.js';
import { resolveAuthSession, sessionProblem } from '../auth/session-service.js';
import type { AppContext } from '../context.js';
import type { Realtime } from './realtime.js';

export interface SocketData {
  userId: string;
  authSessionId: string;
}

export type CountSocketServer = Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>;

export interface SocketRealtime extends Realtime {
  /** Attach Socket.IO to an HTTP(S) server. Call once, after `createApp`. */
  attach(httpServer: HttpServer | HttpsServer): CountSocketServer;
  close(): Promise<void>;
}

/**
 * Handshake origin policy (blocks cross-site WebSocket hijacking): the request MUST carry an `Origin`
 * and it must be the page's own origin (same host as the request) or one of the configured dev
 * origins (`CORS_ORIGINS`, e.g. the Vite server, which proxies with a rewritten Host header), or one of the origins of the
 * fixed phone name (`https://extramarket.local:8443`, `http://extramarket.local`: `ctx.network.origins()`).
 * A request without an Origin is refused: every browser sends one on a WebSocket handshake.
 */
export function isAllowedSocketOrigin(
  origin: string | undefined,
  host: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  if (!origin) return false;
  if (allowedOrigins.includes(origin)) return true;
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * A same-origin long-polling request: browsers send NO `Origin` on a same-origin GET, so the origin rule above would
 * refuse the polling fallback (used when a WebSocket cannot connect). It is safe to accept because the cookie is
 * SameSite=Strict (a cross-site page cannot make the browser send it) and a cross-site request would carry an Origin or
 * `Sec-Fetch-Site: cross-site`. WebSocket handshakes are NOT covered: they always need an allowed Origin.
 */
export function isSameOriginPolling(req: Pick<IncomingMessage, 'url' | 'headers'>): boolean {
  if (req.headers.origin) return false;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  try {
    return new URL(req.url ?? '', 'http://localhost').searchParams.get('transport') === 'polling';
  } catch {
    return false;
  }
}

/**
 * Socket.IO with the same cookie auth as HTTP. Rooms: every socket joins `APP_ROOM` (gets
 * `session:status`) and the room of the ACTIVE CountSession (gets product and activity events).
 * Emit helpers are called by services only AFTER a transaction commits.
 *
 * Hardening: the handshake needs an allowed Origin, and every open socket's login session is
 * re-validated every `config.socketRevalidateMs` (and on `session:join`): a session that was revoked,
 * expired, idled out or whose user was deactivated gets its sockets disconnected, without waiting
 * for the client to make an HTTP call. Re-validation never slides the idle window.
 */
export function createSocketRealtime(ctx: Pick<AppContext, 'config' | 'prisma' | 'now'> & { extraOrigins?: () => readonly string[] }): SocketRealtime {
  let io: CountSocketServer | null = null;
  let timer: NodeJS.Timeout | null = null;

  function forEachSocket(fn: (socket: ReturnType<CountSocketServer['sockets']['sockets']['values']> extends IterableIterator<infer S> ? S : never) => void): void {
    if (!io) return;
    for (const socket of io.sockets.sockets.values()) fn(socket);
  }

  /** Disconnect the sockets of every login session that is no longer valid. */
  async function revalidateOpenSockets(): Promise<void> {
    if (!io) return;
    const ids = new Set<string>();
    forEachSocket((socket) => ids.add(socket.data.authSessionId));
    if (ids.size === 0) return;
    const rows = await ctx.prisma.authSession.findMany({
      where: { id: { in: [...ids] } },
      include: { user: true },
    });
    const valid = new Set<string>();
    for (const { user, ...session } of rows) {
      if (sessionProblem(ctx, session, user) === null) valid.add(session.id);
    }
    forEachSocket((socket) => {
      if (!valid.has(socket.data.authSessionId)) socket.disconnect(true);
    });
  }

  /** Is this socket's login session still valid right now? (read-only: does not slide the idle window) */
  async function isSessionStillValid(authSessionId: string): Promise<boolean> {
    const row = await ctx.prisma.authSession.findUnique({ where: { id: authSessionId }, include: { user: true } });
    if (!row) return false;
    const { user, ...session } = row;
    return sessionProblem(ctx, session, user) === null;
  }

  return {
    attach(httpServer) {
      // A second listener (the plain-HTTP phone port next to HTTPS / the dev port): same Socket.IO server, same rules.
      if (io) {
        io.attach(httpServer);
        return io;
      }
      io = new Server<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>(httpServer, {
        cors: { origin: ctx.config.corsOrigins, credentials: true },
        serveClient: false,
        allowRequest: (req: IncomingMessage, callback) => {
          const ok =
            isAllowedSocketOrigin(req.headers.origin, req.headers.host, [...ctx.config.corsOrigins, ...(ctx.extraOrigins?.() ?? [])]) ||
            isSameOriginPolling(req);
          callback(ok ? null : 'Origin not allowed', ok);
        },
      });
      const server = io;

      server.use((socket, next) => {
        void (async () => {
          const token = readSessionToken(socket.handshake.headers.cookie);
          const resolved = await resolveAuthSession(ctx, ctx.prisma, token);
          if (!resolved) {
            next(new Error('UNAUTHENTICATED'));
            return;
          }
          socket.data.userId = resolved.user.id;
          socket.data.authSessionId = resolved.session.id;
          next();
        })().catch((error: unknown) => next(error instanceof Error ? error : new Error('AUTH_ERROR')));
      });

      server.on('connection', (socket) => {
        void socket.join(APP_ROOM);
        void ctx.prisma.countSession
          .findFirst({ where: { status: 'ACTIVE', deletedAt: null }, select: { id: true } })
          .then((active) => {
            if (active) void socket.join(countSessionRoom(active.id));
          })
          .catch((error: unknown) => console.error('[socket] failed to join the ACTIVE session room', error));

        socket.on('session:join', (payload, ack) => {
          const parsed = idSchema.safeParse(payload?.countSessionId);
          if (!parsed.success) {
            ack?.({ ok: false, error: 'INVALID_ID' });
            return;
          }
          void (async () => {
            // Re-check the login session on every join: a revoked/expired one must not subscribe to anything.
            if (!(await isSessionStillValid(socket.data.authSessionId))) {
              ack?.({ ok: false, error: 'UNAUTHENTICATED' });
              socket.disconnect(true);
              return;
            }
            const found = await ctx.prisma.countSession.findFirst({ where: { id: parsed.data, deletedAt: null }, select: { id: true } });
            if (!found) {
              ack?.({ ok: false, error: 'NOT_FOUND' });
              return;
            }
            void socket.join(countSessionRoom(found.id));
            ack?.({ ok: true });
          })().catch(() => ack?.({ ok: false, error: 'INTERNAL' }));
        });

        socket.on('session:leave', (payload) => {
          const parsed = idSchema.safeParse(payload?.countSessionId);
          if (parsed.success) void socket.leave(countSessionRoom(parsed.data));
        });
      });

      timer = setInterval(() => {
        revalidateOpenSockets().catch((error: unknown) => console.error('[socket] session revalidation failed', error));
      }, ctx.config.socketRevalidateMs);
      timer.unref();

      return server;
    },

    async close() {
      if (timer) clearInterval(timer);
      timer = null;
      if (!io) return;
      const server = io;
      io = null;
      await server.close();
    },

    emitProductCreated(payload: ProductCreatedPayload) {
      io?.to(countSessionRoom(payload.countSessionId)).emit('product:created', payload);
    },

    emitProductUpdated(payload: ProductUpdatedPayload) {
      io?.to(countSessionRoom(payload.countSessionId)).emit('product:updated', payload);
    },

    emitActivityNew(payload: ActivityNewPayload) {
      if (!payload.countSessionId) return;
      io?.to(countSessionRoom(payload.countSessionId)).emit('activity:new', payload);
    },

    emitSessionStatus(payload: SessionStatusPayload) {
      if (!io) return;
      // A session that just became ACTIVE: put every connected socket into its room.
      if (payload.session.status === 'ACTIVE') {
        io.in(APP_ROOM).socketsJoin(countSessionRoom(payload.session.id));
      }
      io.to(APP_ROOM).emit('session:status', payload);
    },

    disconnectUser(userId: string) {
      forEachSocket((socket) => {
        if (socket.data.userId === userId) socket.disconnect(true);
      });
    },

    disconnectAuthSession(authSessionId: string) {
      forEachSocket((socket) => {
        if (socket.data.authSessionId === authSessionId) socket.disconnect(true);
      });
    },
  };
}
