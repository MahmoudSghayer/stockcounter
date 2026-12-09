/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITABLE_SETTING_KEYS } from '@stockcounter/shared';
import { getSettings, setSetting } from '../src/db/app-settings.js';
import { aiService } from '../src/modules/ai/service.js';
import { createReferenceModule } from '../src/modules/reference/module.js';
import { getWizstoreApiKey } from '../src/modules/settings/service.js';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { startMockOllama } from './helpers/mock-ollama.js';
import type { MockOllama } from './helpers/mock-ollama.js';
import { createFakeFetch, createTestClock, jsonResponse } from './helpers/reference-fixtures.js';
import { createUserAndLogin } from './helpers/fixtures.js';

/**
 * How the sessions' modules are wired together (the integration items of docs/HANDOFF-INTEGRATION.md). Each test drives the
 * real modules over the real app; nothing here re-tests what a single session's own tests already cover.
 */

describe('Settings page (session D) -> the AI service (session A)', () => {
  let t: TestApp;
  let mock: MockOllama;
  beforeAll(async () => {
    mock = await startMockOllama();
    // The environment points at a closed port: only the stored `ai.ollamaUrl` can reach the mock.
    t = await createTestApp({ config: { ollamaUrl: 'http://127.0.0.1:1' } });
    await setSetting(t.prisma, 'ai.enabled', true, null); // off by default: the wiring is checked with the module switched on
  });
  afterAll(async () => {
    await t.close();
    await mock.close();
  });

  it('uses the Ollama URL the owner stored, from the very next call, and the environment value until then', async () => {
    const before = await aiService.getStatus(t.ctx, { fresh: true });
    expect(before.reachable).toBe(false);
    expect(mock.requests).toHaveLength(0);

    const { agent } = await createUserAndLogin(t);
    expect((await agent.patch('/api/settings').send({ changes: { 'ai.ollamaUrl': mock.url } })).status).toBe(200);

    const after = await aiService.getStatus(t.ctx, { fresh: true });
    expect(after).toMatchObject({ reachable: true, modelPresent: true });
    expect(mock.requests.some((r) => r.path === '/api/tags')).toBe(true);
  });
});

describe('Settings page (session D) ignores AppSetting rows that are not settings (session E\'s counter, anything else)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it('lists exactly the editable settings, writes nothing about the strange rows, and the app-wide reader skips them too', async () => {
    await t.prisma.appSetting.create({ data: { key: 'reference.wizstore.usage', value: JSON.stringify({ day: '2026-12-07', count: 3 }) } });
    await t.prisma.appSetting.create({ data: { key: 'legacy.unknown', value: '"x"' } });
    await t.prisma.appSetting.create({ data: { key: 'backup.keepLast', value: '"not a number"' } }); // a known key with a broken value

    const { agent } = await createUserAndLogin(t);
    const res = await agent.get('/api/settings');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.values).sort()).toEqual([...EDITABLE_SETTING_KEYS].sort());
    expect(res.body.stored).toEqual([]); // none of the three counts as a stored setting
    expect(res.body.values['backup.keepLast']).toBe(48); // the broken value falls back to the default
    expect(JSON.stringify(res.body)).not.toContain('legacy');
    expect(JSON.stringify(res.body)).not.toContain('"count"');

    // saving something else works and does not touch the other rows
    expect((await agent.patch('/api/settings').send({ changes: { 'backup.keepDaily': 12 } })).status).toBe(200);
    expect(JSON.parse((await t.prisma.appSetting.findUniqueOrThrow({ where: { key: 'reference.wizstore.usage' } })).value)).toEqual({ day: '2026-12-07', count: 3 });

    const all = await getSettings(t.prisma);
    expect(Object.keys(all)).not.toContain('reference.wizstore.usage');
    expect(Object.keys(all)).not.toContain('legacy.unknown');
  });
});

describe('Settings page secret (session D) -> the reference module\'s WizStore client (session E), as server.ts wires it', () => {
  const ENV_KEY = 'env-wizstore-key-000111';
  const STORED_KEY = 'stored-wizstore-key-222333';
  const GTIN = '7290000066318';
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ config: { wizstoreApiKey: ENV_KEY } });
    await setSetting(t.prisma, 'reference.barcodeOfIsraelLive.enabled', false, null); // isolate WizStore
    await setSetting(t.prisma, 'reference.upcitemdb.enabled', false, null);
    await setSetting(t.prisma, 'reference.wizstore.enabled', true, null);
  });
  afterAll(async () => {
    await t.close();
  });

  it('sends the key from the Settings page when there is one, else WIZSTORE_API_KEY, read on every call', async () => {
    const fake = createFakeFetch(() => jsonResponse(404, { error: 'not found' }));
    // exactly the expression of apps/server/src/server.ts
    const reference = createReferenceModule({
      prisma: t.prisma,
      config: t.ctx.config,
      now: t.ctx.now,
      nightly: false,
      fetchImpl: fake.fetch,
      clock: createTestClock('2026-12-07T08:00:00Z'),
      getWizstoreKey: () => getWizstoreApiKey(t.prisma, t.ctx.config),
    });
    try {
      expect(await reference.wizstoreKeyConfigured()).toBe(true);
      await reference.lookupBarcode(GTIN);
      expect(fake.calls.at(-1)?.headers['x-api-key']).toBe(ENV_KEY); // nothing stored yet: the environment value

      const { agent } = await createUserAndLogin(t);
      expect((await agent.patch('/api/settings').send({ wizstoreApiKey: STORED_KEY })).status).toBe(200);
      await reference.lookupBarcode('7290004131074');
      expect(fake.calls.at(-1)?.headers['x-api-key']).toBe(STORED_KEY); // the Settings page wins, without a restart
      expect(fake.calls.at(-1)?.url).not.toContain(STORED_KEY);

      // the admin overview reports only that a key exists, never the key
      const status = await agent.get('/api/reference/status');
      expect(status.status).toBe(200);
      expect(JSON.stringify(status.body)).not.toContain(STORED_KEY);
      expect(JSON.stringify(status.body)).not.toContain(ENV_KEY);
    } finally {
      await reference.wizstore.flush();
    }
  });
});
