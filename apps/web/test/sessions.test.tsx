import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { formatILS } from '@stockcounter/shared';
import type { CountSessionDto } from '@stockcounter/shared';
import SessionsPage from '../src/features/sessions/SessionsPage';
import i18n from '../src/i18n';
import { makeProduct, makeSession, page } from './helpers/factories';
import { apiError, renderScreen, serverFor } from './helpers/harness';
import type { FakeServer } from './helpers/harness';

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const active = makeSession();
const completed = makeSession({
  id: 's2',
  name: 'November count',
  status: 'COMPLETED',
  endedAt: '2026-11-30T20:00:00.000Z',
  startedAt: '2026-11-28T08:00:00.000Z',
  totals: { productCount: 40, unitCount: 1200, valueAgorot: 1234500 },
});
const archived = makeSession({
  id: 's3',
  name: 'October count',
  status: 'ARCHIVED',
  endedAt: '2026-10-31T20:00:00.000Z',
  totals: { productCount: 5, unitCount: 50, valueAgorot: 10000 },
});

function renderSessions(route = '/sessions') {
  return renderScreen(<SessionsPage />, { route, path: '/sessions/*' });
}

/** Sessions the server knows. `activeSession` is what GET /active answers (null = none). */
function sessionsServer(options: { activeSession?: CountSessionDto | null; sessions?: CountSessionDto[] } = {}): FakeServer {
  const activeSession = options.activeSession === undefined ? active : options.activeSession;
  const sessions = options.sessions ?? [active, completed, archived];
  const server = serverFor('ADMIN');
  server.on('GET', '/api/count-sessions/active', { session: activeSession });
  server.on('GET', '/api/count-sessions', ({ query }) => {
    const status = query.get('status');
    return page(sessions.filter((s) => !status || s.status === status), { pageSize: 20 });
  });
  for (const session of sessions) server.on('GET', `/api/count-sessions/${session.id}`, { session });
  server.on('GET', '/api/products', page([makeProduct({ countSessionId: 's2' })]));
  return server;
}

