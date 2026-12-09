/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITABLE_SETTING_KEYS, SECRET_MASK, SETTING_KEYS } from '@stockcounter/shared';
import { getSettings } from '../src/db/app-settings.js';
import { runScheduledBackupIfDue } from '../src/modules/backup/service.js';
import { getOllamaUrl, getWizstoreApiKey } from '../src/modules/settings/service.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { createUserAndLogin, postQuantity, setupInventory } from './helpers/fixtures.js';

const SECRET = 'wiz-live-4d8f2a91c07e5b36';

describe('settings', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const events = () => t.prisma.auditEvent.findMany({ where: { action: 'SETTINGS_CHANGE' }, orderBy: { createdAt: 'asc' } });

  it('is admin-only', async () => {
    const counter = await createUserAndLogin(t, { role: 'COUNTER' });
    expect((await counter.agent.get('/api/settings')).status).toBe(403);
    expect((await counter.agent.patch('/api/settings').send({ changes: { 'backup.enabled': false } })).status).toBe(403);
    expect((await t.agent().get('/api/settings')).status).toBe(401);
  });

  it('lists every editable setting with its default, and falls back to the environment for the AI endpoint', async () => {
    const { agent } = await createUserAndLogin(t);
    const res = await agent.get('/api/settings');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.values).sort()).toEqual([...EDITABLE_SETTING_KEYS].sort());
    expect(EDITABLE_SETTING_KEYS.length).toBe(SETTING_KEYS.length + 1); // the shared keys + ai.ollamaUrl
    expect(res.body.values).toMatchObject({
      'backup.enabled': true,
      'backup.intervalHours': 2,
      'backup.keepLast': 48,
      'backup.keepDaily': 30,
      'inventory.allowNegative': false,
      'app.timezone': 'Asia/Jerusalem',
      'ai.ollamaUrl': t.ctx.config.ollamaUrl,
      'ai.model': t.ctx.config.ollamaModel,
      'reference.wizstore.dailyBudget': 800,
    });
    expect(res.body.stored).toEqual([]);
    expect(res.body.defaults['backup.keepLast']).toBe(48);
    expect(res.body.secrets).toEqual({ wizstoreApiKey: { configured: false, source: null } });
  });

  it('changes settings, makes them live for the rest of the app and writes ONE SETTINGS_CHANGE event with old and new values', async () => {
    const { agent, user } = await createUserAndLogin(t);
    const before = (await events()).length;
    const changes = {
      'backup.enabled': false,
      'backup.intervalHours': 4,
      'backup.keepLast': 10,
      'backup.keepDaily': 7,
      'inventory.allowNegative': true,
      'app.timezone': 'UTC',
      'ai.model': 'gemma3:4b',
      'ai.ollamaUrl': 'http://localhost:11500',
      'ai.highThreshold': 0.9,
      'ai.lowThreshold': 0.5,
      'reference.wizstore.enabled': true,
      'reference.wizstore.dailyBudget': 500,
    };
    const res = await agent.patch('/api/settings').send({ changes });
    expect(res.status).toBe(200);
    expect(res.body.values).toMatchObject(changes);
    expect([...res.body.changed].sort()).toEqual(Object.keys(changes).sort());
    expect([...res.body.stored].sort()).toEqual(Object.keys(changes).sort());

    // what the other modules read through the shared helper
    const shared = await getSettings(t.prisma);
    expect(shared).toMatchObject({
      'backup.intervalHours': 4,
      'backup.keepLast': 10,
      'inventory.allowNegative': true,
      'app.timezone': 'UTC',
      'ai.model': 'gemma3:4b',
      'ai.highThreshold': 0.9,
      'reference.wizstore.enabled': true,
    });
    expect(await getOllamaUrl(t.prisma, t.ctx.config)).toBe('http://localhost:11500');

    // one event, with exactly the old and new value of every changed key
    const written = (await events()).slice(before);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ userId: user.id, countSessionId: null, method: 'MANUAL' });
    const prev = JSON.parse(written[0]!.prevValue!) as Record<string, unknown>;
    const next = JSON.parse(written[0]!.newValue!) as Record<string, unknown>;
    expect(next).toEqual(changes);
    expect(prev).toMatchObject({ 'backup.intervalHours': 2, 'backup.keepLast': 48, 'inventory.allowNegative': false, 'app.timezone': 'Asia/Jerusalem', 'ai.highThreshold': 0.8, 'ai.lowThreshold': 0.4 });
    expect(Object.keys(prev).sort()).toEqual(Object.keys(changes).sort());
    expect(JSON.parse(written[0]!.meta!)).toMatchObject({ keys: expect.arrayContaining(Object.keys(changes)) });

    // the same request again changes nothing and writes nothing
    const again = await agent.patch('/api/settings').send({ changes });
    expect(again.status).toBe(200);
    expect(again.body.changed).toEqual([]);
    expect(await events()).toHaveLength(before + 1);

    // a partial change audits only what moved
    const partial = await agent.patch('/api/settings').send({ changes: { 'backup.keepLast': 12, 'backup.keepDaily': 7 } });
    expect(partial.body.changed).toEqual(['backup.keepLast']);
    const last = (await events()).at(-1)!;
    expect(JSON.parse(last.prevValue!)).toEqual({ 'backup.keepLast': 10 });
    expect(JSON.parse(last.newValue!)).toEqual({ 'backup.keepLast': 12 });
  });

  it('rejects invalid values with the offending key and applies NOTHING from that request', async () => {
    const { agent } = await createUserAndLogin(t);
    const before = await getSettings(t.prisma);
    const eventsBefore = (await events()).length;
    const bad: Array<[string, unknown]> = [
      ['backup.intervalHours', 0.01],
      ['backup.keepLast', 0],
      ['backup.enabled', 'yes'],
      ['app.timezone', 'Mars/Phobos'],
      ['ai.ollamaUrl', 'ftp://example.com'],
      ['ai.timeoutMs', 10],
      ['reference.wizstore.dailyBudget', 5000],
      ['no.such.setting', 1],
    ];
    for (const [key, value] of bad) {
      // a valid change rides along: it must not be applied either
      const res = await agent.patch('/api/settings').send({ changes: { 'inventory.allowNegative': false, 'backup.keepDaily': 99, [key]: value } });
      expect(res.status, key).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details.issues.map((i: { path: string }) => i.path)).toContain(`changes.${key}`);
    }
    // the low threshold may not be above the high one
    const cross = await agent.patch('/api/settings').send({ changes: { 'ai.lowThreshold': 0.95, 'ai.highThreshold': 0.5 } });
    expect(cross.status).toBe(400);
    expect(cross.body.error.details.issues[0].path).toBe('changes.ai.lowThreshold');
    expect((await agent.patch('/api/settings').send({})).status).toBe(400);
    expect((await agent.patch('/api/settings').send({ changes: {} })).status).toBe(400);
    expect((await agent.patch('/api/settings').send({ changes: { 'backup.keepLast': 5 }, wizstoreApiKey: 'short' })).status).toBe(400);

    expect(await getSettings(t.prisma)).toEqual(before);
    expect(await events()).toHaveLength(eventsBefore);
  });

  it('applies the settings where they matter: negative quantities and the backup schedule', async () => {
    const fresh = await createTestApp();
    try {
      const { agent, product } = await setupInventory(fresh, { quantity: 2 });
      const refused = await postQuantity(agent, product.id, { op: 'REMOVE', amount: 5 });
      expect(refused.status).toBe(422);
      expect((await agent.patch('/api/settings').send({ changes: { 'inventory.allowNegative': true } })).status).toBe(200);
      const allowed = await postQuantity(agent, product.id, { op: 'REMOVE', amount: 5 });
      expect(allowed.status).toBe(200);
      expect(allowed.body.product.quantity).toBe(-3);

      expect((await agent.patch('/api/settings').send({ changes: { 'backup.enabled': false } })).status).toBe(200);
      expect(await runScheduledBackupIfDue(fresh.ctx, new Date(Date.now() + 10 * 3_600_000))).toBe('skipped');
      const status = await agent.get('/api/backup/status');
      expect(status.body).toMatchObject({ enabled: false, nextBackupAt: null });
      expect((await agent.patch('/api/settings').send({ changes: { 'backup.enabled': true, 'backup.intervalHours': 6 } })).status).toBe(200);
      const enabled = await agent.get('/api/backup/status');
      expect(enabled.body).toMatchObject({ enabled: true, intervalHours: 6 });
      expect(enabled.body.nextBackupAt).toBeTruthy();
    } finally {
      await fresh.close();
    }
  });

  describe('the WizStore API key (write-only)', () => {
    it('is stored server-side, never returned, and masked in the audit trail', async () => {
      const { agent, user } = await createUserAndLogin(t);
      const before = (await events()).length;

      const set = await agent.patch('/api/settings').send({ wizstoreApiKey: SECRET });
      expect(set.status).toBe(200);
      expect(set.body.changed).toEqual(['wizstoreApiKey']);
      expect(set.body.secrets.wizstoreApiKey).toEqual({ configured: true, source: 'settings' });
      expect(JSON.stringify(set.body)).not.toContain(SECRET);

      const get = await agent.get('/api/settings');
      expect(get.body.secrets.wizstoreApiKey).toEqual({ configured: true, source: 'settings' });
      expect(JSON.stringify(get.body)).not.toContain(SECRET);

      // the server (and only the server) can use it
      expect(await getWizstoreApiKey(t.prisma, t.ctx.config)).toBe(SECRET);

      // the audit trail masks it, in the database and in every API that exposes audit rows
      const written = (await events()).slice(before);
      expect(written).toHaveLength(1);
      expect(written[0]).toMatchObject({ userId: user.id });
      expect(JSON.parse(written[0]!.newValue!)).toEqual({ wizstoreApiKey: SECRET_MASK });
      expect(JSON.parse(written[0]!.prevValue!)).toEqual({ wizstoreApiKey: null });
      const everyEvent = JSON.stringify(await t.prisma.auditEvent.findMany());
      expect(everyEvent).not.toContain(SECRET);
      const viaApi = await agent.get('/api/audit').query({ action: 'SETTINGS_CHANGE', pageSize: 100 });
      expect(viaApi.status).toBe(200);
      expect(JSON.stringify(viaApi.body)).not.toContain(SECRET);
      // no other setting reader can see it either
      expect(JSON.stringify(await getSettings(t.prisma))).not.toContain(SECRET);

      // replacing it: the old one is masked as "set", the new one is masked too
      const replaced = await agent.patch('/api/settings').send({ wizstoreApiKey: 'another-secret-key-998877' });
      expect(replaced.body.changed).toEqual(['wizstoreApiKey']);
      const second = (await events()).at(-1)!;
      expect(JSON.parse(second.prevValue!)).toEqual({ wizstoreApiKey: SECRET_MASK });
      expect(JSON.parse(second.newValue!)).toEqual({ wizstoreApiKey: SECRET_MASK });
      expect(JSON.stringify(await t.prisma.auditEvent.findMany())).not.toContain('another-secret-key-998877');

      // the same key again is not a change
      const same = await agent.patch('/api/settings').send({ wizstoreApiKey: 'another-secret-key-998877' });
      expect(same.body.changed).toEqual([]);

      // removing it
      const removed = await agent.patch('/api/settings').send({ wizstoreApiKey: null });
      expect(removed.body.secrets.wizstoreApiKey).toEqual({ configured: false, source: null });
      expect(await getWizstoreApiKey(t.prisma, t.ctx.config)).toBeNull();
      expect(JSON.parse((await events()).at(-1)!.newValue!)).toEqual({ wizstoreApiKey: null });
    });

    it('falls back to the WIZSTORE_API_KEY environment variable, and the Settings value wins over it', async () => {
      const envApp = await createTestApp({ config: { wizstoreApiKey: 'env-key-0123456789' } });
      try {
        const { agent } = await createUserAndLogin(envApp);
        const first = await agent.get('/api/settings');
        expect(first.body.secrets.wizstoreApiKey).toEqual({ configured: true, source: 'environment' });
        expect(JSON.stringify(first.body)).not.toContain('env-key-0123456789');
        expect(await getWizstoreApiKey(envApp.prisma, envApp.ctx.config)).toBe('env-key-0123456789');

        const set = await agent.patch('/api/settings').send({ wizstoreApiKey: 'settings-key-0123456789' });
        expect(set.body.secrets.wizstoreApiKey).toEqual({ configured: true, source: 'settings' });
        expect(await getWizstoreApiKey(envApp.prisma, envApp.ctx.config)).toBe('settings-key-0123456789');

        const cleared = await agent.patch('/api/settings').send({ wizstoreApiKey: null });
        expect(cleared.body.secrets.wizstoreApiKey).toEqual({ configured: true, source: 'environment' });
        expect(await getWizstoreApiKey(envApp.prisma, envApp.ctx.config)).toBe('env-key-0123456789');
      } finally {
        await envApp.close();
      }
    });
  });
});
