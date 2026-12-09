import { screen, waitFor, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatILS } from '@stockcounter/shared';
import type { AuditEventDto } from '@stockcounter/shared';
import ActivityPage from '../src/features/activity/ActivityPage';
import i18n from '../src/i18n';
import { currentSocket, resetSockets, sockets } from './helpers/fake-socket';
import { makeEvent, makeSession, page, toActivity } from './helpers/factories';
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

const qtyAdd = makeEvent();
const priceChange = makeEvent({
  id: 'e2',
  operationId: 'op2',
  action: 'PRICE_CHANGE',
  createdAt: '2026-12-07T08:20:00.000Z',
  qtyBefore: null,
  qtyDelta: null,
  qtyAfter: null,
  priceBeforeAgorot: 490,
  priceAfterAgorot: 520,
  reason: 'Supplier raised the price',
});
const rename = makeEvent({
  id: 'e3',
  operationId: 'op3',
  action: 'PRODUCT_NAME_CHANGE',
  createdAt: '2026-12-07T08:25:00.000Z',
  userId: 'u2',
  username: 'avi',
  displayName: 'Avi Cohen',
  prevValue: { name: 'Beer 330ml' },
  newValue: { name: 'Lager 330ml' },
  qtyBefore: null,
  qtyDelta: null,
  qtyAfter: null,
});
const scan = makeEvent({
  id: 'e4',
  operationId: 'op4',
  action: 'BARCODE_SCAN',
  method: 'CAMERA',
  createdAt: '2026-12-07T08:10:00.000Z',
  qtyBefore: null,
  qtyDelta: null,
  qtyAfter: null,
  unitsPerScan: null,
});

function activityServer(events: AuditEventDto[] = [qtyAdd, priceChange, rename, scan], total = events.length): FakeServer {
  const server = serverFor('ADMIN');
  server.on('GET', '/api/count-sessions/active', { session: makeSession() });
  server.on('GET', '/api/users', {
    users: [
      { id: 'u1', username: 'dana', displayName: 'Dana Levi', role: 'ADMIN', isActive: true, locale: 'en', theme: 'light', createdAt: '2026-12-01T08:00:00.000Z', lastLoginAt: null },
      { id: 'u2', username: 'avi', displayName: 'Avi Cohen', role: 'ADMIN', isActive: true, locale: 'en', theme: 'light', createdAt: '2026-12-01T08:00:00.000Z', lastLoginAt: null },
    ],
  });
  server.on('GET', '/api/audit', () => page(events, { total, pageSize: 30 }));
  server.on('GET', '/api/audit/e1', { event: qtyAdd, related: [priceChange] });
  server.on('GET', '/api/audit/e2', { event: priceChange, related: [qtyAdd] });
  return server;
}

function renderActivity(route = '/activity') {
  return renderLive(<ActivityPage />, { route, path: '/activity/*' });
}

function table() {
  return within(screen.getByRole('table'));
}

