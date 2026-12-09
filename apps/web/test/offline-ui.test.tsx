import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserDto } from '@stockcounter/shared';
import { useActiveSession } from '../src/api/sessions';
import { useAuth } from '../src/features/auth/AuthContext';
import ScannerPage from '../src/features/scanner/ScannerPage';
import i18n from '../src/i18n';
import { OfflineEngine } from '../src/offline/engine';
import { ConnectionBadge } from '../src/offline/ConnectionBadge';
import { OfflineEngineContext } from '../src/offline/OfflineProvider';
import { createMemoryStore } from '../src/offline/store';
import { FakeServer, apiError, makeProduct } from './helpers/fake-offline-server';

vi.mock('../src/api/sessions', () => ({ useActiveSession: vi.fn() }));
vi.mock('../src/features/scanner/useScanLoop', () => ({ useScanLoop: vi.fn() }));
vi.mock('../src/features/auth/AuthContext', () => ({ useAuth: vi.fn() }));

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

const UNIT = '5901234123457';
const UNKNOWN = '4006381333931';

function setRole(role: 'ADMIN' | 'WORKER'): void {
  vi.mocked(useAuth).mockReturnValue({
    status: 'authenticated',
    user: { id: 'u1', role } as UserDto,
    login: vi.fn(),
    logout: vi.fn(),
    savePreferences: vi.fn(),
  });
}

