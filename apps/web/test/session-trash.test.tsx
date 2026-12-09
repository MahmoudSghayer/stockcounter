import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CountSessionDto, Role } from '@stockcounter/shared';
import SessionsPage from '../src/features/sessions/SessionsPage';
import i18n from '../src/i18n';
import { makeSession, page } from './helpers/factories';
import { apiError, renderScreen, serverFor } from './helpers/harness';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const active = makeSession();
const completed = makeSession({ id: 's2', name: 'Test run', status: 'COMPLETED', endedAt: '2026-11-30T20:00:00.000Z' });
const archived = makeSession({ id: 's3', name: 'October count', status: 'ARCHIVED', endedAt: '2026-10-31T20:00:00.000Z' });
const trashed: CountSessionDto = makeSession({
  id: 's4',
  name: 'Old experiment',
  status: 'COMPLETED',
  deletedAt: '2026-12-01T09:00:00.000Z',
  deletedByName: 'Dana Levi',
});

const render = (route = '/sessions') => renderScreen(<SessionsPage />, { route, path: '/sessions/*' });

/** The server keeps which sessions are in the trash, so a delete or a restore changes what the lists answer. */
function trashServer(role: Role = 'ADMIN') {
  const server = serverFor(role);
  let normal = [active, completed, archived];
  let trash = [trashed];
  server.on('GET', '/api/count-sessions/active', { session: active });
  server.on('GET', '/api/count-sessions', ({ query }) => page(query.get('deleted') ? trash : normal, { pageSize: 20 }));
  for (const session of [active, completed, archived]) server.on('GET', `/api/count-sessions/${session.id}`, { session });
  server.on('GET', '/api/products', page([]));
  server.on('POST', '/api/count-sessions/s2/delete', () => {
    const gone = { ...completed, deletedAt: '2026-12-08T10:00:00.000Z', deletedByName: 'Dana Levi' };
    normal = normal.filter((s) => s.id !== 's2');
    trash = [gone, ...trash];
    return { session: gone };
  });
  server.on('POST', '/api/count-sessions/s4/restore', () => {
    const back = makeSession({ id: 's4', name: 'Old experiment', status: 'COMPLETED' });
    trash = trash.filter((s) => s.id !== 's4');
    normal = [...normal, back];
    return { session: back };
  });
  return server;
}

describe('deleting a session (move to Trash)', () => {
  it('needs the exact session name typed, says it can be restored, and goes back to the list', async () => {
    const server = trashServer();
    const user = userEvent.setup();
    const { location } = render('/sessions/s2');

    await user.click(await screen.findByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete the session' });
    expect(within(dialog).getByText(/restore it from the Trash at any time, and its audit history is kept/)).toBeTruthy();
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Move to Trash' });
    expect(confirm.disabled).toBe(true);

    const name = within(dialog).getByLabelText('To confirm, type the session name');
    await user.type(name, 'Test ru');
    expect(confirm.disabled).toBe(true);
    await user.type(name, '{Enter}'); // submitting a half-typed name does nothing
    expect(server.to('POST', '/api/count-sessions/s2/delete')).toHaveLength(0);
    await user.type(name, 'n');
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);

    await waitFor(() => expect(server.to('POST', '/api/count-sessions/s2/delete')).toHaveLength(1));
    expect(typeof server.last('POST', '/api/count-sessions/s2/delete')?.body?.clientOpId).toBe('string');
    await waitFor(() => expect(location()).toBe('/sessions'));
    expect(await screen.findByText('December count')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Test run')).toBeNull());
  });

  it('is offered on the list for completed and archived sessions only, and shows a refusal', async () => {
    const server = trashServer();
    server.on('POST', '/api/count-sessions/s3/delete', apiError(409, 'CONFLICT', 'wrong state'));
    const user = userEvent.setup();
    render();
    await screen.findByText('Test run');
    expect(screen.getByRole('button', { name: 'Delete the session "Test run"' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Delete the session "December count"' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Delete the session "October count"' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete the session' });
    await user.type(within(dialog).getByLabelText('To confirm, type the session name'), 'October count');
    await user.click(within(dialog).getByRole('button', { name: 'Move to Trash' }));
    expect(await within(dialog).findByText('The action conflicts with the current state.')).toBeTruthy();
  });

  it('has no Delete on the page of the active session', async () => {
    trashServer();
    render('/sessions/s1');
    expect(await screen.findByRole('button', { name: 'Complete the session' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });
});

describe('the Trash filter', () => {
  it('lists the deleted sessions and restores one', async () => {
    const server = trashServer();
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'Trash' }));

    expect(await screen.findByText('Old experiment')).toBeTruthy();
    expect(server.last('GET', '/api/count-sessions')?.query.get('deleted')).toBe('1');
    expect(screen.getByText(/Deleted by Dana Levi on/)).toBeTruthy();
    expect(screen.queryByText('December count')).toBeNull();
    expect(screen.queryByRole('link', { name: /Old experiment/ })).toBeNull(); // its page is gone until restored

    await user.click(screen.getByRole('button', { name: 'Restore the session "Old experiment"' }));
    await waitFor(() => expect(server.to('POST', '/api/count-sessions/s4/restore')).toHaveLength(1));
    expect(await screen.findByText('The session "Old experiment" was restored.')).toBeTruthy();
    expect(await screen.findByText('The Trash is empty')).toBeTruthy();
  });

  it('is in Hebrew by default', async () => {
    await i18n.changeLanguage('he');
    const server = trashServer();
    server.on('GET', '/api/auth/me', { user: { id: 'u1', username: 'dana', displayName: 'Dana', role: 'ADMIN', isActive: true, locale: 'he', theme: 'light', createdAt: '2026-12-01T08:00:00.000Z', lastLoginAt: null }, session: {} });
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByRole('button', { name: 'סל המיחזור' }));
    expect(await screen.findByRole('button', { name: 'שחזור הספירה "Old experiment"' })).toBeTruthy();
    await i18n.changeLanguage('en');
  });
});

describe('a worker', () => {
  it('sees no Delete and no Trash', async () => {
    const server = trashServer('COUNTER');
    render();
    expect(await screen.findByText('Test run')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Trash' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
    expect(server.calls.some((call) => call.query.get('deleted'))).toBe(false);
  });

  it('sees no Delete on a completed session either', async () => {
    trashServer('COUNTER');
    render('/sessions/s2');
    expect(await screen.findByRole('heading', { name: 'Test run', level: 1 })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
  });
});
