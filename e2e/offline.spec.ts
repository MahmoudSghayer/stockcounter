import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { ean13 } from './support/barcode';

/**
 * Offline scanning in a real browser: the phone loses its connection (Playwright's `setOffline` fires the browser's real
 * `offline` event and fails every request), the worker keeps scanning, and everything arrives once the connection is back —
 * counted once. Typing the barcode stands in for the camera (the offline logic is the same for camera, scanner gun and typing).
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function adminCredentials(): { username: string; password: string } {
  const source = readFileSync(join(REPO_ROOT, 'apps', 'server', 'scripts', 'seed-dev.ts'), 'utf8');
  const username = /username: '([^']+)'/.exec(source)?.[1];
  const password = /password: '([^']+)'/.exec(source)?.[1];
  if (!username || !password) throw new Error('could not read the dev admin from seed-dev.ts');
  return { username, password };
}

async function signIn(page: Page): Promise<void> {
  expect((await page.request.post('/api/auth/login', { data: adminCredentials() })).ok()).toBe(true);
  await page.addInitScript(() => localStorage.setItem('sc.locale', 'en'));
  expect((await page.request.patch('/api/auth/preferences', { data: { locale: 'en' } })).ok()).toBe(true);
  // No live camera in this test: the typed entry is the way in, whatever camera this PC has.
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('simulated', 'NotFoundError'));
  });
}

let seq = 0;
const opId = (): string => `e2e-offline-${Date.now()}-${(seq += 1)}`;

async function createProduct(api: APIRequestContext, barcode: string, name: string): Promise<string> {
  const res = await api.post('/api/products', { data: { clientOpId: opId(), barcode, name, unitPriceAgorot: 490, source: 'MANUAL', method: 'MANUAL', unitLabel: '1/1' } });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { product: { id: string } }).product.id;
}

async function quantityOf(api: APIRequestContext, productId: string): Promise<number> {
  return ((await (await api.get(`/api/products/${productId}`)).json()) as { product: { quantity: number } }).product.quantity;
}

/** Type a barcode into the manual entry and look it up. */
async function typeBarcode(page: Page, barcode: string): Promise<void> {
  const field = page.getByLabel('Barcode', { exact: true });
  if (!(await field.isVisible())) await page.getByRole('button', { name: 'Type a barcode' }).click();
  await field.fill(barcode);
  await page.getByRole('button', { name: 'Look up' }).click();
}

const KNOWN = ean13('729200000001');
const NEW_BARCODE = ean13('729200000009');

