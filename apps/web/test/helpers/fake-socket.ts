import { vi } from 'vitest';

type Handler = (payload: unknown) => void;

/** A stand-in for the Socket.IO client socket: tests push server events with `trigger`. */
export class FakeSocket {
  private handlers = new Map<string, Set<Handler>>();
  readonly disconnect = vi.fn();
  readonly connect = vi.fn();
  readonly io = { on: vi.fn() };

  on(event: string, handler: Handler): this {
    const set = this.handlers.get(event) ?? new Set<Handler>();
    set.add(handler);
    this.handlers.set(event, set);
    return this;
  }

  off(event: string, handler: Handler): this {
    this.handlers.get(event)?.delete(handler);
    return this;
  }

  emit(): this {
    return this;
  }

  /** Deliver a server event to the app. */
  trigger(event: string, payload?: unknown): void {
    for (const handler of [...(this.handlers.get(event) ?? [])]) handler(payload);
  }
}

export const sockets: FakeSocket[] = [];

/** What `vi.mock('socket.io-client')` returns for `io(...)`: records every socket the app opens. */
export function fakeIo(): FakeSocket {
  const socket = new FakeSocket();
  sockets.push(socket);
  return socket;
}

export function resetSockets(): void {
  sockets.length = 0;
}

/** The socket the screen under test opened (the inventory screens share one). */
export function currentSocket(): FakeSocket {
  const socket = sockets.at(-1);
  if (!socket) throw new Error('the screen has not opened a socket');
  return socket;
}
