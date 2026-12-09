/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { io as connect } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { isAllowedSocketOrigin } from '../src/realtime/socket.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createUserAndLogin, opId, postQuantity, setupInventory } from './helpers/fixtures.js';

function cookieOf(agent: { jar?: unknown }, setCookie: string[] | undefined): string {
  void agent;
  const c = (setCookie ?? []).find((v) => v.startsWith('sc_session='));
  if (!c) throw new Error('no session cookie');
  return c.split(';')[0]!;
}

async function loginCookie(t: TestApp, username: string, password: string): Promise<string> {
  const res = await t.agent().post('/api/auth/login').send({ username, password });
  return cookieOf({}, res.headers['set-cookie'] as unknown as string[]);
}

function waitFor<T>(socket: Socket, event: string, timeoutMs = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for "${event}"`)), timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

/** `origin`: the Origin header to send. Browsers always send the page's own origin; `null` sends none. */
function connected(t: TestApp, cookie?: string, origin: string | null = t.baseUrl): Promise<Socket> {
  const extraHeaders: Record<string, string> = {};
  if (cookie) extraHeaders.cookie = cookie;
  if (origin !== null) extraHeaders.origin = origin;
  const socket = connect(t.baseUrl, {
    transports: ['websocket'],
    reconnection: false,
    extraHeaders,
  });
  return new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', (err) => {
      socket.close();
      reject(err);
    });
  });
}

describe('Socket.IO (cookie-authenticated, one room per CountSession)', () => {
  let t: TestApp;
  const open: Socket[] = [];

  beforeAll(async () => {
    t = await createTestApp({ socket: true });
  });
  afterEach(() => {
    for (const s of open.splice(0)) s.close();
  });
  afterAll(async () => {
    await t.close();
  });

  const track = async (cookie?: string, origin?: string | null) => {
    const s = await connected(t, cookie, origin);
    open.push(s);
    return s;
  };

  it('rejects a connection without a valid session cookie', async () => {
    await expect(track()).rejects.toThrow(/UNAUTHENTICATED/);
    await expect(track('sc_session=forged-token')).rejects.toThrow(/UNAUTHENTICATED/);
  });

  it('delivers product:updated (full snapshot) and activity:new to sockets of the ACTIVE session', async () => {
    const { user, password, agent, product } = await setupInventory(t, { quantity: 10 });
    const socket = await track(await loginCookie(t, user.username, password));
    // the server joins the ACTIVE session room right after connect
    await new Promise((r) => setTimeout(r, 100));

    const updated = waitFor<{ countSessionId: string; product: { id: string; quantity: number; version: number } }>(socket, 'product:updated');
    const activity = waitFor<{ event: { action: string; qtyAfter: number; username: string } }>(socket, 'activity:new');
    const res = await postQuantity(agent, product.id, { op: 'ADD', amount: 5 });
    expect(res.status).toBe(200);

    expect(await updated).toMatchObject({ countSessionId: product.countSessionId, product: { id: product.id, quantity: 15, version: 1 } });
    expect(await activity).toMatchObject({ event: { action: 'QTY_ADD', qtyAfter: 15, username: user.username } });
  });

  it('broadcasts a SANITIZED activity event: no ip, deviceId, authSessionId or meta (admins get them over HTTP)', async () => {
    const { user, password, agent, product } = await setupInventory(t, { quantity: 1 });
    const socket = await track(await loginCookie(t, user.username, password));
    await new Promise((r) => setTimeout(r, 100));

    const activity = waitFor<{ countSessionId: string; event: Record<string, unknown> }>(socket, 'activity:new');
    const res = await agent
      .post(`/api/products/${product.id}/quantity`)
      .set('X-Device-Id', 'handheld-secret-1')
      .send({ clientOpId: opId(), op: 'ADD', amount: 2, reason: 'delivery' });
    expect(res.status).toBe(200);
    const { event } = await activity;

    for (const field of ['ip', 'deviceId', 'authSessionId', 'meta']) {
      expect(event, `broadcast must not contain ${field}`).not.toHaveProperty(field);
    }
    expect(JSON.stringify(event)).not.toContain('handheld-secret-1');
    expect(event).toMatchObject({ action: 'QTY_ADD', qtyBefore: 1, qtyDelta: 2, qtyAfter: 3, reason: 'delivery', username: user.username });

    // The recorded emission (what services hand to the realtime layer) is sanitized too.
    const emitted = t.events.filter((e) => e.type === 'activity:new').at(-1);
    expect(emitted && 'payload' in emitted ? Object.keys(emitted.payload.event) : []).not.toEqual(expect.arrayContaining(['ip']));

    // ...while the full row stays available to admins over HTTP.
    const detail = await agent.get(`/api/audit/${String(event.id)}`);
    expect(detail.body.event).toMatchObject({ deviceId: 'handheld-secret-1' });
    expect(detail.body.event.ip).toBeTruthy();
  });

  it('requires an allowed Origin on the handshake (no Origin or a foreign Origin is refused)', async () => {
    const { user, password } = await setupInventory(t);
    const cookie = await loginCookie(t, user.username, password);
    await expect(track(cookie, null)).rejects.toThrow(/Origin not allowed|xhr poll error|websocket error/i);
    await expect(track(cookie, 'https://evil.example')).rejects.toThrow(/Origin not allowed|xhr poll error|websocket error/i);
    await expect(track(cookie, t.baseUrl.replace('127.0.0.1', 'localhost.evil.example'))).rejects.toBeTruthy();
    // the page's own origin and the configured dev origin (CORS_ORIGINS) are accepted
    expect((await track(cookie, t.baseUrl)).connected).toBe(true);
    expect((await track(cookie, 'http://localhost:5173')).connected).toBe(true);
  });

  it('delivers product:created and session:status', async () => {
    const { user, password, agent } = await setupInventory(t);
    const socket = await track(await loginCookie(t, user.username, password));
    await new Promise((r) => setTimeout(r, 100));

    const created = waitFor<{ product: { name: string } }>(socket, 'product:created');
    await agent.post('/api/products').send({ clientOpId: opId(), barcode: '7290550000011', name: 'Live product', unitPriceAgorot: 100 });
    expect((await created).product.name).toBe('Live product');

    const status = waitFor<{ session: { status: string; name: string } }>(socket, 'session:status');
    const active = await t.prisma.countSession.findFirstOrThrow({ where: { status: 'ACTIVE' } });
    await agent.post(`/api/count-sessions/${active.id}/complete`).send({ clientOpId: opId() });
    expect(await status).toMatchObject({ session: { status: 'COMPLETED' } });

    // a NEW session reaches already-connected sockets and they are put into its room
    const next = waitFor<{ session: { status: string; id: string } }>(socket, 'session:status');
    const created2 = await agent.post('/api/count-sessions').send({ clientOpId: opId(), name: 'Next round' });
    const payload = await next;
    expect(payload.session).toMatchObject({ status: 'ACTIVE', id: created2.body.session.id });
    const activityInNew = waitFor<{ event: { action: string } }>(socket, 'activity:new');
    await agent.post('/api/products').send({ clientOpId: opId(), barcode: '7290550000028', name: 'In new session', unitPriceAgorot: 100 });
    expect((await activityInNew).event.action).toBe('PRODUCT_CREATE');
  });

  it('does not deliver a session\'s events to a socket that left its room', async () => {
    const { user, password, agent, product } = await setupInventory(t, { quantity: 1 });
    const cookie = await loginCookie(t, user.username, password);
    const stays = await track(cookie);
    const leaves = await track(cookie);
    await new Promise((r) => setTimeout(r, 100));
    leaves.emit('session:leave', { countSessionId: product.countSessionId });
    await new Promise((r) => setTimeout(r, 100));

    let leaverGot = 0;
    leaves.on('product:updated', () => {
      leaverGot += 1;
    });
    const got = waitFor(stays, 'product:updated');
    await postQuantity(agent, product.id, { op: 'ADD', amount: 1 });
    await got;
    await new Promise((r) => setTimeout(r, 150));
    expect(leaverGot).toBe(0);

    // and it can come back with session:join (ack ok), but not to unknown sessions
    const ack = await new Promise<{ ok: boolean }>((resolve) => leaves.emit('session:join', { countSessionId: product.countSessionId }, resolve));
    expect(ack.ok).toBe(true);
    const bad = await new Promise<{ ok: boolean; error?: string }>((resolve) => leaves.emit('session:join', { countSessionId: 'nope' }, resolve));
    expect(bad).toMatchObject({ ok: false, error: 'NOT_FOUND' });
  });

  it('disconnects sockets when the user is deactivated, a session is revoked, or the user logs out', async () => {
    const admin = await createUserAndLogin(t);
    const victim = await createUserAndLogin(t);
    const victimCookie = await loginCookie(t, victim.user.username, victim.password);
    const socket = await track(victimCookie);
    const closed = new Promise<string>((resolve) => socket.once('disconnect', resolve));
    const res = await admin.agent.post(`/api/users/${victim.user.id}/deactivate`);
    expect(res.status).toBe(200);
    expect(await closed).toBe('io server disconnect');

    const other = await createUserAndLogin(t);
    const cookie = await loginCookie(t, other.user.username, other.password);
    const second = await track(cookie);
    const secondClosed = new Promise<string>((resolve) => second.once('disconnect', resolve));
    await t.agent().post('/api/auth/logout').set('Cookie', cookie);
    expect(await secondClosed).toBe('io server disconnect');
  });
});

describe('Socket.IO session revalidation (timer and session:join)', () => {
  const HOUR = 3_600_000;
  const open: Socket[] = [];
  afterEach(() => {
    for (const s of open.splice(0)) s.close();
  });

  async function connectedUser(t: TestApp) {
    const inv = await setupInventory(t);
    const cookie = await loginCookie(t, inv.user.username, inv.password);
    const socket = await connected(t, cookie);
    open.push(socket);
    const closed = new Promise<string>((resolve) => socket.once('disconnect', resolve));
    return { ...inv, cookie, socket, closed };
  }

  it('disconnects a socket whose login session was revoked behind the app\'s back (within a tick)', async () => {
    const t = await createTestApp({ socket: true, config: { socketRevalidateMs: 100 } });
    try {
      const { user, closed, socket } = await connectedUser(t);
      expect(socket.connected).toBe(true);
      await t.prisma.authSession.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } });
      expect(await closed).toBe('io server disconnect');
    } finally {
      await t.close();
    }
  });

  it('disconnects a socket whose session idled out (12h by default), without any HTTP call', async () => {
    const t = await createTestApp({ socket: true, config: { socketRevalidateMs: 100 } });
    try {
      const { closed, socket } = await connectedUser(t);
      await new Promise((r) => setTimeout(r, 350)); // several healthy ticks first: it must stay connected
      expect(socket.connected).toBe(true);
      t.clock.advance(12 * HOUR + 60_000);
      expect(await closed).toBe('io server disconnect');
    } finally {
      await t.close();
    }
  });

  it('disconnects a socket whose user was deactivated directly in the database', async () => {
    const t = await createTestApp({ socket: true, config: { socketRevalidateMs: 100 } });
    try {
      const { user, closed } = await connectedUser(t);
      await t.prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
      expect(await closed).toBe('io server disconnect');
    } finally {
      await t.close();
    }
  });

  it('keeps valid sockets connected across ticks and never slides the idle window', async () => {
    const t = await createTestApp({ socket: true, config: { socketRevalidateMs: 100 } });
    try {
      const { user, socket } = await connectedUser(t);
      const before = (await t.prisma.authSession.findFirstOrThrow({ where: { userId: user.id } })).lastSeenAt.getTime();
      t.clock.advance(30 * 60_000); // 30 minutes of idleness: still valid, and the ticks must not refresh lastSeenAt
      await new Promise((r) => setTimeout(r, 450));
      expect(socket.connected).toBe(true);
      const after = (await t.prisma.authSession.findFirstOrThrow({ where: { userId: user.id } })).lastSeenAt.getTime();
      expect(after).toBe(before);
    } finally {
      await t.close();
    }
  });

  it('re-validates on session:join: a revoked session gets UNAUTHENTICATED and is disconnected', async () => {
    const t = await createTestApp({ socket: true, config: { socketRevalidateMs: 3_600_000 } });
    try {
      const { user, session, closed, socket } = await connectedUser(t);
      const okAck = await new Promise<{ ok: boolean }>((resolve) => socket.emit('session:join', { countSessionId: session.id }, resolve));
      expect(okAck.ok).toBe(true);

      await t.prisma.authSession.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } });
      const ack = await new Promise<{ ok: boolean; error?: string }>((resolve) => socket.emit('session:join', { countSessionId: session.id }, resolve));
      expect(ack).toMatchObject({ ok: false, error: 'UNAUTHENTICATED' });
      expect(await closed).toBe('io server disconnect');
    } finally {
      await t.close();
    }
  });
});

describe('isAllowedSocketOrigin', () => {
  const dev = ['http://localhost:5173'];

  it('accepts only the page\'s own origin or a configured dev origin, and requires an Origin', () => {
    expect(isAllowedSocketOrigin('https://stock.lan:8443', 'stock.lan:8443', dev)).toBe(true);
    expect(isAllowedSocketOrigin('http://localhost:5173', 'localhost:3030', dev)).toBe(true); // Vite dev proxy rewrites Host
    expect(isAllowedSocketOrigin('https://STOCK.lan:8443', 'stock.lan:8443', dev)).toBe(true);
    expect(isAllowedSocketOrigin(undefined, 'stock.lan:8443', dev)).toBe(false);
    expect(isAllowedSocketOrigin('', 'stock.lan:8443', dev)).toBe(false);
    expect(isAllowedSocketOrigin('https://evil.example', 'stock.lan:8443', dev)).toBe(false);
    expect(isAllowedSocketOrigin('https://stock.lan:9999', 'stock.lan:8443', dev)).toBe(false);
    expect(isAllowedSocketOrigin('https://stock.lan:8443.evil.example', 'stock.lan:8443', dev)).toBe(false);
    expect(isAllowedSocketOrigin('null', 'stock.lan:8443', dev)).toBe(false);
    expect(isAllowedSocketOrigin('http://localhost:5173', undefined, [])).toBe(false);
  });
});
