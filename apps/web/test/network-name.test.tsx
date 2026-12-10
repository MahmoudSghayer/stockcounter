import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EDITABLE_SETTING_DEFINITIONS, EDITABLE_SETTING_KEYS } from '@stockcounter/shared';
import type { NetworkStatusResponse, SettingScalar, SettingsResponse } from '@stockcounter/shared';
import { createQueryClient } from '../src/app/queryClient';
import { AppRoutes } from '../src/app/router';
import { ThemeProvider } from '../src/app/theme';
import { AuthProvider } from '../src/features/auth/AuthContext';
import i18n from '../src/i18n';
import { json, renderAt, stubServer } from './stub-server';

/**
 * The fixed phone name (`extramarket.local`): the first-time help screen shows it first with the IP as the fallback, and the admin Settings
 * page shows its status and lets the owner change it.
 */

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(async () => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  await i18n.changeLanguage('en');
});

function helpServer(health: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
      if (url.pathname === '/api/auth/me') return Promise.resolve(json(401, { error: { code: 'UNAUTHENTICATED', message: 'no' } }));
      if (url.pathname === '/api/health') return Promise.resolve(json(200, health));
      return Promise.resolve(json(404, { error: { code: 'NOT_FOUND', message: 'no' } }));
    }),
  );
}

function renderHelp() {
  Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <ThemeProvider>
        <MemoryRouter initialEntries={['/help/https']}>
          <AuthProvider>
            <AppRoutes />
          </AuthProvider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe('first-time help screen: the address to open', () => {
  it('shows http://extramarket.local first, the IP as the fallback, and the same-Wi-Fi / Android / warning notes', async () => {
    helpServer({ status: 'ok', https: { port: 8443 }, network: { host: 'extramarket.local', ips: ['192.168.1.217'], httpPort: 80 } });
    renderHelp();
    const card = await screen.findByTestId('help-address');
    expect(within(card).getByTestId('help-address-name').textContent).toBe('http://extramarket.local');
    expect(within(card).getByTestId('help-address-ip').textContent).toBe('http://192.168.1.217');
    expect(within(card).getByText(/If the name does not open on this phone, use the numeric address/)).toBeTruthy();
    expect(within(card).getByText(/same Wi-Fi/)).toBeTruthy();
    expect(within(card).getByText(/Some Android phones cannot open names that end in \.local/)).toBeTruthy();
    expect(within(card).getByText(/security warning once more/)).toBeTruthy();
  });

  it('a port other than 80 is part of both addresses; in Hebrew the same card is there', async () => {
    helpServer({ status: 'ok', network: { host: 'extramarket.local', ips: ['10.0.0.9'], httpPort: 8000 } });
    await i18n.changeLanguage('he');
    renderHelp();
    const card = await screen.findByTestId('help-address');
    expect(within(card).getByTestId('help-address-name').textContent).toBe('http://extramarket.local:8000');
    expect(within(card).getByTestId('help-address-ip').textContent).toBe('http://10.0.0.9:8000');
    expect(within(card).getByRole('heading', { level: 2 }).textContent).toBe('הכתובת לפתיחה בטלפון');
  });

  it('when the name is not answered (switched off, a conflict) only the IP address is shown; without the server info there is no card', async () => {
    helpServer({ status: 'ok', network: { host: null, ips: ['192.168.1.217'], httpPort: 80 } });
    const first = renderHelp();
    const card = await screen.findByTestId('help-address');
    expect(within(card).queryByTestId('help-address-name')).toBeNull();
    expect(within(card).getByTestId('help-address-ip').textContent).toBe('http://192.168.1.217');
    first.unmount();

    helpServer({ status: 'ok', https: { port: 8443 } });
    renderHelp();
    await screen.findByRole('heading', { name: 'First time on this phone?', level: 1 });
    await waitFor(() => expect(screen.queryByTestId('help-address')).toBeNull());
  });
});

function defaults(): Record<string, SettingScalar> {
  return Object.fromEntries(EDITABLE_SETTING_KEYS.map((key) => [key, EDITABLE_SETTING_DEFINITIONS[key]!.default]));
}

const running: NetworkStatusResponse = {
  name: 'extramarket',
  hostname: 'extramarket.local',
  enabled: true,
  mdns: { state: 'running', detail: null, conflictWith: null },
  ips: [{ name: 'Wi-Fi', address: '192.168.1.217' }],
  phoneUrls: { name: 'http://extramarket.local', ips: ['http://192.168.1.217'] },
  certificateNamesHost: true,
  httpsPort: 8443,
};

function settingsServer(network: NetworkStatusResponse) {
  const state: SettingsResponse = { values: defaults(), defaults: defaults(), stored: [], secrets: { wizstoreApiKey: { configured: false, source: null } } };
  const patches: unknown[] = [];
  stubServer('ADMIN', [
    (call) => {
      if (call.path !== '/api/settings') return undefined;
      if (call.method === 'GET') return json(200, state);
      const body = call.body as { changes: Record<string, SettingScalar> };
      patches.push(body);
      Object.assign(state.values, body.changes);
      return json(200, { ...state, changed: Object.keys(body.changes) });
    },
    (call) => (call.method === 'GET' && call.path === '/api/settings/network' ? json(200, network) : undefined),
  ]);
  return { patches };
}

const card = async (): Promise<HTMLElement> => (await screen.findByRole('heading', { name: 'Fixed name for the phones', level: 2 }, { timeout: 5000 })).closest('section')!;

describe('Settings page: Fixed name for the phones', () => {
  it('shows the status, what phones open (name first, IP as the fallback) and the current addresses', async () => {
    settingsServer(running);
    renderAt('/settings');
    const network = await card();
    expect(await within(network).findByText('Running: phones can open the name')).toBeTruthy();
    expect(within(network).getByTestId('network-open').textContent).toBe('http://extramarket.local');
    expect(within(network).getByText('http://192.168.1.217')).toBeTruthy();
    expect(within(network).getByTestId('network-ips').textContent).toBe('192.168.1.217 (Wi-Fi)');
    expect(within(network).getByText('The certificate names this host.')).toBeTruthy();
    expect(within(network).getByLabelText<HTMLInputElement>('Network name').value).toBe('extramarket');
  });

  it('a name conflict is shown as an alert with the other device, and only the IP is offered', async () => {
    settingsServer({
      ...running,
      mdns: { state: 'conflict', detail: 'Another device …', conflictWith: '192.168.1.50' },
      phoneUrls: { name: null, ips: ['http://192.168.1.217'] },
    });
    renderAt('/settings');
    const network = await card();
    const alert = await within(network).findByRole('alert');
    expect(alert.textContent).toContain('192.168.1.50');
    expect(within(network).getByTestId('network-open').textContent).toBe('http://192.168.1.217');
  });

  it('saving a new name sends only that setting', async () => {
    const { patches } = settingsServer(running);
    renderAt('/settings');
    const network = await card();
    const user = userEvent.setup();
    const input = within(network).getByLabelText('Network name');
    await user.clear(input);
    await user.type(input, 'Shop-2');
    expect(within(network).getByText('shop-2.local')).toBeTruthy(); // the address it will have
    await user.click(within(network).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ changes: { 'network.name': 'Shop-2' } });
  });

  it('the switch turns the answering off', async () => {
    const { patches } = settingsServer(running);
    renderAt('/settings');
    const network = await card();
    const user = userEvent.setup();
    await user.click(within(network).getByRole('switch', { name: 'Answer the name on the network' }));
    await user.click(within(network).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toEqual([{ changes: { 'network.mdnsEnabled': false } }]));
  });
});