describe('session list', () => {
  it('shows every session with its status and totals (products, units, value in shekels)', async () => {
    sessionsServer();
    renderSessions();
    expect(await screen.findByText('December count')).toBeTruthy();
    expect(screen.getByText('November count')).toBeTruthy();
    expect(screen.getByText('October count')).toBeTruthy();
    expect(screen.getByText('Active', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('Completed', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('Archived', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('40')).toBeTruthy(); // products of the completed session
    expect(screen.getByText('1,200')).toBeTruthy(); // its units
    expect(screen.getByText(formatILS(1234500, 'en'))).toBeTruthy(); // its value: ₪12,345.00
    expect(screen.getByText(formatILS(5230, 'en'))).toBeTruthy(); // active: ₪52.30
  });

  it('filters by status on the server', async () => {
    const server = sessionsServer();
    const user = userEvent.setup();
    renderSessions();
    await user.click(await screen.findByRole('button', { name: 'Completed' }));
    await waitFor(() => expect(server.last('GET', '/api/count-sessions')?.query.get('status')).toBe('COMPLETED'));
    await waitFor(() => expect(screen.queryByText('December count')).toBeNull());
    expect(screen.getByText('November count')).toBeTruthy();
  });

  it('explains the empty state and offers to start the first session', async () => {
    sessionsServer({ activeSession: null, sessions: [] });
    renderSessions();
    expect(await screen.findByText('No sessions yet')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'New session' }).length).toBeGreaterThan(0);
  });

  it('opens the create sheet from ?new=1 (the dashboard link)', async () => {
    sessionsServer({ activeSession: null });
    renderSessions('/sessions?new=1');
    expect(await screen.findByRole('dialog', { name: 'New session' })).toBeTruthy();
  });
});

describe('create a session', () => {
  it('starts an empty session and opens it', async () => {
    const server = sessionsServer({ activeSession: null });
    const created = makeSession({ id: 's9', name: 'January count', totals: { productCount: 0, unitCount: 0, valueAgorot: 0 } });
    server.on('POST', '/api/count-sessions', { session: created });
    server.on('GET', '/api/count-sessions/s9', { session: created });
    const user = userEvent.setup();
    const { location } = renderSessions();

    await user.click(await screen.findByRole('button', { name: 'New session' }));
    const dialog = await screen.findByRole('dialog', { name: 'New session' });
    const name = within(dialog).getByLabelText('Session name');
    expect((name as HTMLInputElement).value).toMatch(/^Inventory /); // a dated default
    await user.clear(name);
    await user.type(name, 'January count');
    await user.click(within(dialog).getByRole('button', { name: 'Start the session' }));

    await waitFor(() => expect(server.to('POST', '/api/count-sessions')).toHaveLength(1));
    const body = server.last('POST', '/api/count-sessions')?.body;
    expect(body).toMatchObject({ name: 'January count' });
    expect(body).not.toHaveProperty('copyFromSessionId');
    expect(typeof body?.clientOpId).toBe('string');
    await waitFor(() => expect(location()).toBe('/sessions/s9'));
    expect(await screen.findByRole('heading', { name: 'January count', level: 1 })).toBeTruthy();
  });

  it('clones an earlier session (its products come with quantity 0)', async () => {
    const server = sessionsServer({ activeSession: null });
    const created = makeSession({ id: 's9', name: 'Clone of November', copiedFromId: 's2' });
    server.on('POST', '/api/count-sessions', { session: created });
    server.on('GET', '/api/count-sessions/s9', { session: created });
    const user = userEvent.setup();
    renderSessions();

    await user.click(await screen.findByRole('button', { name: 'New session' }));
    const dialog = await screen.findByRole('dialog', { name: 'New session' });
    await user.selectOptions(within(dialog).getByLabelText('Start from…'), screen.getByRole('option', { name: /November count/ }));
    expect(within(dialog).getByText(/copied with quantity 0/)).toBeTruthy();
    const name = within(dialog).getByLabelText('Session name');
    await user.clear(name);
    await user.type(name, 'Clone of November');
    await user.click(within(dialog).getByRole('button', { name: 'Start the session' }));

    await waitFor(() => expect(server.to('POST', '/api/count-sessions')).toHaveLength(1));
    expect(server.last('POST', '/api/count-sessions')?.body).toMatchObject({ name: 'Clone of November', copyFromSessionId: 's2' });
    expect(await screen.findByText('Cloned from "November count"')).toBeTruthy();
  });

  it('cannot start a session while another is active, and says which', async () => {
    const server = sessionsServer();
    const user = userEvent.setup();
    renderSessions();
    await user.click(await screen.findByRole('button', { name: 'New session' }));
    const dialog = await screen.findByRole('dialog', { name: 'New session' });
    expect(await within(dialog).findByText(/There is already an active session: "December count"/)).toBeTruthy();
    expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Start the session' }).disabled).toBe(true);
    expect(server.to('POST', '/api/count-sessions')).toHaveLength(0);
  });

  it('shows the server refusal when another device started a session meanwhile', async () => {
    const server = sessionsServer({ activeSession: null });
    server.on('POST', '/api/count-sessions', apiError(409, 'ACTIVE_SESSION_EXISTS', 'exists'));
    const user = userEvent.setup();
    renderSessions();
    await user.click(await screen.findByRole('button', { name: 'New session' }));
    const dialog = await screen.findByRole('dialog', { name: 'New session' });
    await user.click(within(dialog).getByRole('button', { name: 'Start the session' }));
    expect(await within(dialog).findByText('There is already an active session. Complete it first.')).toBeTruthy();
  });

  it('handles a 403 from the server gracefully (the account lost its administrator role)', async () => {
    const server = sessionsServer({ activeSession: null });
    server.on('POST', '/api/count-sessions', apiError(403, 'FORBIDDEN', 'admins only'));
    const user = userEvent.setup();
    renderSessions();
    await user.click(await screen.findByRole('button', { name: 'New session' }));
    const dialog = await screen.findByRole('dialog', { name: 'New session' });
    await user.click(within(dialog).getByRole('button', { name: 'Start the session' }));
    expect(await within(dialog).findByText('You are not allowed to do this.')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'New session' })).toBeTruthy(); // the sheet stays open, nothing is lost
  });

  it('requires a name', async () => {
    const server = sessionsServer({ activeSession: null });
    const user = userEvent.setup();
    renderSessions();
    await user.click(await screen.findByRole('button', { name: 'New session' }));
    const dialog = await screen.findByRole('dialog', { name: 'New session' });
    await user.clear(within(dialog).getByLabelText('Session name'));
    await user.click(within(dialog).getByRole('button', { name: 'Start the session' }));
    expect(await within(dialog).findByText('Enter a name (up to 120 characters).')).toBeTruthy();
    expect(server.to('POST', '/api/count-sessions')).toHaveLength(0);
  });
});

