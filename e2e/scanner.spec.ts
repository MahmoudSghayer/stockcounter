import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { E2E_DIR, E2E_PORT, E2E_URL } from './playwright.config';
import { ean13, writeBarcodeY4m } from './support/barcode';

/**
 * The scanner in a real browser with Chromium's FAKE camera: the "camera" plays a generated Y4M video of an EAN-13.
 * Covers: a linked pack barcode end to end (camera → decode → /api/scan → action sheet → +6 units), an unknown barcode
 * (suggestions, "AI unavailable → manual", create, count), and the error panels (permission, busy, insecure page).
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The dev admin from the seed script (the one place that defines it). */
function adminCredentials(): { username: string; password: string } {
  const source = readFileSync(join(REPO_ROOT, 'apps', 'server', 'scripts', 'seed-dev.ts'), 'utf8');
  const username = /username: '([^']+)'/.exec(source)?.[1];
  const password = /password: '([^']+)'/.exec(source)?.[1];
  if (!username || !password) throw new Error('could not read the dev admin from seed-dev.ts');
  return { username, password };
}

async function signIn(page: Page): Promise<void> {
  const login = await page.request.post('/api/auth/login', { data: adminCredentials() });
  expect(login.ok()).toBe(true);
  await page.addInitScript(() => localStorage.setItem('sc.locale', 'en'));
  expect((await page.request.patch('/api/auth/preferences', { data: { locale: 'en' } })).ok()).toBe(true);
}

let seq = 0;
const opId = (): string => `e2e-${Date.now()}-${(seq += 1)}`;

async function createProduct(api: APIRequestContext, barcode: string, name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await api.post('/api/products', { data: { clientOpId: opId(), barcode, name, unitPriceAgorot: 490, source: 'MANUAL', method: 'MANUAL', ...extra } });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as { product: { id: string } }).product.id;
}

/**
 * A Chrome whose "camera" plays `video` (a Y4M file). The flags belong to the BROWSER, so each barcode video gets its
 * own browser; the caller closes it.
 */