test.describe('scanning without a connection', () => {
  test('keeps counting offline, then sends everything once when the connection is back', async ({ page, context }) => {
    await signIn(page);
    const productId = await createProduct(page.request, KNOWN, 'Offline Beer');

    // The page opens online and takes its copy of the products (the one thing it needs before the connection goes).
    const copied = page.waitForResponse((r) => r.url().includes('/api/products/snapshot') && r.ok());
    await page.goto('/scanner');
    await copied;
    const badge = page.getByTestId('connection-badge');
    await expect(badge).toHaveAttribute('data-state', 'online');

    // The connection drops.
    await context.setOffline(true);
    await expect(badge).toHaveAttribute('data-state', 'offline');
    await expect(page.getByTestId('scanner-offline-banner')).toBeVisible();

    // +1, then +1 again, then a custom number: all kept on the phone, the total grows by itself, nothing is lost.
    await typeBarcode(page, KNOWN);
    const sheet = page.getByRole('dialog');
    await sheet.getByRole('button', { name: 'More options' }).click();
    await expect(sheet.getByRole('button', { name: 'Set counted quantity' })).toBeDisabled(); // online-only
    await expect(sheet.getByRole('button', { name: 'Correct quantity' })).toBeDisabled();
    await expect(sheet.getByTestId('offline-online-only')).toBeVisible();
    await sheet.getByTestId('quick-plus-one').click();
    await expect(page.getByText('+1 · Offline Beer · total 1 (waiting to send)')).toBeVisible();

    await typeBarcode(page, KNOWN);
    await expect(page.getByRole('dialog').getByTestId('pending-marker')).toContainText('+1'); // the sheet shows what is waiting
    await page.getByRole('dialog').getByTestId('quick-plus-one').click();
    await expect(page.getByText('+1 · Offline Beer · total 2 (waiting to send)')).toBeVisible();

    await typeBarcode(page, KNOWN);
    await page.getByRole('dialog').getByLabel('Another amount').fill('3');
    await page.getByRole('dialog').getByTestId('quick-add').click();
    await expect(page.getByText('+3 · Offline Beer · total 5 (waiting to send)')).toBeVisible();

    // An unknown barcode is saved with a count, for identifying later.
    await typeBarcode(page, NEW_BARCODE);
    await page.getByTestId('offline-unknown-save').click();
    await expect(badge).toContainText('Offline · 4'); // three counts and the unknown barcode (on the "to identify" list) wait

    // The server has seen none of it.
    expect(await quantityOf(page.request, productId)).toBe(0);

    // The panel lists what waits.
    await badge.click();
    await expect(page.getByTestId('sync-waiting-list').getByText('+3 · Offline Beer')).toBeVisible();
    await expect(page.getByTestId('sync-identify-list')).toContainText(NEW_BARCODE);
    await page.getByRole('button', { name: 'Close' }).last().click();

    // The connection returns: it all goes by itself, in order, once.
    await context.setOffline(false);
    await expect.poll(() => quantityOf(page.request, productId), { timeout: 30_000 }).toBe(5);
    // The three counts are gone from the queue; the unknown barcode keeps the badge on "waiting: 1" until someone identifies it.
    await expect(badge).toContainText('Waiting to send: 1', { timeout: 30_000 });

    // Counted once even though the page may have retried (same clientOpId): the audit log has exactly three ADD events.
    const audit = (await (await page.request.get(`/api/audit?productId=${productId}&pageSize=50`)).json()) as {
      items: Array<{ action: string; qtyDelta: number | null; meta?: { countedAt?: string } | null }>;
    };
    const adds = audit.items.filter((e) => e.action === 'QTY_ADD');
    expect(adds.map((e) => e.qtyDelta).sort()).toEqual([1, 1, 3]);
    for (const add of adds) expect(add.meta?.countedAt).toBeTruthy(); // the moment of the tap is kept

    // The unknown barcode is still waiting to be identified: nothing was dropped, and nothing was invented.
    await badge.click();
    await expect(page.getByTestId('sync-identify-list')).toContainText(NEW_BARCODE);
    await expect(page.getByTestId('identify-start')).toBeEnabled();
    expect((await page.request.get(`/api/products/by-barcode/${NEW_BARCODE}`)).status()).toBe(404);
  });

  test('the waiting counts survive a reload and are sent after it', async ({ page }) => {
    await signIn(page);
    const barcode = ean13('729200000002');
    const productId = await createProduct(page.request, barcode, 'Reload Beer');

    const copied = page.waitForResponse((r) => r.url().includes('/api/products/snapshot') && r.ok());
    await page.goto('/scanner');
    await copied;
    const badge = page.getByTestId('connection-badge');

    // Only the counting call fails (the server "does not answer" for it): the page itself still loads after a reload.
    await page.route('**/api/products/*/quantity', (route) => route.abort('connectionreset'));
    await typeBarcode(page, barcode);
    await page.getByRole('dialog').getByTestId('quick-plus-one').click();
    await expect(page.getByText(/\+1 · Reload Beer · total 1 \(waiting to send\)/)).toBeVisible();
    await expect(badge).toContainText('1');
    expect(await quantityOf(page.request, productId)).toBe(0);

    await page.reload();
    await expect(page.getByTestId('connection-badge')).toContainText('1'); // still waiting after the reload (kept in IndexedDB)

    await page.unroute('**/api/products/*/quantity');
    await page.getByTestId('connection-badge').click();
    await page.getByTestId('sync-now').click();
    await expect.poll(() => quantityOf(page.request, productId), { timeout: 30_000 }).toBe(1);
    await expect(page.getByTestId('connection-badge')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
  });
});
