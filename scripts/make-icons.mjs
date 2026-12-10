// Renders the home-screen icons (PNG) from the SVG drawings in apps/web/public/icons/.
//   node scripts/make-icons.mjs
// Uses the Chromium that Playwright already installed for the e2e tests; the PNGs are committed, so this only has to run
// when a drawing changes. Output (all in apps/web/public/icons/):
//   icon-192.png, icon-512.png                   "any" purpose: rounded square, transparent corners  (icon.svg)
//   icon-maskable-192.png, icon-maskable-512.png "maskable": full-bleed, drawing inside the safe zone (icon-maskable.svg)
//   apple-touch-icon.png (180)                    iOS: full-bleed, no transparency, iOS rounds it     (icon-full.svg)
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'web', 'public', 'icons');

const jobs = [
  { svg: 'icon.svg', out: 'icon-192.png', size: 192, transparent: true },
  { svg: 'icon.svg', out: 'icon-512.png', size: 512, transparent: true },
  { svg: 'icon-maskable.svg', out: 'icon-maskable-192.png', size: 192, transparent: false },
  { svg: 'icon-maskable.svg', out: 'icon-maskable-512.png', size: 512, transparent: false },
  { svg: 'icon-full.svg', out: 'apple-touch-icon.png', size: 180, transparent: false },
];

// CHROME_PATH: use another Chromium build than the one this Playwright version wants (any recent chrome / headless shell works).
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
try {
  for (const job of jobs) {
    const svg = readFileSync(join(dir, job.svg), 'utf8');
    const page = await browser.newPage({ viewport: { width: job.size, height: job.size }, deviceScaleFactor: 1 });
    await page.setContent(
      `<!doctype html><html><body style="margin:0;background:transparent">` +
        `<div style="width:${job.size}px;height:${job.size}px">${svg.replace('<svg ', `<svg style="width:${job.size}px;height:${job.size}px;display:block" `)}</div></body></html>`,
    );
    const png = await page.screenshot({ omitBackground: job.transparent, clip: { x: 0, y: 0, width: job.size, height: job.size } });
    writeFileSync(join(dir, job.out), png);
    await page.close();
    console.log(`wrote ${job.out} (${job.size}x${job.size}, ${png.length} bytes)`);
  }
} finally {
  await browser.close();
}