describe('activity log table', () => {
  it('shows Time, User, Action, Product, Previous and New with what changed', async () => {
    activityServer();
    renderActivity();
    await screen.findByRole('table');
    for (const name of ['Time', 'User', 'Action', 'Product', 'Previous', 'New']) {
      expect(table().getByRole('columnheader', { name })).toBeTruthy();
    }
    const rows = table().getAllByRole('row');
    expect(rows).toHaveLength(5); // header + 4 events

    const qtyRow = rows[1];
    expect(qtyRow).toBeTruthy();
    const qty = within(qtyRow as HTMLElement);
    expect(qty.getByText('Dana Levi')).toBeTruthy();
    expect(qty.getByText('Quantity added')).toBeTruthy();
    expect(qty.getByText('Beer 330ml')).toBeTruthy();
    expect(qty.getByText('10')).toBeTruthy(); // previous
    expect(qty.getByText('15')).toBeTruthy(); // new
    expect(qty.getByText('(+5)')).toBeTruthy();

    const price = within(rows[2] as HTMLElement);
    expect(price.getByText(formatILS(490, 'en'))).toBeTruthy();
    expect(price.getByText(formatILS(520, 'en'))).toBeTruthy();

    const name = within(rows[3] as HTMLElement);
    expect(name.getByText('Avi Cohen')).toBeTruthy();
    expect(name.getByText('Lager 330ml')).toBeTruthy();
    expect(screen.getByText('4 events')).toBeTruthy();
  });

  it('starts with today in the business timezone and switches presets', async () => {
    const server = activityServer();
    const user = userEvent.setup();
    renderActivity();
    await screen.findByRole('table');
    const first = server.last('GET', '/api/audit');
    expect(first?.query.get('from')).toMatch(/Z$/);
    expect(first?.query.get('to')).toBeNull(); // today runs up to now
    expect(first?.query.get('order')).toBe('desc');
    expect(screen.getByRole('button', { name: 'Today' }).getAttribute('aria-pressed')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Yesterday' }));
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('to')).not.toBeNull());
    const yesterday = server.last('GET', '/api/audit');
    expect(new Date(yesterday?.query.get('to') ?? '').getTime()).toBeGreaterThan(new Date(yesterday?.query.get('from') ?? '').getTime());
    // exactly one day: from 00:00 to 23:59:59.999 (the next midnight is `to` + 1 ms)
    expect(new Date(yesterday?.query.get('to') ?? '').getTime() + 1 - new Date(yesterday?.query.get('from') ?? '').getTime()).toBe(24 * 3600 * 1000);

    await user.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => {
      const call = server.last('GET', '/api/audit');
      expect(call?.query.get('to')).toBeNull();
      const days = (Date.now() - new Date(call?.query.get('from') ?? '').getTime()) / (24 * 3600 * 1000);
      expect(days).toBeGreaterThan(6);
      expect(days).toBeLessThan(8);
    });

    await user.click(screen.getByRole('button', { name: 'Last 30 days' }));
    await waitFor(() => {
      const days = (Date.now() - new Date(server.last('GET', '/api/audit')?.query.get('from') ?? '').getTime()) / (24 * 3600 * 1000);
      expect(days).toBeGreaterThan(29);
      expect(days).toBeLessThan(31);
    });
  });

  it('takes a custom range as whole days (the last day included)', async () => {
    const server = activityServer();
    const user = userEvent.setup();
    renderActivity();
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: 'Custom range' }));
    const from = screen.getByLabelText('From date');
    const to = screen.getByLabelText('To date');
    await user.type(from, '2026-12-01');
    await user.type(to, '2026-12-03');
    await waitFor(() => {
      const call = server.last('GET', '/api/audit');
      expect(call?.query.get('from')).toBe('2026-11-30T22:00:00.000Z'); // 00:00 on Dec 1 in Jerusalem (UTC+2)
      expect(call?.query.get('to')).toBe('2026-12-03T21:59:59.999Z'); // 23:59:59.999 on Dec 3
    });
  });

  it('warns about a reversed custom range', async () => {
    activityServer();
    const user = userEvent.setup();
    renderActivity();
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: 'Custom range' }));
    await user.type(screen.getByLabelText('From date'), '2026-12-05');
    await user.type(screen.getByLabelText('To date'), '2026-12-01');
    expect(await screen.findByText('The start date is after the end date.')).toBeTruthy();
  });

  it('filters by user, by action (one action or a whole category), barcode and free text', async () => {
    const server = activityServer();
    const user = userEvent.setup();
    renderActivity();
    await screen.findByRole('table');

    await user.selectOptions(screen.getByLabelText('User'), await screen.findByRole('option', { name: 'Avi Cohen (avi)' }));
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('userId')).toBe('u2'));

    await user.selectOptions(screen.getByLabelText('Action'), screen.getByRole('option', { name: 'All "Quantities" actions' }));
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('action')).toBe('QTY_ADD,QTY_REMOVE,QTY_SET,QTY_CORRECTION'));

    await user.selectOptions(screen.getByLabelText('Action'), screen.getByRole('option', { name: 'Price changed' }));
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('action')).toBe('PRICE_CHANGE'));

    await user.type(screen.getByLabelText('Barcode (exact)'), '7290000000035');
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('barcode')).toBe('7290000000035'));

    await user.type(screen.getByLabelText('Free text search'), 'supplier');
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('q')).toBe('supplier'));
    const last = server.last('GET', '/api/audit');
    expect(last?.query.get('userId')).toBe('u2'); // filters combine
    expect(last?.query.get('page')).toBe('1');

    await user.click(screen.getByRole('button', { name: 'Reset the filters' }));
    await waitFor(() => {
      const call = server.last('GET', '/api/audit');
      expect(call?.query.get('userId')).toBeNull();
      expect(call?.query.get('q')).toBeNull();
      expect(call?.query.get('barcode')).toBeNull();
    });
    expect(screen.getByLabelText<HTMLInputElement>('Free text search').value).toBe('');
  });

  it('pages through the results and goes back to page 1 when a filter changes', async () => {
    const server = activityServer([qtyAdd], 75);
    const user = userEvent.setup();
    renderActivity();
    expect(await screen.findByText('Page 1 of 3 · 75 results')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('page')).toBe('2'));
    expect(await screen.findByText('Page 2 of 3 · 75 results')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Yesterday' }));
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('page')).toBe('1'));
  });

  it('shows an empty state, and an error with a retry', async () => {
    const server = activityServer([]);
    renderActivity();
    expect(await screen.findByText('No events in this range')).toBeTruthy();

    server.on('GET', '/api/audit', apiError(500, 'INTERNAL', 'boom'));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Yesterday' }));
    expect(await screen.findByText('Could not load the data')).toBeTruthy();
    server.on('GET', '/api/audit', () => page([qtyAdd]));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table')).toBeTruthy();
  });

  it('shows a clear "not allowed" message (not a retry) when the server answers 403', async () => {
    const server = activityServer();
    server.on('GET', '/api/audit', apiError(403, 'FORBIDDEN', 'admins only'));
    renderActivity();
    expect(await screen.findByText('You are not allowed to see this')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('is for administrators only', async () => {
    const server = serverFor('COUNTER');
    renderActivity();
    expect(await screen.findByRole('heading', { name: 'Not allowed' })).toBeTruthy();
    expect(server.to('GET', '/api/audit')).toHaveLength(0);
  });
});

describe('activity detail drawer', () => {
  it('shows every field of an event: quantities, price, reason, device, session and the other rows of the same operation', async () => {
    const server = activityServer();
    server.on('GET', '/api/count-sessions/s1', { session: makeSession() });
    server.on('GET', '/api/audit/e1', {
      event: { ...qtyAdd, reason: 'Recount after delivery', unitsPerScan: 6, prevValue: { quantity: 10 }, newValue: { quantity: 15 } },
      related: [priceChange],
    });
    const user = userEvent.setup();
    renderActivity();
    await screen.findByRole('table');
    await user.click(within(screen.getByRole('table')).getAllByRole('button', { name: /Event details: Quantity added/ })[0] as HTMLElement);

    const drawer = await screen.findByRole('dialog', { name: 'Event details' });
    await waitFor(() => expect(server.to('GET', '/api/audit/e1')).toHaveLength(1));
    const d = within(drawer);
    expect(await d.findByText('Recount after delivery')).toBeTruthy();
    expect(d.getByText('Dana Levi')).toBeTruthy();
    expect(d.getByText('(dana)')).toBeTruthy();
    expect(d.getByText('Quantity before')).toBeTruthy();
    expect(d.getByText('Quantity change')).toBeTruthy();
    expect(d.getByText('+5')).toBeTruthy();
    expect(d.getByText('Quantity after')).toBeTruthy();
    expect(d.getByText('×6')).toBeTruthy(); // units per scan
    expect(d.getByText('7290000000035')).toBeTruthy();
    expect(d.getByText('device-123456')).toBeTruthy();
    expect(d.getByText('192.168.1.20')).toBeTruthy();
    expect(d.getByText('op1')).toBeTruthy();
    expect(d.getByRole('link', { name: 'Beer 330ml' }).getAttribute('href')).toBe('/products/p1');
    expect(await d.findByRole('link', { name: 'December count' })).toBeTruthy(); // the session, by name
    expect(d.getByText('Manual')).toBeTruthy(); // the method of this event

    // The other row of the same operation can be opened.
    expect(d.getByText('Other rows of the same operation (1)')).toBeTruthy();
    await user.click(d.getByRole('button', { name: /Price changed/ }));
    await waitFor(() => expect(server.to('GET', '/api/audit/e2')).toHaveLength(1));
    expect(await screen.findByText('Supplier raised the price')).toBeTruthy();
    expect(within(screen.getByRole('dialog')).getByText(formatILS(490, 'en'))).toBeTruthy(); // price before
    expect(within(screen.getByRole('dialog')).getByText(formatILS(520, 'en'))).toBeTruthy(); // price after
  });

  it('opens straight from a link (?event=…) and closes back to the plain list', async () => {
    activityServer();
    const user = userEvent.setup();
    const { location } = renderActivity('/activity?event=e1');
    expect(await screen.findByRole('dialog', { name: 'Event details' })).toBeTruthy();
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(location()).toBe('/activity');
  });
});

describe('live events', () => {
  it('puts a new event at the top of page 1 when it matches the filters, and ignores one that does not', async () => {
    const server = activityServer();
    const user = userEvent.setup();
    renderActivity();
    await screen.findByRole('table');
    const socket = currentSocket();

    act(() => {
      socket.trigger('activity:new', {
        countSessionId: 's1',
        event: toActivity(makeEvent({ id: 'e99', productName: 'Milk 3%', barcode: '7290000000099', createdAt: new Date().toISOString(), qtyBefore: 3, qtyAfter: 4, qtyDelta: 1 })),
      });
    });
    const rows = table().getAllByRole('row');
    expect(rows).toHaveLength(6); // header + 4 + the new one
    expect(within(rows[1] as HTMLElement).getByText('Milk 3%')).toBeTruthy(); // newest first
    expect(screen.getByText('5 events')).toBeTruthy();

    // With a user filter, someone else's event is not shown.
    await user.selectOptions(screen.getByLabelText('User'), await screen.findByRole('option', { name: 'Avi Cohen (avi)' }));
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('userId')).toBe('u2'));
    await screen.findByText('4 events');
    act(() => {
      socket.trigger('activity:new', {
        countSessionId: 's1',
        event: toActivity(makeEvent({ id: 'e100', productName: 'Tahini', createdAt: new Date().toISOString() })),
      });
    });
    expect(screen.queryByText('Tahini')).toBeNull();
    act(() => {
      socket.trigger('activity:new', {
        countSessionId: 's1',
        event: toActivity(makeEvent({ id: 'e101', userId: 'u2', username: 'avi', displayName: 'Avi Cohen', productName: 'Honey', createdAt: new Date().toISOString() })),
      });
    });
    expect(within(screen.getByRole('table')).getByText('Honey')).toBeTruthy();
  });

  it('does not prepend while the user is on another page', async () => {
    const server = activityServer([qtyAdd], 75);
    const user = userEvent.setup();
    renderActivity();
    await screen.findByText('Page 1 of 3 · 75 results');
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(server.last('GET', '/api/audit')?.query.get('page')).toBe('2'));
    await screen.findByText('Page 2 of 3 · 75 results');
    act(() => {
      currentSocket().trigger('activity:new', {
        countSessionId: 's1',
        event: toActivity(makeEvent({ id: 'e200', productName: 'Olive oil', createdAt: new Date().toISOString() })),
      });
    });
    expect(screen.queryByText('Olive oil')).toBeNull();
  });

  it('listens on the one app-wide socket instead of opening its own, and the socket closes with the app', async () => {
    activityServer();
    const { unmount } = renderActivity();
    await screen.findByRole('table');
    expect(sockets).toHaveLength(1); // the app-wide client only: the screen opens no connection of its own
    const socket = currentSocket();
    unmount();
    expect(socket.disconnect).toHaveBeenCalled();
  });
});
