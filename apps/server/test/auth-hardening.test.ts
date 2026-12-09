/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BCRYPT_CONCURRENCY, configureBcrypt, hashPassword } from '../src/auth/password.js';
import { AppError } from '../src/errors.js';
import { QueueFullError, Semaphore } from '../src/util/semaphore.js';
import { createTestApp } from './helpers/create-test-app.js';
import { createUser } from './helpers/fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
  configureBcrypt({ concurrency: DEFAULT_BCRYPT_CONCURRENCY });
});

describe('per-IP failed-login limiter (password spraying)', () => {
  it('blocks an IP after N failures across DIFFERENT usernames, even with the right password', async () => {
    const t = await createTestApp({ config: { loginMaxFailures: 100, loginMaxFailuresPerIp: 4 } });
    try {
      const real = await createUser(t);
      for (let i = 0; i < 4; i += 1) {
        // one wrong password against four different accounts: each (username + IP) pair stays under its own limit
        const res = await t.agent().post('/api/auth/login').send({ username: i === 0 ? real.user.username : `victim${i}`, password: 'guess-guess-1' });
        expect(res.status).toBe(401);
      }
      const blocked = await t.agent().post('/api/auth/login').send({ username: real.user.username, password: real.password });
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
      expect(blocked.headers['retry-after']).toBeDefined();
    } finally {
      await t.close();
    }
  });

  it('does not count successful logins against the IP', async () => {
    const t = await createTestApp({ config: { loginMaxFailures: 100, loginMaxFailuresPerIp: 2 } });
    try {
      const { user, password } = await createUser(t);
      for (let i = 0; i < 6; i += 1) {
        expect((await t.agent().post('/api/auth/login').send({ username: user.username, password })).status).toBe(200);
      }
    } finally {
      await t.close();
    }
  });

  it('keeps the per-username limit independent of the IP limit', async () => {
    const t = await createTestApp({ config: { loginMaxFailures: 2, loginMaxFailuresPerIp: 100 } });
    try {
      const { user, password } = await createUser(t);
      const other = await createUser(t);
      for (let i = 0; i < 2; i += 1) {
        expect((await t.agent().post('/api/auth/login').send({ username: user.username, password: 'wrong-wrong-1' })).status).toBe(401);
      }
      expect((await t.agent().post('/api/auth/login').send({ username: user.username, password })).status).toBe(429);
      expect((await t.agent().post('/api/auth/login').send({ username: other.user.username, password: other.password })).status).toBe(200);
    } finally {
      await t.close();
    }
  });

  it('defaults to 30 failures per IP', async () => {
    const t = await createTestApp();
    try {
      expect(t.ctx.config.loginMaxFailuresPerIp).toBe(30);
      expect(t.ctx.config.bcryptConcurrency).toBe(4);
    } finally {
      await t.close();
    }
  });
});

describe('unknown usernames are logged to the server log', () => {
  it('writes one JSON warn line (no password) for an unknown username, and none for a wrong password', async () => {
    const t = await createTestApp();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { user } = await createUser(t);
      const unknown = await t.agent().post('/api/auth/login').set('X-Device-Id', 'device-unknown-1').send({ username: 'ghost\nINJECTED', password: 'Secret-Passw0rd!' });
      expect(unknown.status).toBe(401);
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines).toHaveLength(1);
      const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(entry).toMatchObject({ level: 'warn', event: 'login_failed_unknown_user', deviceId: 'device-unknown-1' });
      expect(entry.ip).toBeTruthy();
      expect(String(entry.username)).not.toContain('\n'); // log injection is neutralised
      expect(lines[0]).not.toContain('Secret-Passw0rd!');

      warn.mockClear();
      await t.agent().post('/api/auth/login').send({ username: user.username, password: 'wrong-wrong-1' });
      expect(warn).not.toHaveBeenCalled(); // existing users are audited in the database instead
    } finally {
      await t.close();
    }
  });
});

describe('Semaphore', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('never runs more than `max` tasks at once and keeps FIFO order', async () => {
    const gate = new Semaphore(2);
    let running = 0;
    let peak = 0;
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        gate.run(async () => {
          running += 1;
          peak = Math.max(peak, running);
          order.push(i);
          await sleep(10);
          running -= 1;
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(gate.running).toBe(0);
    expect(gate.waiting).toBe(0);
  });

  it('rejects with QueueFullError when the wait queue is full, and releases slots when a task throws', async () => {
    const gate = new Semaphore(1, 1);
    let release: () => void = () => undefined;
    const first = gate.run(() => new Promise<void>((resolve) => (release = resolve)));
    const second = gate.run(() => Promise.resolve('second'));
    await expect(gate.run(() => Promise.resolve('third'))).rejects.toBeInstanceOf(QueueFullError);
    release();
    await first;
    expect(await second).toBe('second');

    await expect(gate.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await gate.run(() => Promise.resolve('still works'))).toBe('still works');
    expect(gate.running).toBe(0);
  });
});

describe('bcrypt gate', () => {
  it('sheds load with 429 RATE_LIMITED when the queue is full, then recovers', async () => {
    configureBcrypt({ concurrency: 1, maxQueue: 0 });
    const results = await Promise.allSettled([hashPassword('first-Passw0rd!', 4), hashPassword('second-Passw0rd!', 4)]);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(AppError);
    expect((rejected[0]!.reason as AppError).code).toBe('RATE_LIMITED');

    configureBcrypt({ concurrency: 1, maxQueue: 10 });
    const queued = await Promise.all([hashPassword('a-Passw0rd!', 4), hashPassword('b-Passw0rd!', 4), hashPassword('c-Passw0rd!', 4)]);
    expect(queued).toHaveLength(3); // queued, not rejected
  });

  it('still lets many concurrent logins through (queued, 4 at a time)', async () => {
    // The failure limiters count in-flight requests too, so give them room: this test is about the bcrypt queue.
    const t = await createTestApp({ config: { loginMaxFailures: 100, loginMaxFailuresPerIp: 100 } });
    try {
      const { user, password } = await createUser(t);
      const results = await Promise.all(
        Array.from({ length: 12 }, () => t.agent().post('/api/auth/login').send({ username: user.username, password })),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
    } finally {
      await t.close();
    }
  });
});
