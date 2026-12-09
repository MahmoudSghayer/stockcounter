import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EDITABLE_SETTING_DEFINITIONS, EDITABLE_SETTING_KEYS } from '@stockcounter/shared';
import type { BackupInspectDto, BackupListResponse, SettingScalar, SettingsResponse } from '@stockcounter/shared';
import { restartRuntime } from '../src/features/settings/api';
import i18n from '../src/i18n';
import { json, renderAt, stubServer } from './stub-server';
import type { RecordedCall } from './stub-server';

const FILE = 'stock-20261207-100000.db';
const SECRET = 'wiz-live-4d8f2a91c07e5b36';

function defaults(): Record<string, SettingScalar> {
  return Object.fromEntries(EDITABLE_SETTING_KEYS.map((key) => [key, EDITABLE_SETTING_DEFINITIONS[key]!.default]));
}

const backupList: BackupListResponse = {
  items: [
    { file: FILE, sizeBytes: 245_760, kind: 'MANUAL', integrityOk: true, createdAt: '2026-12-07T10:00:00.000Z', createdByName: 'Test ADMIN', note: 'before the count' },
  ],
  status: {
    enabled: true,
    intervalHours: 2,
    keepLast: 48,
    keepDaily: 30,
    lastBackupAt: '2026-12-07T10:00:00.000Z',
    nextBackupAt: '2099-01-01T00:00:00.000Z',
    running: false,
    lastError: null,
    integrity: { lastCheckAt: '2026-12-07T10:05:00.000Z', ok: true, message: null, nextCheckAt: null },
    maintenance: false,
    restore: { phase: 'idle', startedAt: null, error: null },
    backupsDir: 'C:\\StockCounter-data\\backups',
    backupCount: 1,
    totalSizeBytes: 245_760,
    databaseSizeBytes: 245_760,
  },
};

const inspection: BackupInspectDto = {
  file: FILE,
  sizeBytes: 245_760,
  integrityOk: true,
  integrityMessages: ['ok'],
  recognised: true,
  counts: { users: 3, countSessions: 2, products: 120, auditEvents: 900 },
  newestAuditEventAt: '2026-12-07T09:59:00.000Z',
  migrations: { applied: 3, known: 3, pending: [], unknown: [] },
  restorable: true,
  problem: null,
};

