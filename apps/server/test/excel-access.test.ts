/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are `any`; asserting on them is the point of these HTTP tests */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers/create-test-app.js';
import type { TestApp } from './helpers/create-test-app.js';
import { barcode, commitImportRequest, EN_HEADER, uploadPreview, workbookBuffer } from './helpers/excel.js';
import { createUser, createUserAndLogin, loginAs, setupInventory } from './helpers/fixtures.js';

/**
 * Owner requirement: Admin and Worker (role COUNTER) accounts. Workers scan, count and add or edit products;
 * Excel import and export are for administrators. `app.ts` mounts /api/excel behind requireAuth only, so the router
 * enforces the admin guard itself (before multer reads an upload).
 */
describe('Excel endpoints are admin-only', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(async () => {
    await t.close();
  });

  async function workerAgent() {
    const { user, password } = await createUser(t, { role: 'COUNTER' });
    return loginAs(t, { username: user.username, password });
  }

  it('gives a worker 403 FORBIDDEN on every Excel endpoint and changes nothing', async () => {
    // an admin has a session and a preview waiting: all of it must stay out of the worker's reach
    const admin = await setupInventory(t);
    const preview = await uploadPreview(admin.agent, await workbookBuffer([EN_HEADER, [barcode(1), 'Milk', 6.9, 3]]));
    expect(preview.status).toBe(201);
    const batchId = preview.body.batch.id as string;
    const worker = await workerAgent();
    const before = {
      batches: await t.prisma.importBatch.count(),
      products: await t.prisma.product.count(),
      events: await t.prisma.auditEvent.count(),
    };

    const file = await workbookBuffer([EN_HEADER, [barcode(2), 'Bread', 12, 1]]);
    const responses = {
      'GET /import/template (he)': await worker.get('/api/excel/import/template').query({ lang: 'he' }),
      'GET /import/template (en)': await worker.get('/api/excel/import/template').query({ lang: 'en' }),
      'POST /import/preview': await uploadPreview(worker, file),
      'POST /import/preview (no file)': await worker.post('/api/excel/import/preview'),
      'GET /import/:id': await worker.get(`/api/excel/import/${batchId}`),
      'GET /import/:id/rows': await worker.get(`/api/excel/import/${batchId}/rows`),
      'POST /import/:id/commit': await commitImportRequest(worker, batchId, { defaultExistingAction: 'ADD_QUANTITY' }),
      'DELETE /import/:id': await worker.delete(`/api/excel/import/${batchId}`),
      'GET /export': await worker.get('/api/excel/export'),
      'GET /export?countSessionId': await worker.get('/api/excel/export').query({ countSessionId: admin.session.id, lang: 'en' }),
    };
    for (const [endpoint, res] of Object.entries(responses)) {
      expect(res.status, endpoint).toBe(403);
      expect(res.body.error.code, endpoint).toBe('FORBIDDEN');
      // no file, no workbook, nothing but the JSON error
      expect(res.headers['content-disposition'], endpoint).toBeUndefined();
    }

    // nothing was created, imported, exported or audited, and the admin's preview is untouched
    expect(await t.prisma.importBatch.count()).toBe(before.batches);
    expect(await t.prisma.product.count()).toBe(before.products);
    expect(await t.prisma.auditEvent.count()).toBe(before.events);
    expect(await t.prisma.auditEvent.count({ where: { action: { in: ['EXCEL_EXPORT', 'EXCEL_IMPORT'] } } })).toBe(0);
    expect((await t.prisma.importBatch.findUniqueOrThrow({ where: { id: batchId } })).status).toBe('PREVIEW');

    // the same calls work for the administrator
    expect((await admin.agent.get('/api/excel/import/template')).status).toBe(200);
    expect((await admin.agent.get(`/api/excel/import/${batchId}`)).status).toBe(200);
    expect((await commitImportRequest(admin.agent, batchId)).status).toBe(200);
    expect((await admin.agent.get('/api/excel/export')).status).toBe(200);
  });

  it('rejects an anonymous caller with 401, not 403', async () => {
    const anonymous = t.agent();
    for (const res of [await anonymous.get('/api/excel/import/template'), await anonymous.get('/api/excel/export'), await anonymous.post('/api/excel/import/preview')]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('refuses a worker before the upload is read (an oversized file is a 403, not a 413)', async () => {
    const worker = await workerAgent();
    const batches = await t.prisma.importBatch.count();
    let status: number | null = null;
    try {
      status = (await uploadPreview(worker, Buffer.alloc(6 * 1024 * 1024, 1))).status;
    } catch (error) {
      // A server that refuses early may reset the connection while the client is still sending the body.
      expect(String(error)).toMatch(/ECONNRESET|EPIPE/);
    }
    expect(status === null || status === 403).toBe(true); // never 413: multer did not even start reading
    expect(await t.prisma.importBatch.count()).toBe(batches);
  });

  it('a user who is demoted to worker loses access at once', async () => {
    const { user, agent } = await createUserAndLogin(t);
    expect((await agent.get('/api/excel/import/template')).status).toBe(200);
    await t.prisma.user.update({ where: { id: user.id }, data: { role: 'COUNTER' } });
    expect((await agent.get('/api/excel/import/template')).status).toBe(403);
    expect((await agent.get('/api/excel/export')).status).toBe(403);
  });

  it('puts the mount probe behind the same admin guard (app.ts mounts /api/excel with requireAdmin; auth.test.ts lists it as admin-only)', async () => {
    const worker = await workerAgent();
    expect((await worker.get('/api/excel/ping')).status).toBe(403);
    const { agent } = await createUserAndLogin(t);
    expect((await agent.get('/api/excel/ping')).status).toBe(200);
  });
});
