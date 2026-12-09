/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { createHash } from 'node:crypto';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { TEST_PASSWORD, createUser, createUserAndLogin, loginAs } from './helpers/fixtures.js';

function sessionCookie(setCookie: string[] | string | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const found = list.find((c) => c.startsWith('sc_session='));
  if (!found) throw new Error('no sc_session cookie in response');
  return found;
}

describe('login', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('logs in, sets a hardened cookie and stores only the sha256 of the token', async () => {
    const { user, password } = await createUser(t, { username: 'alice' });
    const res = await t.agent().post('/api/auth/login').send({ username: 'alice', password });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: user.id, username: 'alice', role: 'ADMIN', isActive: true });
    expect(res.body.user.passwordHash).toBeUndefined();

    const cookie = sessionCookie(res.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).not.toMatch(/;\s*Secure/i); // plain http in tests

    const token = cookie.split(';')[0]!.slice('sc_session='.length);
    const rows = await t.prisma.authSession.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(createHash('sha256').update(token).digest('hex'));
    expect(rows[0]!.id).not.toBe(token); // the raw token is never stored

    const refreshed = await t.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(refreshed.lastLoginAt).not.toBeNull();
  });

  it('writes a LOGIN audit event carrying the device id', async () => {
    const { user, password } = await createUser(t);
    const deviceId = 'device-1234-abcd';
    await t.agent().post('/api/auth/login').set('X-Device-Id', deviceId).send({ username: user.username, password });

    const events = await t.prisma.auditEvent.findMany({ where: { userId: user.id, action: 'LOGIN' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ username: user.username, deviceId });
    const session = await t.prisma.authSession.findFirstOrThrow({ where: { userId: user.id } });
    expect(session.deviceId).toBe(deviceId);
    expect(events[0]!.authSessionId).toBe(session.id);
  });

  it('rejects a wrong password with a generic 401 and writes LOGIN_FAILED', async () => {
    const { user } = await createUser(t);
    const res = await t.agent().post('/api/auth/login').send({ username: user.username, password: 'wrong-password' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');

    const events = await t.prisma.auditEvent.findMany({ where: { userId: user.id, action: 'LOGIN_FAILED' } });
    expect(events).toHaveLength(1);
    expect(events[0]!.reason).toBe('invalid_password');
    expect(await t.prisma.authSession.count({ where: { userId: user.id } })).toBe(0);
  });

  it('answers an unknown username exactly like a wrong password (no user enumeration)', async () => {
    const { user } = await createUser(t);
    const wrong = await t.agent().post('/api/auth/login').send({ username: user.username, password: 'nope-nope-nope' });
    const unknown = await t.agent().post('/api/auth/login').send({ username: 'nobody-here', password: 'nope-nope-nope' });
    expect(unknown.status).toBe(wrong.status);
    expect(unknown.body).toEqual(wrong.body);
  });

  it('refuses a deactivated account even with the right password (403) and audits it', async () => {
    const { user, password } = await createUser(t, { isActive: false });
    const res = await t.agent().post('/api/auth/login').send({ username: user.username, password });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_DISABLED');
    const events = await t.prisma.auditEvent.findMany({ where: { userId: user.id, action: 'LOGIN_FAILED' } });
    expect(events[0]!.reason).toBe('account_disabled');
  });

  it('matches usernames case-insensitively', async () => {
    const { password } = await createUser(t, { username: 'bobby' });
    const res = await t.agent().post('/api/auth/login').send({ username: '  BoBBy ', password });
    expect(res.status).toBe(200);
  });

  it('validates the login body (400 VALIDATION_ERROR)', async () => {
    const res = await t.agent().post('/api/auth/login').send({});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('password hashing', () => {
  it('uses bcrypt with cost 12 by default and never stores the plaintext', async () => {
    const hash = await hashPassword(TEST_PASSWORD);
    expect(hash).toMatch(/^\$2[aby]\$12\$/);
    expect(bcrypt.getRounds(hash)).toBe(12);
    expect(hash).not.toContain(TEST_PASSWORD);
    expect(await bcrypt.compare(TEST_PASSWORD, hash)).toBe(true);
    expect(await bcrypt.compare('something-else', hash)).toBe(false);
  });

  it('stores a bcrypt hash for users created through the API', async () => {
    const t = await createTestApp();
    try {
      const { agent } = await createUserAndLogin(t);
      const res = await agent
        .post('/api/users')
        .send({ username: 'carol', displayName: 'Carol', password: 'Carol-Passw0rd!' });
      expect(res.status).toBe(201);
      const row = await t.prisma.user.findUniqueOrThrow({ where: { username: 'carol' } });
      expect(row.passwordHash).toMatch(/^\$2[aby]\$/);
      expect(row.passwordHash).not.toContain('Carol-Passw0rd!');
    } finally {
      await t.close();
    }
  });
});

describe('login rate limit', () => {
  it('blocks the attempt after N failures for the same username + IP (even with the right password)', async () => {
    const t = await createTestApp({ config: { loginMaxFailures: 3 } });
    try {
      const { user, password } = await createUser(t);
      for (let i = 0; i < 3; i += 1) {
        const res = await t.agent().post('/api/auth/login').send({ username: user.username, password: 'bad-password-x' });
        expect(res.status).toBe(401);
      }
      const blocked = await t.agent().post('/api/auth/login').send({ username: user.username, password });
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('RATE_LIMITED');
      expect(blocked.headers['retry-after']).toBeDefined();

      // another username from the same IP is not affected
      const other = await createUser(t);
      const ok = await t.agent().post('/api/auth/login').send({ username: other.user.username, password: other.password });
      expect(ok.status).toBe(200);
    } finally {
      await t.close();
    }
  });

  it('does not count successful logins', async () => {
    const t = await createTestApp({ config: { loginMaxFailures: 2 } });
    try {
      const { user, password } = await createUser(t);
      for (let i = 0; i < 5; i += 1) {
        const res = await t.agent().post('/api/auth/login').send({ username: user.username, password });
        expect(res.status).toBe(200);
      }
    } finally {
      await t.close();
    }
  });
});

describe('secure cookie', () => {
  it('adds the Secure flag when HTTPS/cookieSecure is configured', async () => {
    const t = await createTestApp({ config: { cookieSecure: true } });
    try {
      const { user, password } = await createUser(t);
      const res = await t.agent().post('/api/auth/login').send({ username: user.username, password });
      const cookie = sessionCookie(res.headers['set-cookie']);
      expect(cookie).toMatch(/;\s*Secure/i);
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Strict/i);
    } finally {
      await t.close();
    }
  });
});

describe('authentication and authorization guards', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const protectedPaths = [
    '/api/auth/me',
    '/api/products',
    '/api/count-sessions',
    '/api/users',
    '/api/audit',
    '/api/scan/ping',
    '/api/ai/ping',
    '/api/excel/ping',
    '/api/analytics/ping',
    '/api/backup/ping',
    '/api/settings/ping',
  ];

  it.each(protectedPaths)('returns 401 for %s without a session', async (path) => {
    const res = await t.agent().get(path);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('returns 401 for a forged or random session cookie', async () => {
    const res = await t.agent().get('/api/products').set('Cookie', 'sc_session=not-a-real-token');
    expect(res.status).toBe(401);
  });

  it('keeps the public health endpoint open', async () => {
    const res = await t.agent().get('/api/health');
    expect(res.status).toBe(200);
  });

  const adminOnly = ['/api/users', '/api/audit', '/api/analytics/ping', '/api/backup/ping', '/api/settings/ping', '/api/excel/ping'];
  const anyUser = ['/api/scan/ping', '/api/ai/ping', '/api/count-sessions', '/api/products', '/api/audit/mine'];

  it('returns 403 on admin-only routes for a non-admin user, 200 on the rest', async () => {
    const { agent } = await createUserAndLogin(t, { role: 'COUNTER' });
    for (const path of adminOnly) {
      const res = await agent.get(path);
      expect(res.status, path).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    for (const path of anyUser) {
      const res = await agent.get(path);
      expect(res.status, path).toBe(200);
    }
  });

  it('lets an admin through everywhere', async () => {
    const { agent } = await createUserAndLogin(t);
    for (const path of [...adminOnly, ...anyUser]) {
      const res = await agent.get(path);
      expect(res.status, path).toBe(200);
    }
  });

  it('returns a JSON 404 for unknown API routes', async () => {
    const { agent } = await createUserAndLogin(t);
    const res = await agent.get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('cuts off a session when its user is deactivated', async () => {
    const { user, agent } = await createUserAndLogin(t);
    expect((await agent.get('/api/auth/me')).status).toBe(200);
    await t.prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
    expect((await agent.get('/api/auth/me')).status).toBe(401);
  });
});

describe('me, logout and preferences', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('GET /api/auth/me returns the user and the session expiry', async () => {
    const { user, agent } = await createUserAndLogin(t);
    const res = await agent.get('/api/auth/me');
    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(user.id);
    expect(new Date(res.body.session.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(new Date(res.body.session.idleExpiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('logout revokes the session, writes LOGOUT and clears the cookie', async () => {
    const { user, agent } = await createUserAndLogin(t);
    const res = await agent.post('/api/auth/logout');
    expect(res.status).toBe(200);
    expect(sessionCookie(res.headers['set-cookie'])).toMatch(/sc_session=;/);
    expect((await agent.get('/api/auth/me')).status).toBe(401);
    const events = await t.prisma.auditEvent.findMany({ where: { userId: user.id, action: 'LOGOUT' } });
    expect(events).toHaveLength(1);
    const session = await t.prisma.authSession.findFirstOrThrow({ where: { userId: user.id } });
    expect(session.revokedAt).not.toBeNull();
    expect(t.events).toContainEqual({ type: 'disconnect:authSession', authSessionId: session.id });
  });

  it('logout without a session is harmless', async () => {
    const res = await t.agent().post('/api/auth/logout');
    expect(res.status).toBe(200);
  });

  it('saves the language and theme per user', async () => {
    const { user, agent } = await createUserAndLogin(t);
    const res = await agent.patch('/api/auth/preferences').send({ locale: 'en', theme: 'dark' });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ locale: 'en', theme: 'dark' });
    const row = await t.prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row).toMatchObject({ locale: 'en', theme: 'dark' });
    const me = await agent.get('/api/auth/me');
    expect(me.body.user).toMatchObject({ locale: 'en', theme: 'dark' });

    const bad = await agent.patch('/api/auth/preferences').send({ locale: 'fr' });
    expect(bad.status).toBe(400);
  });
});

describe('session expiry', () => {
  const HOUR = 3_600_000;

  it('expires a session after the idle timeout (12h by default)', async () => {
    const t = await createTestApp();
    try {
      const { agent } = await createUserAndLogin(t);
      t.clock.advance(11 * HOUR);
      expect((await agent.get('/api/auth/me')).status).toBe(200);
      t.clock.advance(12 * HOUR + 60_000);
      const res = await agent.get('/api/auth/me');
      expect(res.status).toBe(401);
    } finally {
      await t.close();
    }
  });

  it('keeps an active session alive by sliding the idle window', async () => {
    const t = await createTestApp();
    try {
      const { agent } = await createUserAndLogin(t);
      for (let i = 0; i < 4; i += 1) {
        t.clock.advance(11 * HOUR); // 44h in total: far more than 12h, but never idle for 12h
        expect((await agent.get('/api/auth/me')).status).toBe(200);
      }
    } finally {
      await t.close();
    }
  });

  it('expires a session after the absolute limit (7 days) even when it is used constantly', async () => {
    const t = await createTestApp();
    try {
      const { agent } = await createUserAndLogin(t);
      for (let i = 0; i < 15; i += 1) {
        t.clock.advance(11 * HOUR); // 165h < 168h
        expect((await agent.get('/api/auth/me')).status).toBe(200);
      }
      t.clock.advance(11 * HOUR); // 176h > 168h
      expect((await agent.get('/api/auth/me')).status).toBe(401);
    } finally {
      await t.close();
    }
  });

  it('honours configurable expiry values', async () => {
    const t = await createTestApp({ config: { sessionIdleMs: 60_000, sessionAbsoluteMs: 10 * 60_000 } });
    try {
      const { agent } = await createUserAndLogin(t);
      t.clock.advance(61_000);
      expect((await agent.get('/api/auth/me')).status).toBe(401);
      const second = await loginAs(t, {
        username: (await t.prisma.user.findFirstOrThrow()).username,
        password: TEST_PASSWORD,
      });
      expect((await second.get('/api/auth/me')).status).toBe(200);
    } finally {
      await t.close();
    }
  });
});
