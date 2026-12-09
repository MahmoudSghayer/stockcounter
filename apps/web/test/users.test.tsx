import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthSessionDto, LoginHistoryItem, UserDto } from '@stockcounter/shared';
import { describeDevice } from '../src/features/users/device';
import i18n from '../src/i18n';
import { json, makeUser, renderApp, stubApi } from './helpers';
import type { Call } from './helpers';

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const SAFARI_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

let users: UserDto[];
let sessions: AuthSessionDto[];
let history: LoginHistoryItem[];
/** When true the stub refuses to demote / deactivate an admin, like the server does for the last active admin. */
let lastAdminGuard = false;

beforeEach(async () => {
  await i18n.changeLanguage('en');
  lastAdminGuard = false;
  users = [
    makeUser(),
    makeUser({ id: 'u-dana', username: 'dana', displayName: 'Dana Levi', role: 'COUNTER', lastLoginAt: '2026-03-09T09:30:00.000Z' }),
    makeUser({ id: 'u-omer', username: 'omer', displayName: 'Omer Katz', isActive: false, lastLoginAt: null }),
  ];
  sessions = [
    { id: 's1', userId: 'u-dana', ip: '192.168.1.20', userAgent: CHROME, deviceId: 'abcdef1234567890', createdAt: '2026-03-10T07:00:00.000Z', lastSeenAt: '2026-03-10T09:00:00.000Z', expiresAt: '2026-03-17T07:00:00.000Z', revokedAt: null, isCurrent: false },
    { id: 's2', userId: 'u-dana', ip: '192.168.1.31', userAgent: SAFARI_IPHONE, deviceId: '1234abcd9999', createdAt: '2026-03-10T08:00:00.000Z', lastSeenAt: '2026-03-10T09:10:00.000Z', expiresAt: '2026-03-17T08:00:00.000Z', revokedAt: null, isCurrent: false },
  ];
  history = [
    { id: 'h1', createdAt: '2026-03-10T07:00:00.000Z', action: 'LOGIN', ip: '192.168.1.20', deviceId: 'abcdef1234567890', authSessionId: 's1', reason: null },
    { id: 'h2', createdAt: '2026-03-09T18:00:00.000Z', action: 'LOGIN_FAILED', ip: '10.0.0.7', deviceId: null, authSessionId: null, reason: 'wrong password' },
    { id: 'h3', createdAt: '2026-03-09T17:00:00.000Z', action: 'LOGOUT', ip: '192.168.1.20', deviceId: 'abcdef1234567890', authSessionId: 's0', reason: null },
  ];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A small in-memory `/api/users` server (state lives in the arrays above). */
function usersApi(call: Call): Response | undefined {
  const { method, path } = call;
  const body = call.body as Record<string, string> | undefined;
  if (path === '/api/auth/logout') return json(200, { ok: true });
  const lastAdmin = json(422, { error: { code: 'UNPROCESSABLE', message: 'last admin', details: { reason: 'LAST_ADMIN' } } });
  if (path === '/api/users' && method === 'GET') return json(200, { users });
  if (path === '/api/users' && method === 'POST') {
    if (body?.username === 'taken') return json(409, { error: { code: 'CONFLICT', message: 'Username is already taken' } });
    const user = makeUser({ id: 'u-new', username: body?.username ?? '', displayName: body?.displayName ?? '' });
    users.push(user);
    return json(201, { user });
  }
  const match = /^\/api\/users\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (!match) return undefined;
  const user = users.find((u) => u.id === match[1]);
  if (!user) return json(404, { error: { code: 'NOT_FOUND', message: 'User not found' } });
  const sub = match[2];
  if (!sub && method === 'GET') return json(200, { user });
  if (!sub && method === 'PATCH') {
    if (lastAdminGuard && body?.role === 'COUNTER' && user.role === 'ADMIN') return lastAdmin;
    Object.assign(user, body);
    return json(200, { user });
  }
  if (sub === 'reset-password') return json(200, { ok: true, sessionsRevoked: sessions.length });
  if (sub === 'deactivate' || sub === 'activate') {
    if (lastAdminGuard && sub === 'deactivate' && user.role === 'ADMIN') return lastAdmin;
    user.isActive = sub === 'activate';
    return json(200, { user });
  }
  if (sub === 'login-history') return json(200, { items: history });
  if (sub === 'sessions' && method === 'GET') return json(200, { sessions });
  const revoke = /^sessions\/([^/]+)\/revoke$/.exec(sub ?? '');
  if (revoke) {
    sessions = sessions.filter((s) => s.id !== revoke[1]);
    return json(200, { ok: true });
  }
  return undefined;
}

describe('device labels', () => {
  it('turns a User-Agent into "browser on system"', () => {
    expect(describeDevice(CHROME)).toEqual({ browser: 'Chrome', os: 'Windows' });
    expect(describeDevice(SAFARI_IPHONE)).toEqual({ browser: 'Safari', os: 'iPhone' });
    expect(describeDevice(null)).toEqual({ browser: null, os: null });
  });
});

describe('user list', () => {
  it('lists the users with status and last login, flags the current user, and searches', async () => {
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users');
    expect(await screen.findByRole('heading', { name: 'User Management', level: 1 }, { timeout: 5000 })).toBeTruthy();
    const list = await screen.findByRole('list', { name: 'User Management' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    expect(within(list).getByText('Dana Levi')).toBeTruthy();
    expect(within(list).getByText('You')).toBeTruthy(); // the signed-in admin
    expect(within(list).getByText('Deactivated')).toBeTruthy(); // Omer
    expect(within(list).getByText(/never/)).toBeTruthy();
    expect(api.to('/api/users', 'GET').length).toBeGreaterThan(0);

    await user.type(screen.getByRole('searchbox', { name: 'Search by name or username' }), 'omer');
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    await user.clear(screen.getByRole('searchbox'));
    await user.type(screen.getByRole('searchbox'), 'zzz');
    expect(await screen.findByText('No user matches your search.')).toBeTruthy();
  });

  it('shows a role badge per user: Admin or Worker', async () => {
    stubApi(usersApi);
    renderApp('/users');
    expect((await screen.findByTestId('role-admin', undefined, { timeout: 5000 })).textContent).toBe('Admin');
    expect(screen.getByTestId('role-dana').textContent).toBe('Worker');
    expect(screen.getByTestId('role-omer').textContent).toBe('Admin');
  });

  it('creates an Admin only when chosen: the Role box starts on Worker and explains both roles', async () => {
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users');
    await user.click(await screen.findByRole('button', { name: 'New user' }, { timeout: 5000 }));
    const dialog = await screen.findByRole('dialog', { name: 'New user' });
    const role = within(dialog).getByLabelText<HTMLSelectElement>('Role');
    expect(role.value).toBe('COUNTER');
    expect(within(dialog).getByText(/A Worker can log in, scan, count and add products/)).toBeTruthy();
    await user.selectOptions(role, 'ADMIN');
    expect(within(dialog).getByText(/An Admin can also manage users/)).toBeTruthy();
    expect(within(role).getAllByRole('option').map((o) => o.textContent)).toEqual(['Worker', 'Admin']);

    await user.type(within(dialog).getByLabelText('Username'), 'maya');
    await user.type(within(dialog).getByLabelText('Display name'), 'Maya Admin');
    await user.type(within(dialog).getByLabelText('Password'), 'Long-Enough-1');
    await user.click(within(dialog).getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(api.to('/api/users', 'POST')).toHaveLength(1));
    expect(api.last('/api/users', 'POST')?.body).toMatchObject({ username: 'maya', role: 'ADMIN' });
  });

  it('is Hebrew and right-to-left when the user prefers Hebrew', async () => {
    stubApi(usersApi, { locale: 'he' });
    renderApp('/users');
    expect(await screen.findByRole('heading', { name: 'ניהול משתמשים', level: 1 }, { timeout: 5000 })).toBeTruthy();
    expect(document.documentElement.dir).toBe('rtl');
    expect(screen.getByRole('button', { name: 'משתמש חדש' })).toBeTruthy();
    expect((await screen.findByTestId('role-dana')).textContent).toBe('עובד'); // Worker / עובד
    expect(screen.getByTestId('role-admin').textContent).toBe('מנהל'); // Admin / מנהל
  });

  it('creates a user (a Worker by default): checks the form first, then posts and opens the new account', async () => {
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users');
    await user.click(await screen.findByRole('button', { name: 'New user' }, { timeout: 5000 }));
    const dialog = await screen.findByRole('dialog', { name: 'New user' });

    // a bad username, no name and a short password: nothing is sent
    await user.type(within(dialog).getByLabelText('Username'), 'Bad Name!');
    await user.type(within(dialog).getByLabelText('Password'), 'short');
    await user.click(within(dialog).getByRole('button', { name: 'Create user' }));
    expect(await within(dialog).findByText(/3 to 32 lowercase letters/)).toBeTruthy();
    expect(within(dialog).getByText('Enter a name (up to 80 characters).')).toBeTruthy();
    expect(within(dialog).getByText('The password must be at least 8 characters.')).toBeTruthy();
    expect(api.to('/api/users', 'POST')).toHaveLength(0);

    // a taken username is reported by the server
    await user.clear(within(dialog).getByLabelText('Username'));
    await user.type(within(dialog).getByLabelText('Username'), 'taken');
    await user.type(within(dialog).getByLabelText('Display name'), 'Someone');
    await user.clear(within(dialog).getByLabelText('Password'));
    await user.type(within(dialog).getByLabelText('Password'), 'Long-Enough-1');
    await user.click(within(dialog).getByRole('button', { name: 'Create user' }));
    expect(await within(dialog).findByText('This username is already taken.')).toBeTruthy();

    // a valid one: username is lower-cased, the role is Worker (the default), then we land on the new user's page
    await user.clear(within(dialog).getByLabelText('Username'));
    await user.type(within(dialog).getByLabelText('Username'), 'Noa');
    await user.clear(within(dialog).getByLabelText('Display name'));
    await user.type(within(dialog).getByLabelText('Display name'), 'Noa Bar');
    await user.click(within(dialog).getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(api.to('/api/users', 'POST')).toHaveLength(2));
    expect(api.last('/api/users', 'POST')?.body).toEqual({ username: 'noa', displayName: 'Noa Bar', password: 'Long-Enough-1', role: 'COUNTER', locale: 'he' }); // new accounts are Workers
    expect(await screen.findByRole('heading', { name: 'Noa Bar', level: 1 })).toBeTruthy();
  });
});

describe('user page', () => {
  it('edits the display name and sends only what changed', async () => {
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users/u-dana');
    expect(await screen.findByRole('heading', { name: 'Dana Levi', level: 1 }, { timeout: 5000 })).toBeTruthy();
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect((save as HTMLButtonElement).disabled).toBe(true); // nothing changed yet
    const name = screen.getByLabelText('Display name');
    await user.clear(name);
    await user.type(name, 'Dana Levi-Cohen');
    await user.click(save);
    await waitFor(() => expect(api.to('/api/users/u-dana', 'PATCH')).toHaveLength(1));
    expect(api.last('/api/users/u-dana', 'PATCH')?.body).toEqual({ displayName: 'Dana Levi-Cohen' });
    expect(await screen.findByText('Saved.')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Dana Levi-Cohen', level: 1 })).toBeTruthy();
  });

  it('resets the password: the two entries must match, then it reports the signed-out sessions', async () => {
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users/u-dana');
    await user.click(await screen.findByRole('button', { name: 'Reset password' }, { timeout: 5000 }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('New password'), 'Brand-New-Pass1');
    await user.type(within(dialog).getByLabelText('Repeat the new password'), 'Different-Pass1');
    await user.click(within(dialog).getByRole('button', { name: 'Reset password' }));
    expect(await within(dialog).findByText('The two passwords are not the same.')).toBeTruthy();
    expect(api.to('/api/users/u-dana/reset-password')).toHaveLength(0);

    await user.clear(within(dialog).getByLabelText('Repeat the new password'));
    await user.type(within(dialog).getByLabelText('Repeat the new password'), 'Brand-New-Pass1');
    await user.click(within(dialog).getByRole('button', { name: 'Reset password' }));
    expect(await within(dialog).findByText('Password changed. 2 login sessions were signed out.')).toBeTruthy();
    expect(api.last('/api/users/u-dana/reset-password')?.body).toEqual({ newPassword: 'Brand-New-Pass1' });
  });

  it('deactivates only after the confirmation, and activates again', async () => {
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users/u-dana');
    await user.click(await screen.findByRole('button', { name: 'Deactivate account' }, { timeout: 5000 }));
    let dialog = await screen.findByRole('dialog', { name: 'Deactivate Dana Levi?' });
    expect(within(dialog).getByText(/signed out on every device/)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' })); // backing out does nothing
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.to('/api/users/u-dana/deactivate')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Deactivate account' }));
    dialog = await screen.findByRole('dialog', { name: 'Deactivate Dana Levi?' });
    await user.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    await waitFor(() => expect(api.to('/api/users/u-dana/deactivate', 'POST')).toHaveLength(1));
    expect(await screen.findByRole('button', { name: 'Activate account' })).toBeTruthy();
    expect(screen.getAllByText('Deactivated').length).toBeGreaterThan(0);

    await user.click(screen.getByRole('button', { name: 'Activate account' }));
    dialog = await screen.findByRole('dialog', { name: 'Activate Dana Levi?' });
    await user.click(within(dialog).getByRole('button', { name: 'Activate' }));
    await waitFor(() => expect(api.to('/api/users/u-dana/activate', 'POST')).toHaveLength(1));
    expect(await screen.findByRole('button', { name: 'Deactivate account' })).toBeTruthy();
  });

  it('does not offer to deactivate your own account', async () => {
    stubApi(usersApi);
    renderApp('/users/u-admin');
    const button = await screen.findByRole('button', { name: 'Deactivate account' }, { timeout: 5000 });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('You cannot deactivate your own account.')).toBeTruthy();
  });

  it('shows the login sessions with their devices and revokes one after confirmation', async () => {
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users/u-dana');
    expect(await screen.findByText('Chrome on Windows', undefined, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText('Safari on iPhone')).toBeTruthy();
    expect(screen.getByText('192.168.1.31')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Sign out Safari on iPhone' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sign this device out?' });
    expect(within(dialog).getByText(/Dana Levi will be signed out on this device/)).toBeTruthy();
    expect(api.to('/api/users/u-dana/sessions/s2/revoke')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(api.to('/api/users/u-dana/sessions/s2/revoke', 'POST')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText('Safari on iPhone')).toBeNull());
    expect(screen.getByText('Chrome on Windows')).toBeTruthy();
  });

  it('shows the login history, failed logins included', async () => {
    stubApi(usersApi);
    renderApp('/users/u-dana');
    const table = await screen.findByRole('table', undefined, { timeout: 5000 });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    expect(within(rows[1] as HTMLElement).getByText('Failed login')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText('10.0.0.7')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText('wrong password')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText('abcdef12')).toBeTruthy(); // the short device id
  });

  it('changes a role and sends only the role', async () => {
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users/u-dana');
    const select = await screen.findByLabelText<HTMLSelectElement>('Role', undefined, { timeout: 5000 });
    expect(select.value).toBe('COUNTER');
    await user.selectOptions(select, 'ADMIN');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(api.to('/api/users/u-dana', 'PATCH')).toHaveLength(1));
    expect(api.last('/api/users/u-dana', 'PATCH')?.body).toEqual({ role: 'ADMIN' });
    expect(await screen.findByText('Saved.')).toBeTruthy();
  });

  it('explains when the last active admin cannot be demoted or deactivated', async () => {
    lastAdminGuard = true;
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    users.find((u) => u.id === 'u-dana')!.role = 'ADMIN'; // Dana is the admin the server protects
    renderApp('/users/u-dana');
    await user.selectOptions(await screen.findByLabelText<HTMLSelectElement>('Role', undefined, { timeout: 5000 }), 'COUNTER');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('This is the last active admin. Make another account an admin first.')).toBeTruthy();
    expect(api.to('/api/users/u-dana', 'PATCH')).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Deactivate account' }));
    const dialog = await screen.findByRole('dialog', { name: 'Deactivate Dana Levi?' });
    await user.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    expect(await within(dialog).findByText('This is the last active admin. Make another account an admin first.')).toBeTruthy();
    expect(users.find((u) => u.id === 'u-dana')?.isActive).toBe(true);
  });

  it('asks before an admin makes THEMSELVES a Worker, then signs them out so the change applies', async () => {
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users/u-admin');
    await user.selectOptions(await screen.findByLabelText<HTMLSelectElement>('Role', undefined, { timeout: 5000 }), 'COUNTER');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    let dialog = await screen.findByRole('dialog', { name: 'Make yourself a Worker?' });
    expect(within(dialog).getByText(/lose access to users, analytics, reports and settings/)).toBeTruthy();
    expect(api.to('/api/users/u-admin', 'PATCH')).toHaveLength(0); // nothing is sent before the confirmation
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.to('/api/users/u-admin', 'PATCH')).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    dialog = await screen.findByRole('dialog', { name: 'Make yourself a Worker?' });
    await user.click(within(dialog).getByRole('button', { name: 'Make me a Worker' }));
    await waitFor(() => expect(api.to('/api/users/u-admin', 'PATCH')).toHaveLength(1));
    expect(api.last('/api/users/u-admin', 'PATCH')?.body).toEqual({ role: 'COUNTER' });
    await waitFor(() => expect(api.to('/api/auth/logout', 'POST')).toHaveLength(1)); // signed out: the next login is a Worker
  });

  it('the last admin cannot demote themselves: the answer is shown and nobody is signed out', async () => {
    lastAdminGuard = true;
    const api = stubApi(usersApi);
    const user = userEvent.setup();
    renderApp('/users/u-admin');
    await user.selectOptions(await screen.findByLabelText<HTMLSelectElement>('Role', undefined, { timeout: 5000 }), 'COUNTER');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const dialog = await screen.findByRole('dialog', { name: 'Make yourself a Worker?' });
    await user.click(within(dialog).getByRole('button', { name: 'Make me a Worker' }));
    expect(await within(dialog).findByText('This is the last active admin. Make another account an admin first.')).toBeTruthy();
    expect(api.to('/api/auth/logout')).toHaveLength(0);
  });

  it('a user that does not exist shows the error, not a blank page', async () => {
    stubApi(usersApi);
    renderApp('/users/u-ghost');
    expect(await screen.findByRole('alert', undefined, { timeout: 5000 })).toBeTruthy();
  });
});
