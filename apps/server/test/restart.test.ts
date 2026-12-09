/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Response } from 'express';
import { Server as SocketServer } from 'socket.io';
import { io as connectSocket } from 'socket.io-client';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { createGracefulShutdown } from '../src/http/shutdown.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createUser, createUserAndLogin } from './helpers/fixtures.js';

it('counts as supervised only when the launcher says so (STOCKCOUNTER_SUPERVISED=1)', () => {
  expect(loadConfig({}).supervised).toBe(false);
  expect(loadConfig({ STOCKCOUNTER_SUPERVISED: '0' }).supervised).toBe(false);
  expect(loadConfig({ STOCKCOUNTER_SUPERVISED: '1' }).supervised).toBe(true);
});

describe('POST /api/settings/restart', () => {
  let t: TestApp;
  afterEach(async () => {
    await t.close();
  });

  const restartEvents = () => t.prisma.auditEvent.findMany({ where: { action: 'SERVER_RESTART' } });

  it('is refused (409) when nothing would start the server again: no shutdown, no audit event', async () => {
    t = await createTestApp();
    const restart = vi.fn();
    t.ctx.requestRestart = restart;
    const { agent } = await createUserAndLogin(t);

    expect((await agent.get('/api/settings/restart')).body).toEqual({ available: false });
    const res = await agent.post('/api/settings/restart').send({ confirm: true });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/not supervised/);
    expect(res.body.error.details).toEqual({ reason: 'NOT_SUPERVISED' });
    expect(restart).not.toHaveBeenCalled();
    expect(await restartEvents()).toHaveLength(0);
  });

  it('supervised: audits SERVER_RESTART, answers 202 and calls the hook once, after the response', async () => {
    t = await createTestApp({ config: { supervised: true } });
    let response: Response | undefined;
    let flushedWhenCalled: boolean | undefined;
    const restart = vi.fn(() => {
      flushedWhenCalled = response?.writableFinished;
    });
    t.ctx.requestRestart = restart;
    // The app behind one middleware that keeps the response object, to see its state when the hook runs.
    const outer = express();
    outer.use((_req, res, next) => {
      response = res;
      next();
    });
    outer.use(t.app);
    const { user, password } = await createUser(t);
    const agent = request.agent(outer);
    await agent.post('/api/auth/login').send({ username: user.username, password });

    expect((await agent.get('/api/settings/restart')).body).toEqual({ available: true });
    expect((await agent.post('/api/settings/restart').send({})).status).toBe(400); // confirm is required
    expect(restart).not.toHaveBeenCalled();

    const res = await agent.post('/api/settings/restart').send({ confirm: true });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ restarting: true });
    await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
    expect(flushedWhenCalled).toBe(true);

    const events = await restartEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ userId: user.id, countSessionId: null });

    // A second press while it is shutting down changes nothing.
    const again = await agent.post('/api/settings/restart').send({ confirm: true });
    expect(again.status).toBe(409);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(await restartEvents()).toHaveLength(1);
  });

  it('is for administrators only', async () => {
    t = await createTestApp({ config: { supervised: true } });
    const restart = vi.fn();
    t.ctx.requestRestart = restart;
    const { agent } = await createUserAndLogin(t, { role: 'COUNTER' });

    expect((await agent.get('/api/settings/restart')).status).toBe(403);
    expect((await agent.post('/api/settings/restart').send({ confirm: true })).status).toBe(403);
    expect((await t.agent().post('/api/settings/restart').send({ confirm: true })).status).toBe(401);
    expect(restart).not.toHaveBeenCalled();
    expect(await restartEvents()).toHaveLength(0);
  });
});

describe('graceful shutdown', () => {
  it('finishes the request in flight without waiting on idle keep-alive or open sockets, then exits 0', async () => {
    const order: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === '/slow') {
        setTimeout(() => {
          order.push('slow request served');
          res.end('slow done');
        }, 400);
      } else res.end('ok');
    });
    server.keepAliveTimeout = 60_000; // an idle connection would otherwise hold the shutdown this long
    const sockets = new SocketServer(server, { serveClient: false });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const client = connectSocket(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false });
    await new Promise<void>((resolve) => client.on('connect', () => resolve()));

    const agent = new http.Agent({ keepAlive: true });
    const get = (path: string) =>
      new Promise<string>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path, agent }, (res) => {
            let body = '';
            res.on('data', (chunk: Buffer) => (body += chunk.toString()));
            res.on('end', () => resolve(body));
          })
          .on('error', reject);
      });
    await get('/fast'); // leaves an idle keep-alive connection behind
    const slow = get('/slow');
    await new Promise((resolve) => setTimeout(resolve, 100));

    const exit = vi.fn((code: number) => order.push(`exit ${code}`));
    const shutdown = createGracefulShutdown({
      servers: () => [server],
      stopReference: () => Promise.resolve(order.push('reference stopped')),
      closeRealtime: async () => {
        order.push('realtime closing');
        await sockets.close();
      },
      disconnectDb: () => Promise.resolve(order.push('database disconnected')),
      exit,
      log: () => undefined,
      drainMs: 6000,
      forceExitMs: 8000,
    });
    shutdown('test');
    shutdown('test again'); // ignored

    await expect(slow).resolves.toBe('slow done');
    await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 4000 });
    expect(order).toEqual(['reference stopped', 'realtime closing', 'slow request served', 'database disconnected', 'exit 0']);
    expect(server.listening).toBe(false);
    client.close();
    agent.destroy();
  });
});
