import { screen, waitFor, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CountSessionDto } from '@stockcounter/shared';
import ActivityPage from '../src/features/activity/ActivityPage';
import DashboardPage from '../src/features/dashboard/DashboardPage';
import ProductsPage from '../src/features/products/ProductsPage';
import SessionsPage from '../src/features/sessions/SessionsPage';
import i18n from '../src/i18n';
import { currentSocket, resetSockets } from './helpers/fake-socket';
import { makeEvent, makeProduct, makeSession, page, toActivity } from './helpers/factories';
import { apiError, renderLive, serverFor } from './helpers/harness';
import type { FakeServer } from './helpers/harness';

vi.mock('socket.io-client', async () => {
  const fake = await import('./helpers/fake-socket');
  return { io: fake.fakeIo };
});

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

beforeEach(() => {
  resetSockets();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** What a worker (role COUNTER) may do: scan, count, create products, edit names and prices, look at sessions. */
const active = makeSession();
const completed = makeSession({
  id: 's2',
  name: 'November count',
  status: 'COMPLETED',
  endedAt: '2026-11-30T20:00:00.000Z',
  totals: { productCount: 40, unitCount: 1200, valueAgorot: 1234500 },
});
const mine = [
  makeEvent({ id: 'm1', createdAt: '2026-12-07T09:30:00.000Z', productName: 'Beer 330ml' }),
  makeEvent({ id: 'm2', createdAt: '2026-12-07T09:00:00.000Z', action: 'BARCODE_SCAN', productName: 'Milk 3%', qtyBefore: null, qtyDelta: null, qtyAfter: null }),
];

function workerServer(activeSession: CountSessionDto | null = active): FakeServer {
  const server = serverFor('COUNTER');
  server.on('GET', '/api/count-sessions/active', { session: activeSession });
  server.on('GET', '/api/count-sessions', page([active, completed], { pageSize: 20 }));
  server.on('GET', '/api/count-sessions/s1', { session: active });
  server.on('GET', '/api/count-sessions/s2', { session: completed });
  server.on('GET', '/api/products', page([makeProduct()]));
  server.on('GET', '/api/products/p1', { product: makeProduct() });
  server.on('GET', '/api/audit/mine', { items: mine.map(toActivity) });
  // The full audit API is admin-only.
  server.on('GET', '/api/audit', apiError(403, 'FORBIDDEN', 'admins only'));
  return server;
}

describe('a worker in the sessions screens', () => {
  const renderSessions = (route: string) => renderLive(<SessionsPage />, { route, path: '/sessions/*' });

  it('can look at the sessions but cannot start one, and is told why', async () => {
    workerServer();
    renderSessions('/sessions');
    expect(await screen.findByText('December count')).toBeTruthy();
    expect(screen.getByText('November count')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New session' })).toBeNull();
    expect(screen.getByText(/Only administrators can start, complete, reopen or archive sessions/)).toBeTruthy();
  });

  it('does not open the create sheet from a ?new=1 link', async () => {
    workerServer();
    renderSessions('/sessions?new=1');
    expect(await screen.findByText('December count')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('has no complete, clone or Excel action on the active session, but can still count in it', async () => {
    workerServer();
    renderSessions('/sessions/s1');
    expect(await screen.findByRole('heading', { name: 'December count', level: 1 })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Update quantity of Beer 330ml' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Complete the session' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New session based on this one' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Printable count book' })).toBeNull();
    expect(screen.getByText(/Only administrators can start, complete, reopen or archive sessions/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the products' })).toBeTruthy();
  });

  it('has no reopen or archive action on a completed session', async () => {
    workerServer();
    renderSessions('/sessions/s2');
    expect(await screen.findByRole('heading', { name: 'November count', level: 1 })).toBeTruthy();
    expect(screen.getByText(/This session is completed, so it is read-only/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reopen' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Update quantity of/ })).toBeNull();
  });
});

describe('a worker on the dashboard', () => {
  it('sees "My recent actions" from /api/audit/mine (newest first, limit 20) next to the live feed', async () => {
    const server = workerServer();
    renderLive(<DashboardPage />);
    const card = await screen.findByRole('region', { name: 'My recent actions' });
    expect(await within(card).findByText('Beer 330ml')).toBeTruthy();
    expect(within(card).getByText('Milk 3%')).toBeTruthy();
    expect(within(card).getAllByRole('listitem')[0]?.textContent).toContain('Beer 330ml'); // the order the server sent
    expect(server.last('GET', '/api/audit/mine')?.query.get('limit')).toBe('20');
    expect(within(card).queryByRole('link')).toBeNull(); // the activity log is admin-only: nothing to open
    // The admin-only numbers and history are not requested.
    expect(screen.queryByRole('region', { name: 'Your activity today' })).toBeNull();
    expect(server.to('GET', '/api/audit')).toHaveLength(0);
    expect(screen.getByRole('region', { name: /Recent activity/ })).toBeTruthy();
  });

  it("puts the worker's own new action on top, and ignores other people's", async () => {
    workerServer();
    renderLive(<DashboardPage />);
    const card = await screen.findByRole('region', { name: 'My recent actions' });
    await within(card).findByText('Beer 330ml');

    act(() => {
      currentSocket().trigger('activity:new', {
        countSessionId: 's1',
        event: toActivity(makeEvent({ id: 'm3', createdAt: '2026-12-07T10:00:00.000Z', productName: 'Olive oil' })),
      });
      currentSocket().trigger('activity:new', {
        countSessionId: 's1',
        event: toActivity(makeEvent({ id: 'x1', userId: 'u9', username: 'avi', displayName: 'Avi Cohen', createdAt: '2026-12-07T10:01:00.000Z', productName: 'Honey' })),
      });
    });
    expect(within(card).getAllByRole('listitem')[0]?.textContent).toContain('Olive oil');
    expect(within(card).queryByText('Honey')).toBeNull(); // someone else's action is not "mine" (it is in the live feed)
    expect(within(screen.getByRole('region', { name: /Recent activity/ })).getByText('Honey')).toBeTruthy();
  });

  it('hides the card while the server has no such endpoint yet (404), and the rest of the dashboard still works', async () => {
    const server = workerServer();
    server.on('GET', '/api/audit/mine', apiError(404, 'NOT_FOUND', 'no route'));
    renderLive(<DashboardPage />);
    expect(await screen.findByRole('heading', { name: 'December count', level: 2 })).toBeTruthy();
    await waitFor(() => expect(server.to('GET', '/api/audit/mine').length).toBeGreaterThan(0));
    expect(screen.queryByRole('region', { name: 'My recent actions' })).toBeNull();
    expect(screen.getByRole('region', { name: /Recent activity/ })).toBeTruthy();
  });

  it('says there is nothing yet when the worker has not done anything', async () => {
    const server = workerServer();
    server.on('GET', '/api/audit/mine', { items: [] });
    renderLive(<DashboardPage />);
    const card = await screen.findByRole('region', { name: 'My recent actions' });
    expect(await within(card).findByText('You have not done anything yet')).toBeTruthy();
  });

  it('shows a worker a hint instead of a start button when no session is active', async () => {
    workerServer(null);
    renderLive(<DashboardPage />);
    expect(await screen.findByText('No active session')).toBeTruthy();
    expect(screen.getByText('Ask an administrator to start a session so you can begin counting.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Start a session' })).toBeNull();
    expect(screen.getByRole('link', { name: 'All sessions' }).getAttribute('href')).toBe('/sessions');
  });

  it('also shows "My recent actions" to an administrator', async () => {
    const server = serverFor('ADMIN');
    server.on('GET', '/api/count-sessions/active', { session: active });
    server.on('GET', '/api/audit/mine', { items: mine.map(toActivity) });
    server.on('GET', '/api/audit', page([]));
    renderLive(<DashboardPage />);
    const card = await screen.findByRole('region', { name: 'My recent actions' });
    expect(await within(card).findByText('Beer 330ml')).toBeTruthy();
    expect(within(card).getAllByRole('link')[0]?.getAttribute('href')).toBe('/activity?event=m1');
  });
});

describe('a worker with products', () => {
  const renderProducts = (route: string) => renderLive(<ProductsPage />, { route, path: '/products/*' });

  it('can count, create and edit names and prices, and sees no audit history', async () => {
    const server = workerServer();
    const user = userEvent.setup();
    renderProducts('/products');
    expect(await screen.findByRole('button', { name: 'Update quantity of Beer 330ml' })).toBeTruthy(); // counting
    expect(screen.getByRole('button', { name: 'New product' })).toBeTruthy(); // creating

    await user.click(screen.getByRole('link', { name: /Beer 330ml/ })); // the card's link also names the barcode
    expect(await screen.findByRole('button', { name: 'Edit name and price' })).toBeTruthy(); // editing
    expect(screen.getByRole('button', { name: 'Add, set or correct the quantity' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Link a pack' })).toBeNull(); // pack linking is gone from the UI
    expect(screen.queryByText('Product history')).toBeNull(); // the audit API is admin-only
    expect(server.to('GET', '/api/audit')).toHaveLength(0);
  });

  it('saves an edited name for a worker', async () => {
    const server = workerServer();
    server.on('PATCH', '/api/products/p1', () => ({ product: makeProduct({ name: 'Lager 330ml', version: 4 }) }));
    const user = userEvent.setup();
    renderProducts('/products/p1');
    await user.click(await screen.findByRole('button', { name: 'Edit name and price' }));
    const name = await screen.findByLabelText('Product name');
    await user.clear(name);
    await user.type(name, 'Lager 330ml');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.to('PATCH', '/api/products/p1')).toHaveLength(1));
    expect(server.last('PATCH', '/api/products/p1')?.body).toMatchObject({ name: 'Lager 330ml', expectedVersion: 3 });
  });

  it('creates a product', async () => {
    const server = workerServer();
    server.on('POST', '/api/products', () => ({ product: makeProduct({ id: 'pNew', name: 'Tahini' }) }));
    server.on('GET', '/api/products/pNew', { product: makeProduct({ id: 'pNew', name: 'Tahini' }) });
    const user = userEvent.setup();
    renderProducts('/products/new');
    await user.type(await screen.findByLabelText('Barcode'), '7290000000123');
    await user.type(screen.getByLabelText('Product name'), 'Tahini');
    await user.type(screen.getByLabelText('Price per unit (₪)'), '12.50');
    await user.click(screen.getByRole('button', { name: /^1\/1/ }));
    await user.click(screen.getByRole('button', { name: 'Save product' }));
    await waitFor(() => expect(server.to('POST', '/api/products')).toHaveLength(1));
  });

  it('is told to ask an administrator when there is no active session (no start button)', async () => {
    workerServer(null);
    renderProducts('/products');
    expect(await screen.findByText('No active session')).toBeTruthy();
    expect(screen.getByText('Ask an administrator to start a session so counting can begin.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Start a session' })).toBeNull();
  });
});

describe('a worker and the activity log', () => {
  it('cannot open the full log, and the audit API is not called', async () => {
    const server = workerServer();
    renderLive(<ActivityPage />, { route: '/activity', path: '/activity/*' });
    expect(await screen.findByRole('heading', { name: 'Not allowed' })).toBeTruthy();
    expect(server.to('GET', '/api/audit')).toHaveLength(0);
  });
});