describe('session detail', () => {
  it('completes the active session after a confirmation, with an optional reason, and turns read-only', async () => {
    const server = sessionsServer();
    server.on('POST', '/api/count-sessions/s1/complete', () => {
      const done: CountSessionDto = { ...active, status: 'COMPLETED', endedAt: '2026-12-07T20:00:00.000Z' };
      // The server's state changes: later reads (the page refetches after a status change) see the completed session.
      server.on('GET', '/api/count-sessions/s1', { session: done });
      server.on('GET', '/api/count-sessions/active', { session: null });
      return { session: done };
    });
    const user = userEvent.setup();
    renderSessions('/sessions/s1');

    await user.click(await screen.findByRole('button', { name: 'Complete the session' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/will be completed and become read-only/)).toBeTruthy();
    expect(server.to('POST', '/api/count-sessions/s1/complete')).toHaveLength(0); // nothing happens before the confirmation
    await user.type(within(dialog).getByLabelText('Reason (optional)'), 'Done for tonight');
    await user.click(within(dialog).getByRole('button', { name: 'Complete the session' }));

    await waitFor(() => expect(server.to('POST', '/api/count-sessions/s1/complete')).toHaveLength(1));
    expect(server.last('POST', '/api/count-sessions/s1/complete')?.body).toMatchObject({ reason: 'Done for tonight' });
    expect(await screen.findByText(/This session is completed, so it is read-only/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Complete the session' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeTruthy();
  });

  it('shows the server refusal when reopening a session while another one is active', async () => {
    const server = sessionsServer({ activeSession: null });
    server.on('POST', '/api/count-sessions/s2/reopen', apiError(409, 'ACTIVE_SESSION_EXISTS', 'exists'));
    const user = userEvent.setup();
    renderSessions('/sessions/s2');
    await user.click(await screen.findByRole('button', { name: 'Reopen' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Reopen' }));
    expect(await within(dialog).findByText('There is already an active session. Complete it first.')).toBeTruthy();
    expect(server.to('POST', '/api/count-sessions/s2/reopen')).toHaveLength(1);
  });

  it('turns Reopen off and says why while another session is active', async () => {
    sessionsServer(); // December count is ACTIVE
    renderSessions('/sessions/s2');
    const reopen = await screen.findByRole('button', { name: 'Reopen' });
    expect((reopen as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByText(/It cannot be reopened because "December count" is active/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the active session' }).getAttribute('href')).toBe('/sessions/s1');
  });

  it('archives a completed session only after a confirmation', async () => {
    const server = sessionsServer({ activeSession: null });
    server.on('POST', '/api/count-sessions/s2/archive', () => {
      const done: CountSessionDto = { ...completed, status: 'ARCHIVED' };
      server.on('GET', '/api/count-sessions/s2', { session: done });
      return { session: done };
    });
    const user = userEvent.setup();
    renderSessions('/sessions/s2');
    await user.click(await screen.findByRole('button', { name: 'Archive' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/cannot be reopened/)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Archive' }));
    await waitFor(() => expect(server.to('POST', '/api/count-sessions/s2/archive')).toHaveLength(1));
    expect(await screen.findByText('This session is archived and read-only.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
  });

  it('adds the status the session really has to a wrong-state refusal', async () => {
    const server = sessionsServer();
    server.on('POST', '/api/count-sessions/s1/complete', apiError(409, 'CONFLICT', 'wrong state', { status: 'COMPLETED' }));
    const user = userEvent.setup();
    renderSessions('/sessions/s1');
    await user.click(await screen.findByRole('button', { name: 'Complete the session' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Complete the session' }));
    expect(await within(dialog).findByText(/The action conflicts with the current state\. The session's current status: Completed\./)).toBeTruthy();
  });

  it('lists the products of a past session read-only (no counting buttons) and links to the Excel page', async () => {
    const server = sessionsServer({ activeSession: null });
    renderSessions('/sessions/s2');
    expect(await screen.findByRole('heading', { name: 'November count', level: 1 })).toBeTruthy();
    expect(await screen.findByText('Beer 330ml')).toBeTruthy();
    expect(server.last('GET', '/api/products')?.query.get('countSessionId')).toBe('s2');
    expect(screen.queryByRole('button', { name: /Update quantity of/ })).toBeNull();
    expect(screen.getByText(/This session is completed, so it is read-only/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Printable count book' }).getAttribute('href')).toBe('/excel?tab=notebook&session=s2');
    expect(screen.getByText(/Started by Dana Levi/)).toBeTruthy();
  });

  it('lets people count in the active session', async () => {
    sessionsServer();
    renderSessions('/sessions/s1');
    expect(await screen.findByRole('button', { name: 'Update quantity of Beer 330ml' })).toBeTruthy();
  });

  it('says the session was not found', async () => {
    const server = sessionsServer();
    server.on('GET', '/api/count-sessions/s404', apiError(404, 'NOT_FOUND', 'missing'));
    renderSessions('/sessions/s404');
    expect(await screen.findByText('Session not found')).toBeTruthy();
  });
});