async function openWithFakeCamera(video: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const browser = await chromium.launch({
    channel: process.env.E2E_CHANNEL ?? 'chrome',
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-video-capture=${video}`],
  });
  const context = await browser.newContext({ baseURL: E2E_URL, viewport: { width: 412, height: 915 }, locale: 'en-US', permissions: ['camera'] });
  return { page: await context.newPage(), close: () => browser.close() };
}

const UNIT = ean13('729100000001');
const PACK = ean13('729100000002');
const UNKNOWN = ean13('729100000009');

test.describe('the camera shows a linked 6-pack barcode', () => {
  const video = writeBarcodeY4m(join(E2E_DIR, 'video', 'pack.y4m'), PACK);

  test('scans it, opens the sheet for the pack and adds ONE PACK = +6 units', async () => {
    const { page, close } = await openWithFakeCamera(video);
    try {
      await packFlow(page);
    } finally {
      await close();
    }
  });

  async function packFlow(page: Page): Promise<void> {
    await signIn(page);
    const productId = await createProduct(page.request, UNIT, 'Beer 330ml');
    const link = await page.request.post(`/api/products/${productId}/barcodes`, { data: { clientOpId: opId(), barcode: PACK, unitsPerScan: 6, label: '6-pack' } });
    expect(link.ok()).toBe(true);

    const started = Date.now();
    await page.goto('/scanner');
    const sheet = page.getByRole('dialog');
    await expect(page.getByTestId('scan-with-photo')).toHaveCount(0); // the phone's own camera app is never offered: it is a barcode scanner
    await expect(sheet.getByText(/Pack barcode scanned: 6-pack \(×6\)/)).toBeVisible({ timeout: 30_000 });
    test.info().annotations.push({ type: 'camera-to-sheet', description: `${Date.now() - started} ms from opening the page to the action sheet` });
    console.log(`camera-to-sheet: ${Date.now() - started} ms`);
    await expect(sheet.getByRole('heading', { name: 'Beer 330ml' })).toBeVisible();

    await sheet.getByRole('button', { name: /\+1 pack \(6 units\)/ }).click();
    await expect(page.getByText('+6 · Beer 330ml · total 6')).toBeVisible();

    // The server's truth: quantity 6, a camera scan, one QTY_ADD that records the pack multiplier.
    const product = (await (await page.request.get(`/api/products/${productId}`)).json()) as { product: { quantity: number } };
    expect(product.product.quantity).toBe(6);
    const audit = (await (await page.request.get(`/api/audit?productId=${productId}&pageSize=50`)).json()) as {
      items: Array<{ action: string; method: string | null; unitsPerScan: number | null; qtyDelta: number | null; barcode: string | null }>;
    };
    expect(audit.items.find((e) => e.action === 'BARCODE_SCAN')).toMatchObject({ method: 'CAMERA', barcode: PACK, unitsPerScan: 6 });
    expect(audit.items.find((e) => e.action === 'QTY_ADD')).toMatchObject({ unitsPerScan: 6, qtyDelta: 6, barcode: PACK });
  }
});

test.describe('the camera shows a barcode nobody has counted yet', () => {
  const video = writeBarcodeY4m(join(E2E_DIR, 'video', 'unknown.y4m'), UNKNOWN);

  test('offers the unknown-product flow; AI is unavailable so the details are typed; then it is counted', async () => {
    const { page, close } = await openWithFakeCamera(video);
    try {
      await unknownFlow(page);
    } finally {
      await close();
    }
  });

  async function unknownFlow(page: Page): Promise<void> {
    await signIn(page);
    await page.goto('/scanner');

    const sheet = page.getByRole('dialog');
    await expect(sheet.getByRole('heading', { name: 'New product' })).toBeVisible({ timeout: 30_000 });
    await expect(sheet.getByText(UNKNOWN)).toBeVisible();
    // Ollama is not running in this test: the AI step degrades to manual entry, gracefully.
    await expect(sheet.getByText(/Photo recognition is not available right now/)).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Photograph the product' })).toHaveCount(0);

    await sheet.getByRole('button', { name: 'Enter the details by hand' }).click();
    await sheet.getByLabel('Product name').fill('Tahini 250g');
    await sheet.getByLabel(/Price per unit/).fill('12.50');
    await sheet.getByRole('button', { name: /^1\/1/ }).click(); // the unit of measure must be confirmed (1/1 is only the highlighted default)
    await sheet.getByRole('button', { name: 'Save product' }).click();

    // Straight on to the quantity step for the new product.
    await expect(sheet.getByRole('heading', { name: 'Tahini 250g' })).toBeVisible();
    await sheet.getByRole('button', { name: '+1', exact: true }).click();
    await expect(page.getByText('+1 · Tahini 250g · total 1')).toBeVisible();

    const found = (await (await page.request.get(`/api/products/by-barcode/${UNKNOWN}`)).json()) as {
      product: { name: string; quantity: number; unitPriceAgorot: number; source: string };
    };
    expect(found.product).toMatchObject({ name: 'Tahini 250g', quantity: 1, unitPriceAgorot: 1250, source: 'SCAN' });
  }
});

/** Make getUserMedia fail like a real browser does for each cause, so the panels are checked whatever camera this PC has. */
async function failCamera(page: Page, errorName: string): Promise<void> {
  await page.addInitScript((name) => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('simulated', name));
  }, errorName);
}

test.describe('camera error states tell the person what to do', () => {
  test('permission denied: how to allow the camera on Android and iPhone, and typing still works', async ({ page }) => {
    await signIn(page);
    await failCamera(page, 'NotAllowedError');
    await page.goto('/scanner');
    const alert = page.getByRole('alert');
    await expect(alert.getByText('The camera is not allowed')).toBeVisible();
    await expect(alert.getByText(/Android \(Chrome\)/)).toBeVisible();
    await expect(alert.getByText(/iPhone \(Safari\)/)).toBeVisible();
    await expect(alert.getByRole('button', { name: 'Try again' })).toBeVisible();

    await page.getByRole('button', { name: 'Type a barcode' }).click();
    await page.getByLabel('Barcode', { exact: true }).fill(UNIT);
    await page.getByRole('button', { name: 'Look up' }).click();
    await expect(page.getByRole('dialog')).toBeVisible(); // FOUND (created by the first test) or the unknown-product sheet
  });

  test('camera busy and no camera each get their own message', async ({ page }) => {
    await signIn(page);
    await failCamera(page, 'NotReadableError');
    await page.goto('/scanner');
    await expect(page.getByRole('alert').getByText('The camera is in use')).toBeVisible();

    await page.unrouteAll();
    const second = await page.context().newPage();
    await failCamera(second, 'NotFoundError');
    await second.goto('/scanner');
    await expect(second.getByRole('alert').getByText('No camera found')).toBeVisible();
  });

});

/** This PC's Wi-Fi/Ethernet address: a plain-http origin that is NOT localhost, so the browser treats it as insecure (like a phone does). */
function lanAddress(): string | undefined {
  return Object.values(networkInterfaces())
    .flat()
    .find((i) => i && !i.internal && i.family === 'IPv4' && !i.address.startsWith('169.254.'))?.address;
}

const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

/** Log in on BOTH hosts (cookies are per host): localhost for the setup calls, the LAN address for the page under test. */
async function signInEverywhere(page: Page, origin: string): Promise<void> {
  await signIn(page);
  expect((await page.request.post(`${origin}/api/auth/login`, { data: adminCredentials() })).ok()).toBe(true);
}

test.describe('the plain-http address phones use: no live camera, typing the barcode is the way in', () => {
  const lan = lanAddress();
  test.skip(!lan, 'this PC has no LAN address');
  const origin = `http://${lan ?? 'localhost'}:${E2E_PORT}`;
  const HALVA = ean13('729100000321');

  test('no photo path: the page says live scanning needs the secure address, and a typed barcode is looked up, counted and audited', async ({ page }) => {
    await signInEverywhere(page, origin);
    const productId = await createProduct(page.request, HALVA, 'Halva 350g');
    await page.goto(`${origin}/scanner`);

    // not a secure context: no live camera, no photo button, no file input, but a clear note and the typing form
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
    await expect(page.getByTestId('insecure-card')).toContainText('ask your admin');
    await expect(page.getByTestId('scanner-video')).toHaveCount(0);
    await expect(page.getByTestId('open-camera')).toHaveCount(0);
    await expect(page.locator('input[type="file"]')).toHaveCount(0);
    // live updates work over plain http (Socket.IO: polling, upgraded to a WebSocket where it can)
    await expect(page.getByRole('status', { name: 'Live updates connected' })).toBeVisible({ timeout: 20_000 });

    await page.getByLabel('Barcode', { exact: true }).fill(HALVA);
    await page.getByRole('button', { name: 'Look up' }).click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByRole('heading', { name: 'Halva 350g' })).toBeVisible({ timeout: 30_000 });
    await sheet.getByRole('button', { name: '+1', exact: true }).click();
    await expect(page.getByText('+1 · Halva 350g · total 1')).toBeVisible();

    const product = (await (await page.request.get(`/api/products/${productId}`)).json()) as { product: { quantity: number } };
    expect(product.product.quantity).toBe(1);
    const audit = (await (await page.request.get(`/api/audit?productId=${productId}&pageSize=50`)).json()) as { items: Array<{ action: string; method: string | null }> };
    expect(audit.items.find((e) => e.action === 'BARCODE_SCAN')).toMatchObject({ method: 'MANUAL' });
  });

  test('a typed unknown barcode opens the new-product flow WITHOUT an AI photo step, then the quantity step', async ({ page }) => {
    const code = ean13('729100000654');
    await signInEverywhere(page, origin);
    await page.goto(`${origin}/scanner`);
    await page.getByLabel('Barcode', { exact: true }).fill(code);
    await page.getByRole('button', { name: 'Look up' }).click();
    const sheet = page.getByRole('dialog');
    await expect(sheet.getByRole('heading', { name: 'New product' })).toBeVisible({ timeout: 30_000 });
    await expect(sheet.getByText(code)).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Photograph the product' })).toHaveCount(0);
    await sheet.getByRole('button', { name: 'Enter the details by hand' }).click();
    await sheet.getByLabel('Product name').fill('Olives 500g');
    await sheet.getByLabel(/Price per unit/).fill('14.90');
    await sheet.getByRole('button', { name: /^Unit/ }).click();
    await sheet.getByRole('button', { name: 'Save product' }).click();
    await expect(sheet.getByRole('heading', { name: 'Olives 500g' })).toBeVisible();
  });

  test('live updates survive a blocked WebSocket (they fall back to long-polling)', async ({ page }) => {
    await signInEverywhere(page, origin);
    await page.addInitScript(() => {
      window.WebSocket = class {
        constructor() {
          throw new Error('WebSocket is blocked on this network');
        }
      } as unknown as typeof WebSocket;
    });
    const polls: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/socket.io/') && r.url().includes('transport=polling')) polls.push(r.method());
    });
    await page.goto(`${origin}/scanner`);
    await expect(page.getByRole('status', { name: 'Live updates connected' })).toBeVisible({ timeout: 20_000 });
    expect(polls.length).toBeGreaterThan(0);
  });

  test.describe('Android Chrome', () => {
    test.use({ userAgent: ANDROID_CHROME });

    test('gets the "Enable live scanning" card with the exact address to paste, above the typing form', async ({ page }) => {
      await signInEverywhere(page, origin);
      await page.goto(`${origin}/scanner`);
      await expect(page.getByText('Enable live scanning (1-minute setup)')).toBeVisible();
      await expect(page.getByLabel('1. Copy this address')).toHaveValue(origin);
      await expect(page.getByLabel(/2\. In Chrome, open this page/)).toHaveValue('chrome://flags/#unsafely-treat-insecure-origin-as-secure');
      await expect(page.getByLabel('Barcode', { exact: true })).toBeVisible();
      // no clipboard API on http: Copy falls back and never breaks the page
      await page.getByRole('button', { name: 'Copy' }).first().click();
      await expect(page.getByLabel('Barcode', { exact: true })).toBeVisible();
    });

    test('on a secure origin (localhost) the card is gone and live scanning is attempted instead', async ({ page }) => {
      await signIn(page);
      await failCamera(page, 'NotFoundError');
      await page.goto('/scanner');
      await expect(page.getByText('Enable live scanning (1-minute setup)')).toHaveCount(0);
      await expect(page.getByRole('alert').getByText('No camera found')).toBeVisible();
      await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible(); // the way on from a camera error (never the phone's camera app)
    });
  });
});