/** A small in-memory settings server: PATCH updates the state the next GET returns. */
function settingsServer(extra: Array<(call: RecordedCall) => Response | undefined> = [], locale: 'he' | 'en' = 'en') {
  const state: SettingsResponse = {
    values: defaults(),
    defaults: defaults(),
    stored: [],
    secrets: { wizstoreApiKey: { configured: false, source: null } },
  };
  const patches: unknown[] = [];
  const calls = stubServer('ADMIN', [
    ...extra, // a test's own handlers win over the defaults below
    (call) => {
      if (call.path !== '/api/settings') return undefined;
      if (call.method === 'GET') return json(200, state);
      const body = call.body as { changes: Record<string, SettingScalar>; wizstoreApiKey?: string | null };
      patches.push(body);
      Object.assign(state.values, body.changes);
      const changed = Object.keys(body.changes);
      if (body.wizstoreApiKey !== undefined) {
        state.secrets.wizstoreApiKey = body.wizstoreApiKey === null ? { configured: false, source: null } : { configured: true, source: 'settings' };
        changed.push('wizstoreApiKey');
      }
      return json(200, { ...state, changed });
    },
    (call) => (call.method === 'GET' && call.path === '/api/backup' ? json(200, backupList) : undefined),
    (call) => (call.method === 'GET' && call.path === `/api/backup/${FILE}/inspect` ? json(200, inspection) : undefined),
  ], locale);
  return { calls, patches };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function openSettings() {
  renderAt('/settings');
  await screen.findByRole('heading', { name: 'Settings', level: 1 }, { timeout: 5000 });
  await screen.findByText(FILE, undefined, { timeout: 5000 });
}

const card = (title: string): HTMLElement => screen.getByRole('heading', { name: title, level: 2 }).closest('section')!;

describe('Settings page (admin)', () => {
  it('shows the backup status and list, the general and reference sections (there is no AI section)', async () => {
    await i18n.changeLanguage('en');
    settingsServer();
    await openSettings();
    expect(screen.getByRole('heading', { name: 'Backups', level: 2 })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'General', level: 2 })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /Product recognition|AI/ })).toBeNull(); // the owner removed the AI
    expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Barcode reference sources', level: 2 })).toBeTruthy();
    expect(screen.getByText('Integrity check of the live database: OK', { exact: false })).toBeTruthy();
    expect(screen.getByText('C:\\StockCounter-data\\backups')).toBeTruthy();
    const row = screen.getByText(FILE).closest('tr')!;
    expect(within(row).getByText('Manual')).toBeTruthy();
    expect(within(row).getByText('OK')).toBeTruthy();
    expect(within(row).getByText('before the count')).toBeTruthy();
    expect(screen.getByText('No key is set.')).toBeTruthy();
  });

  it('sends only the settings that changed', async () => {
    await i18n.changeLanguage('en');
    const { patches } = settingsServer();
    await openSettings();
    const user = userEvent.setup();
    const backups = card('Backups');
    const interval = within(backups).getByLabelText('Every how many hours');
    await user.clear(interval);
    await user.type(interval, '4');
    const save = within(backups).getAllByRole('button', { name: 'Save changes' })[0]!;
    await user.click(save);
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ changes: { 'backup.intervalHours': 4 } });
    expect(await within(backups).findByText('Saved')).toBeTruthy();

    // a switch in another card
    await user.click(within(card('General')).getByRole('switch', { name: 'Allow negative quantities' }));
    await user.click(within(card('General')).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ changes: { 'inventory.allowNegative': true } });
  });

  it('has the "send phones to https" switch (on by default); turning it off saves network.redirectToHttps = false', async () => {
    await i18n.changeLanguage('en');
    const { patches } = settingsServer();
    await openSettings();
    const user = userEvent.setup();
    const redirect = within(card('General')).getByRole('switch', { name: 'Send phones to the secure (https) address' });
    expect(redirect.getAttribute('aria-checked')).toBe('true');
    await user.click(redirect);
    await user.click(within(card('General')).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ changes: { 'network.redirectToHttps': false } });
  });

  it('shows the server validation problems of a rejected save', async () => {
    await i18n.changeLanguage('en');
    settingsServer([
      (call) =>
        call.method === 'PATCH' && call.path === '/api/settings'
          ? json(400, { error: { code: 'VALIDATION_ERROR', message: 'Invalid settings', details: { issues: [{ path: 'changes.backup.keepLast', message: 'Too small: expected number to be >=1' }] } } })
          : undefined,
    ]);
    await openSettings();
    const user = userEvent.setup();
    const backups = card('Backups');
    const keep = within(backups).getByLabelText('Keep this many of the newest automatic backups');
    await user.clear(keep);
    await user.type(keep, '0');
    await user.click(within(backups).getAllByRole('button', { name: 'Save changes' })[0]!);
    expect(await within(backups).findByText('Some values are not valid')).toBeTruthy();
    expect(within(backups).getByText(/Too small/)).toBeTruthy();
  });

  it('sets the WizStore key without ever showing it again', async () => {
    await i18n.changeLanguage('en');
    const { patches } = settingsServer();
    await openSettings();
    const user = userEvent.setup();
    const reference = card('Barcode reference sources');
    const input = within(reference).getByLabelText<HTMLInputElement>('New key');
    expect(input.type).toBe('password');
    const save = within(reference).getByRole('button', { name: 'Save key' });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    await user.type(input, SECRET);
    await user.click(save);
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({ changes: {}, wizstoreApiKey: SECRET });
    expect(await within(reference).findByText('A key is set (from this page).')).toBeTruthy();
    // the box is empty again and the key is nowhere on the page
    expect(within(reference).getByLabelText<HTMLInputElement>('New key').value).toBe('');
    expect(document.body.textContent).not.toContain(SECRET);
    expect(Array.from(document.querySelectorAll('input')).some((el) => (el).value === SECRET)).toBe(false);

    await user.click(within(reference).getByRole('button', { name: 'Remove key' }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ changes: {}, wizstoreApiKey: null });
    expect(await within(reference).findByText('No key is set.')).toBeTruthy();
  });

  it('saves the reference sources, the branches per chain and the Israel filter', async () => {
    await i18n.changeLanguage('en');
    const { patches } = settingsServer();
    await openSettings();
    const user = userEvent.setup();
    const reference = card('Barcode reference sources');
    await user.click(within(reference).getByRole('switch', { name: 'Open Beauty Facts (ODbL)' }));
    await user.click(within(reference).getByRole('switch', { name: 'Open Food Facts: only products sold in Israel' }));
    const branches = within(reference).getByLabelText('Branches read per chain');
    await user.clear(branches);
    await user.type(branches, '10');
    await user.click(within(reference).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toEqual({
      changes: { 'reference.openBeautyFacts.enabled': false, 'reference.openFoodFacts.israelOnly': true, 'reference.priceFile.maxStoresPerChain': 10 },
    });
  });

  it('restores a backup only after the confirmation box is ticked', async () => {
    await i18n.changeLanguage('en');
    const { calls } = settingsServer([
      (call) =>
        call.method === 'POST' && call.path === '/api/backup/restore'
          ? json(200, { restoredFile: FILE, preRestoreFile: 'stock-20261207-103000.db', migrationsApplied: [], durationMs: 2300, actorMissingInRestoredDb: false, signInAgain: false })
          : undefined,
    ]);
    await openSettings();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Restore…' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/This backup holds 3 users, 2 inventory sessions, 120 products and 900 audit events\./)).toBeTruthy();
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Restore now' });
    expect(confirm.disabled).toBe(true);
    await user.click(within(dialog).getByRole('checkbox'));
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);
    expect(await within(dialog).findByText(/The restore finished in 2 seconds\. The state before it was saved as stock-20261207-103000\.db\./)).toBeTruthy();
    const restore = calls.find((c) => c.path === '/api/backup/restore');
    expect(restore?.body).toEqual({ file: FILE, confirm: true });
  });

  it('refuses to offer a restore for a file that cannot be restored', async () => {
    await i18n.changeLanguage('en');
    settingsServer([
      (call) =>
        call.path === `/api/backup/${FILE}/inspect`
          ? json(200, { ...inspection, integrityOk: false, restorable: false, problem: 'The file failed the integrity check: damaged' })
          : undefined,
    ]);
    await openSettings();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Restore…' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/This file cannot be restored: The file failed the integrity check: damaged/)).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Restore now' })).toBeNull();
  });

  it('cannot restart a server that nothing would start again, and says why', async () => {
    await i18n.changeLanguage('en');
    settingsServer([(call) => (call.path === '/api/settings/restart' ? json(200, { available: false }) : undefined)]);
    await openSettings();
    const server = card('Server');
    expect(await within(server).findByText(/not running under its launcher/)).toBeTruthy();
    expect(within(server).getByRole<HTMLButtonElement>('button', { name: 'Restart server' }).disabled).toBe(true);
  });

  it('restarts after a confirmation, waits for the server to come back, then reloads', async () => {
    await i18n.changeLanguage('en');
    const real = { ...restartRuntime };
    const reload = vi.fn();
    Object.assign(restartRuntime, { pollMs: 20, reload });
    // The health check: still down twice (the supervisor's pause), then up again.
    let polls = 0;
    const { calls } = settingsServer([
      (call) => {
        if (call.path === '/api/health') {
          polls += 1;
          return polls <= 2 ? json(502, {}) : json(200, { status: 'ok' });
        }
        if (call.path !== '/api/settings/restart') return undefined;
        return call.method === 'GET' ? json(200, { available: true }) : json(202, { restarting: true });
      },
    ]);
    const posts = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/settings/restart');
    try {
      await openSettings();
      const user = userEvent.setup();
      const button = within(card('Server')).getByRole<HTMLButtonElement>('button', { name: 'Restart server' });
      await waitFor(() => expect(button.disabled).toBe(false));

      // Cancel sends nothing.
      await user.click(button);
      await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(posts()).toHaveLength(0);

      await user.click(button);
      const dialog = await screen.findByRole('dialog', { name: 'Restart the server?' });
      await user.click(within(dialog).getByRole('button', { name: 'Restart now' }));
      expect(await within(dialog).findByText(/Restarting the server…/)).toBeTruthy();
      expect(posts()).toHaveLength(1);
      expect(posts()[0]?.body).toEqual({ confirm: true });
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(polls).toBe(3);
    } finally {
      Object.assign(restartRuntime, real);
    }
  });

  it('is in Hebrew by default and right-to-left friendly (logical layout, translated headings)', async () => {
    await i18n.changeLanguage('he');
    settingsServer([], 'he');
    renderAt('/settings');
    expect(await screen.findByRole('heading', { name: 'גיבויים', level: 2 }, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'כללי', level: 2 })).toBeTruthy();
    await i18n.changeLanguage('en');
  });
});
