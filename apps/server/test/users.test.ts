/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { TEST_PASSWORD, createUser, createUserAndLogin, loginAs } from './helpers/fixtures.js';

describe('users API (admin only)', () => {
  let t: TestApp;
  let admin: Awaited<ReturnType<typeof createUserAndLogin>>;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await createUserAndLogin(t, { username: 'root', displayName: 'Root Admin' });
  });
  afterAll(async () => {
    await t.close();
  });

  it('creates a user, lists it and audits USER_CREATE without the password', async () => {
    const res = await admin.agent
      .post('/api/users')
      .send({ username: 'Dana', displayName: ' Dana Levi ', password: 'Dana-Passw0rd!' });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ username: 'dana', displayName: 'Dana Levi', role: 'COUNTER', isActive: true }); // new accounts are Workers
    expect(res.body.user.passwordHash).toBeUndefined();

    const list = await admin.agent.get('/api/users');
    expect(list.status).toBe(200);
    expect(list.body.users.map((u: { username: string }) => u.username)).toContain('dana');

    const event = await t.prisma.auditEvent.findFirstOrThrow({ where: { action: 'USER_CREATE', userId: admin.user.id } });
    expect(event.newValue).toContain('dana');
    expect(JSON.stringify(event)).not.toContain('Dana-Passw0rd!');
    expect(JSON.parse(event.meta ?? '{}')).toMatchObject({ targetUserId: res.body.user.id });
  });

  it('rejects a duplicate username with 409 and invalid input with 400', async () => {
    await createUser(t, { username: 'taken' });
    const dup = await admin.agent.post('/api/users').send({ username: 'TAKEN', displayName: 'X', password: 'Another-Passw0rd!' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CONFLICT');

    const short = await admin.agent.post('/api/users').send({ username: 'okname', displayName: 'X', password: 'short' });
    expect(short.status).toBe(400);
    const badName = await admin.agent.post('/api/users').send({ username: 'no spaces!', displayName: 'X', password: 'Another-Passw0rd!' });
    expect(badName.status).toBe(400);
  });

  it('edits username and display name and audits the before/after values', async () => {
    const { user } = await createUser(t, { username: 'before', displayName: 'Before Name' });
    const res = await admin.agent.patch(`/api/users/${user.id}`).send({ username: 'after', displayName: 'After Name' });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: 'after', displayName: 'After Name' });

    const event = await t.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'USER_UPDATE', meta: { contains: user.id } },
    });
    expect(JSON.parse(event.prevValue ?? '{}')).toEqual({ username: 'before', displayName: 'Before Name' });
    expect(JSON.parse(event.newValue ?? '{}')).toEqual({ username: 'after', displayName: 'After Name' });

    const clash = await createUser(t, { username: 'clash' });
    const conflict = await admin.agent.patch(`/api/users/${clash.user.id}`).send({ username: 'after' });
    expect(conflict.status).toBe(409);
    expect((await admin.agent.patch(`/api/users/${user.id}`).send({})).status).toBe(400);
    expect((await admin.agent.get('/api/users/does-not-exist')).status).toBe(404);
  });

  it('resets a password: old one stops working, sessions are revoked, PASSWORD_RESET is audited', async () => {
    const target = await createUserAndLogin(t, { username: 'resetme' });
    expect((await target.agent.get('/api/auth/me')).status).toBe(200);

    const res = await admin.agent
      .post(`/api/users/${target.user.id}/reset-password`)
      .send({ newPassword: 'Brand-New-Passw0rd!' });
    expect(res.status).toBe(200);
    expect(res.body.sessionsRevoked).toBe(1);

    expect((await target.agent.get('/api/auth/me')).status).toBe(401);
    const oldLogin = await t.agent().post('/api/auth/login').send({ username: 'resetme', password: TEST_PASSWORD });
    expect(oldLogin.status).toBe(401);
    const newLogin = await t.agent().post('/api/auth/login').send({ username: 'resetme', password: 'Brand-New-Passw0rd!' });
    expect(newLogin.status).toBe(200);

    const event = await t.prisma.auditEvent.findFirstOrThrow({
      where: { action: 'PASSWORD_RESET', meta: { contains: target.user.id } },
    });
    expect(event.userId).toBe(admin.user.id);
    expect(JSON.stringify(event)).not.toContain('Brand-New-Passw0rd!');
    expect(t.events).toContainEqual(expect.objectContaining({ type: 'disconnect:authSession' }));
  });

  it('keeps the admin\'s own session when the admin resets their own password', async () => {
    const self = await createUserAndLogin(t);
    const res = await self.agent
      .post(`/api/users/${self.user.id}/reset-password`)
      .send({ newPassword: 'Self-Reset-Passw0rd!' });
    expect(res.status).toBe(200);
    expect((await self.agent.get('/api/auth/me')).status).toBe(200);
  });

  it('deactivates a user: sessions revoked, sockets disconnected, login refused; activate restores', async () => {
    const target = await createUserAndLogin(t, { username: 'leaver' });
    const second = await loginAs(t, { username: 'leaver', password: TEST_PASSWORD });
    t.clearEvents();

    const res = await admin.agent.post(`/api/users/${target.user.id}/deactivate`);
    expect(res.status).toBe(200);
    expect(res.body.user.isActive).toBe(false);

    expect((await target.agent.get('/api/auth/me')).status).toBe(401);
    expect((await second.get('/api/auth/me')).status).toBe(401);
    expect(t.events).toContainEqual({ type: 'disconnect:user', userId: target.user.id });
    const blocked = await t.agent().post('/api/auth/login').send({ username: 'leaver', password: TEST_PASSWORD });
    expect(blocked.status).toBe(403);
    expect(await t.prisma.authSession.count({ where: { userId: target.user.id, revokedAt: null } })).toBe(0);

    const again = await admin.agent.post(`/api/users/${target.user.id}/activate`);
    expect(again.body.user.isActive).toBe(true);
    expect((await t.agent().post('/api/auth/login').send({ username: 'leaver', password: TEST_PASSWORD })).status).toBe(200);

    const actions = (
      await t.prisma.auditEvent.findMany({
        where: { userId: admin.user.id, meta: { contains: target.user.id } },
        orderBy: { createdAt: 'asc' },
      })
    ).map((e) => e.action);
    expect(actions).toEqual(['USER_DEACTIVATE', 'USER_ACTIVATE']);
  });

  it('does not let an admin deactivate their own account', async () => {
    const res = await admin.agent.post(`/api/users/${admin.user.id}/deactivate`);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UNPROCESSABLE');
    expect((await admin.agent.get('/api/auth/me')).status).toBe(200);
  });

  it('shows login history (newest first) and active sessions, and revokes one session', async () => {
    const target = await createUser(t, { username: 'history' });
    await t.agent().post('/api/auth/login').send({ username: 'history', password: 'wrong-password!' });
    const a = await loginAs(t, { username: 'history', password: target.password }, { 'X-Device-Id': 'phone-device-1' });
    const b = await loginAs(t, { username: 'history', password: target.password }, { 'X-Device-Id': 'tablet-device-2' });
    await a.post('/api/auth/logout');

    const history = await admin.agent.get(`/api/users/${target.user.id}/login-history`);
    expect(history.status).toBe(200);
    expect(history.body.items.map((i: { action: string }) => i.action)).toEqual(['LOGOUT', 'LOGIN', 'LOGIN', 'LOGIN_FAILED']);

    const sessions = await admin.agent.get(`/api/users/${target.user.id}/sessions`);
    expect(sessions.status).toBe(200);
    expect(sessions.body.sessions).toHaveLength(1);
    expect(sessions.body.sessions[0]).toMatchObject({ deviceId: 'tablet-device-2', isCurrent: false });

    const revoke = await admin.agent.post(`/api/users/${target.user.id}/sessions/${sessions.body.sessions[0].id}/revoke`);
    expect(revoke.status).toBe(200);
    expect((await b.get('/api/auth/me')).status).toBe(401);
    expect((await admin.agent.get(`/api/users/${target.user.id}/sessions`)).body.sessions).toHaveLength(0);
    expect(
      await t.prisma.auditEvent.count({ where: { action: 'USER_UPDATE', meta: { contains: 'revokedAuthSessionId' } } }),
    ).toBe(1);
    expect(
      (await admin.agent.post(`/api/users/${target.user.id}/sessions/nope/revoke`)).status,
    ).toBe(404);
  });
});