describe('offline UI', () => {
  let server: FakeServer;
  let engine: OfflineEngine;
  const engines: OfflineEngine[] = [];

  const beer = () => makeProduct({ id: '1', name: 'Beer 330ml', quantity: 12, valueAgorot: 6000, primaryBarcode: UNIT, barcodes: [{ id: 'b1', barcode: UNIT, unitsPerScan: 1, label: null }] });

  beforeEach(async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true }); // plain http: the manual entry form is on the page
    vi.mocked(useActiveSession).mockReturnValue({ data: { id: 'sess-1', name: 'Count' }, isPending: false } as ReturnType<typeof useActiveSession>);
    setRole('WORKER');
    server = new FakeServer([beer()]);
    engine = new OfflineEngine({ store: createMemoryStore(), api: server.api, userId: 'u1' });
    engines.push(engine);
    await engine.start();
    await engine.refreshCache();
  });
  afterEach(async () => {
    for (const e of engines.splice(0)) {
      e.dispose();
      await e.idle();
    }
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    vi.restoreAllMocks();
    await i18n.changeLanguage('en');
  });

  const goOffline = (): void => {
    server.down = true;
    act(() => engine.reportReachable(false));
  };

  function renderPage(ui: ReactElement) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <OfflineEngineContext.Provider value={engine}>
          <MemoryRouter>{ui}</MemoryRouter>
        </OfflineEngineContext.Provider>
      </QueryClientProvider>,
    );
  }
  const lookUp = async (barcode: string): Promise<void> => {
    await userEvent.type(screen.getByLabelText('Barcode'), barcode);
    await userEvent.click(screen.getByRole('button', { name: 'Look up' }));
  };

  describe('the scanner without a connection', () => {
    it('shows the banner, finds the product in the phone copy, +1 is kept (not sent) with its countedAt, and the flash says it waits', async () => {
      renderPage(<ScannerPage />);
      goOffline();
      expect(await screen.findByTestId('scanner-offline-banner')).toBeTruthy();

      await lookUp(UNIT);
      const panel = await screen.findByTestId('quick-panel');
      expect(within(panel).getByTestId('offline-banner')).toBeTruthy();
      await userEvent.click(screen.getByTestId('quick-plus-one'));

      expect((await screen.findByTestId('add-flash')).textContent).toContain('+1 · Beer 330ml · total 13 (waiting to send)');
      expect(server.requests).toHaveLength(0); // nothing reached the server
      const [op] = engine.getSnapshot().ops;
      expect(op).toMatchObject({ kind: 'QTY', delta: 1, productId: '1', state: 'pending' });
      expect(typeof op?.countedAt).toBe('string');
      expect(engine.getSnapshot().waitingCount).toBe(1);
    });

    it('the next scan of the same product shows the optimistic total, marked as waiting', async () => {
      renderPage(<ScannerPage />);
      goOffline();
      await lookUp(UNIT);
      await userEvent.click(await screen.findByTestId('quick-plus-one'));
      await screen.findByTestId('add-flash');
      await waitFor(() => expect(screen.queryByTestId('quick-panel')).toBeNull());

      await userEvent.type(screen.getByLabelText('Barcode'), UNIT);
      await userEvent.click(screen.getByRole('button', { name: 'Look up' }));
      await screen.findByTestId('quick-panel');
      const dialog = screen.getByRole('dialog', { name: 'Beer 330ml' });
      expect(within(dialog).getByText('13')).toBeTruthy(); // 12 on the server + 1 waiting
      expect(within(dialog).getByTestId('pending-marker').textContent).toContain('+1');
    });

    it('Set and Correct are disabled with the online-only note, Add still works', async () => {
      renderPage(<ScannerPage />);
      goOffline();
      await lookUp(UNIT);
      await screen.findByTestId('quick-panel');
      await userEvent.click(screen.getByRole('button', { name: 'More options' }));

      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Set counted quantity' }).disabled).toBe(true);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Correct quantity' }).disabled).toBe(true);
      expect(screen.getByTestId('offline-online-only').textContent).toContain('works only with a connection');
      expect(screen.getByTestId<HTMLButtonElement>('quick-plus-one').disabled).toBe(false);

      await userEvent.type(screen.getByLabelText('Another amount'), '5');
      await userEvent.click(screen.getByTestId('quick-add'));
      await waitFor(() => expect(engine.getSnapshot().ops).toHaveLength(1));
      expect(engine.getSnapshot().ops[0]).toMatchObject({ kind: 'QTY', delta: 5 });
    });

    it('an unknown barcode is saved with a count into the "to identify" list, and nothing is sent', async () => {
      renderPage(<ScannerPage />);
      goOffline();
      await lookUp(UNKNOWN);
      const sheet = await screen.findByTestId('offline-unknown');
      expect(within(sheet).getByText(UNKNOWN)).toBeTruthy();

      await userEvent.click(screen.getByRole('button', { name: '+1' })); // 1 -> 2
      await userEvent.click(screen.getByTestId('offline-unknown-save'));

      await waitFor(() => expect(engine.getSnapshot().ops).toHaveLength(1));
      expect(engine.getSnapshot().ops[0]).toMatchObject({ kind: 'IDENTIFY', barcode: UNKNOWN, amount: 2 });
      expect(await screen.findByText(`Saved to identify: 2 × ${UNKNOWN}`)).toBeTruthy();
      expect(server.requests).toHaveLength(0);
      expect(server.scans).toHaveLength(0);
    });

    it('no copy of the products yet: says so instead of guessing', async () => {
      const empty = new OfflineEngine({ store: createMemoryStore(), api: server.api, userId: 'u2' });
      engines.push(empty);
      await empty.start(); // never loaded a snapshot
      server.down = true;
      act(() => empty.reportReachable(false));
      const client = new QueryClient();
      render(
        <QueryClientProvider client={client}>
          <OfflineEngineContext.Provider value={empty}>
            <MemoryRouter>
              <ScannerPage />
            </MemoryRouter>
          </OfflineEngineContext.Provider>
        </QueryClientProvider>,
      );
      await lookUp(UNIT);
      expect((await screen.findByRole('alert')).textContent).toContain('no copy of the products');
    });
  });

  describe('the connection badge and the sending panel', () => {
    const renderBadge = () =>
      renderPage(<ConnectionBadge fallback={<span data-testid="no-engine" />} />);

    const queueOne = async (): Promise<void> => {
      await engine.submitQuantity(engine.lookup(UNIT)!.product, { clientOpId: 'op-1', op: 'ADD', amount: 2, method: 'MANUAL', countedAt: '2026-12-09T09:30:00.000Z' }, { barcode: UNIT });
    };

    it('without an engine the fallback is shown', () => {
      render(<ConnectionBadge fallback={<span data-testid="no-engine" />} />);
      expect(screen.getByTestId('no-engine')).toBeTruthy();
    });

    it('goes online → offline → "waiting to send" and back to online once everything is sent', async () => {
      renderBadge();
      const badge = screen.getByTestId('connection-badge');
      expect(badge.getAttribute('data-state')).toBe('online');

      goOffline();
      await waitFor(() => expect(badge.getAttribute('data-state')).toBe('offline'));
      await act(queueOne);
      await waitFor(() => expect(badge.textContent).toContain('Offline · 1'));

      server.down = false;
      await act(async () => {
        await engine.checkNow();
      });
      await waitFor(() => expect(badge.getAttribute('data-state')).toBe('online'));
      expect(server.quantity('1')).toBe(14);
    });

    it('online with an item waiting: "Waiting to send: N"', async () => {
      renderBadge();
      goOffline();
      await act(queueOne);
      server.down = false;
      server.failWith.set('op-1', apiError(503, 'MAINTENANCE')); // reachable, but it will not take the item yet
      await act(async () => {
        await engine.checkNow();
      });
      const badge = screen.getByTestId('connection-badge');
      await waitFor(() => expect(badge.getAttribute('data-state')).toBe('waiting'));
      expect(badge.textContent).toContain('Waiting to send: 1');
    });

    it('lists pending counts and the "to identify" barcodes in the panel', async () => {
      renderBadge();
      goOffline();
      await act(queueOne);
      await act(async () => {
        await engine.enqueueUnknown({ barcode: UNKNOWN, method: 'MANUAL', amount: 3 });
      });
      await userEvent.click(screen.getByTestId('connection-badge'));

      const list = await screen.findByTestId('sync-waiting-list');
      expect(within(list).getByText('+2 · Beer 330ml')).toBeTruthy();
      const identify = screen.getByTestId('sync-identify-list');
      expect(within(identify).getByText(`${UNKNOWN} · counted 3`)).toBeTruthy();
      expect(within(identify).getByTestId<HTMLButtonElement>('identify-start').disabled).toBe(true); // needs a connection
      expect(screen.getByText('Identifying needs a connection to the server.')).toBeTruthy();
    });

    describe('items the server refused', () => {
      const refuse = async (): Promise<void> => {
        goOffline();
        await act(queueOne);
        server.down = false;
        server.failWith.set('op-1', apiError(409, 'SESSION_NOT_ACTIVE'));
        await act(async () => {
          await engine.checkNow();
        });
        await waitFor(() => expect(engine.getSnapshot().errorCount).toBe(1));
      };

      it('are kept and shown with the reason; a worker can retry but not delete', async () => {
        renderBadge();
        await refuse();
        const badge = screen.getByTestId('connection-badge');
        expect(badge.getAttribute('data-state')).toBe('errors');
        expect(badge.textContent).toContain('Needs attention: 1');

        await userEvent.click(badge);
        const item = await screen.findByTestId('sync-error-item');
        expect(item.textContent).toContain('+2 · Beer 330ml');
        expect(item.textContent).toContain('There is no active count any more');
        expect(within(item).queryByRole('button', { name: 'Delete' })).toBeNull();
        expect(within(item).getByText('Only an admin can delete a refused item.')).toBeTruthy();

        server.failWith.clear(); // the admin reopened the count
        await userEvent.click(within(item).getByRole('button', { name: 'Try again' }));
        await waitFor(() => expect(server.quantity('1')).toBe(14));
        await waitFor(() => expect(screen.queryByTestId('sync-error-item')).toBeNull());
      });

      it('an admin can delete it after a confirmation', async () => {
        setRole('ADMIN');
        renderBadge();
        await refuse();
        await userEvent.click(screen.getByTestId('connection-badge'));
        const item = await screen.findByTestId('sync-error-item');

        await userEvent.click(within(item).getByRole('button', { name: 'Delete' }));
        expect(within(item).getByText(/cannot be restored/)).toBeTruthy();
        await userEvent.click(within(item).getByRole('button', { name: 'Cancel' }));
        expect(engine.getSnapshot().errorCount).toBe(1); // cancelling keeps it

        await userEvent.click(within(item).getByRole('button', { name: 'Delete' }));
        await userEvent.click(within(item).getByRole('button', { name: 'Yes, delete' }));
        await waitFor(() => expect(engine.getSnapshot().ops).toHaveLength(0));
        expect(server.quantity('1')).toBe(12); // never applied
      });
    });

    it('speaks Hebrew too', async () => {
      await i18n.changeLanguage('he');
      renderBadge();
      goOffline();
      await act(queueOne);
      const badge = screen.getByTestId('connection-badge');
      await waitFor(() => expect(badge.textContent).toMatch(/[֐-׿]/));
      await userEvent.click(badge);
      expect(await screen.findByText(/לזיהוי/)).toBeTruthy();
    });
  });
});
