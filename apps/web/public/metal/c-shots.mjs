import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = dirname(fileURLToPath(import.meta.url));
const base = 'http://localhost:5173/metal';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

await page.goto(`${base}/c.html`, { waitUntil: 'networkidle' });
await page.screenshot({ path: join(out, 'c-desktop.png') });
await page.locator('.task[data-task="T-14"]').click();
await page.waitForTimeout(250);
await page.screenshot({ path: join(out, 'c-desktop-detail.png') });
await page.locator('#closeDrawer').click();

await page.setViewportSize({ width: 390, height: 844 });
await page.goto(`${base}/c.html`, { waitUntil: 'networkidle' });
await page.screenshot({ path: join(out, 'c-narrow.png') });
await page.locator('#openBoard').click();
await page.waitForTimeout(250);
await page.screenshot({ path: join(out, 'c-narrow-board.png') });

await page.setViewportSize({ width: 1280, height: 900 });
await page.goto(`${base}/index.html`, { waitUntil: 'networkidle' });
await page.screenshot({ path: join(out, 'index-switch.png') });
await page.locator('[data-embed="a.html"]').click();
await page.waitForTimeout(400);
await page.screenshot({ path: join(out, 'index-embed-a.png') });
await page.locator('[data-embed="c.html"]').click();
await page.waitForTimeout(400);
await page.screenshot({ path: join(out, 'index-embed-c.png') });

await browser.close();
console.log('SHOTS_OK');
