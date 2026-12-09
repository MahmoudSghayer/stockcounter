import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRealtimeClient, subscribeActivity } from '../src/realtime/socket';
import { makeEvent, makeSession, toActivity } from './helpers/factories';
import { currentSocket, resetSockets, sockets } from './helpers/fake-socket';

vi.mock('socket.io-client', async () => {
  const fake = await import('./helpers/fake-socket');
  return { io: fake.fakeIo };
});

beforeEach(() => {
  resetSockets();
});

function payload(id: string) {
  return { countSessionId: 's1', event: toActivity(makeEvent({ id })) };
}

function start() {
  const queryClient = new QueryClient();
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  const client = createRealtimeClient(queryClient, () => undefined);
  client.connect();
  return { client, invalidate };
}

describe('subscribeActivity (the app-wide socket feeds the screens)', () => {
  it('opens exactly one socket, and subscribing opens none of its own', () => {
    const { client } = start();
    const stop = subscribeActivity(() => undefined);
    expect(sockets).toHaveLength(1);
    stop();
    client.disconnect();
  });

  it('delivers the payload of activity:new to every subscriber and still invalidates the audit queries', () => {
    const { client, invalidate } = start();
    const a = vi.fn();
    const b = vi.fn();
    const stopA = subscribeActivity(a);
    const stopB = subscribeActivity(b);
    currentSocket().trigger('activity:new', payload('e1'));
    expect(a).toHaveBeenCalledTimes(1);
    expect(a.mock.calls[0]?.[0]).toMatchObject({ id: 'e1' });
    expect(b).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['audit'] });
    stopA();
    stopB();
    client.disconnect();
  });

  it('stops delivering after unsubscribe', () => {
    const { client } = start();
    const listener = vi.fn();
    const stop = subscribeActivity(listener);
    stop();
    currentSocket().trigger('activity:new', payload('e2'));
    expect(listener).not.toHaveBeenCalled();
    client.disconnect();
  });

  it('a throwing subscriber does not stop the others or the cache invalidation', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { client, invalidate } = start();
    const broken = vi.fn(() => {
      throw new Error('boom');
    });
    const healthy = vi.fn();
    const stopBroken = subscribeActivity(broken);
    const stopHealthy = subscribeActivity(healthy);
    currentSocket().trigger('activity:new', payload('e3'));
    expect(broken).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['audit'] });
    expect(errors).toHaveBeenCalled();
    stopBroken();
    stopHealthy();
    client.disconnect();
    errors.mockRestore();
  });

  it('tells subscribers to refetch after a RECONNECT, not on the first connect', () => {
    const { client } = start();
    const onReconnect = vi.fn();
    const stop = subscribeActivity(() => undefined, onReconnect);
    const socket = currentSocket();
    socket.trigger('connect');
    expect(onReconnect).not.toHaveBeenCalled();
    socket.trigger('connect'); // the connection dropped and came back
    expect(onReconnect).toHaveBeenCalledTimes(1);
    stop();
    socket.trigger('connect');
    expect(onReconnect).toHaveBeenCalledTimes(1); // unsubscribed
    client.disconnect();
  });
});

describe('session:status', () => {
  it('keeps the active session when the news is about another one (a delete or restore of an old session)', () => {
    const queryClient = new QueryClient();
    const client = createRealtimeClient(queryClient, () => undefined);
    client.connect();
    const active = () => queryClient.getQueryData(['count-sessions', 'active']);
    const current = makeSession();

    currentSocket().trigger('session:status', { session: current });
    currentSocket().trigger('session:status', { session: makeSession({ id: 's2', status: 'COMPLETED', deletedAt: '2026-12-08T10:00:00.000Z' }) });
    expect(active()).toEqual({ session: current });

    currentSocket().trigger('session:status', { session: { ...current, status: 'COMPLETED' } });
    expect(active()).toEqual({ session: null });
    client.disconnect();
  });
});
