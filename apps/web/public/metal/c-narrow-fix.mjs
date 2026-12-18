import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = dirname(fileURLToPath(import.meta.url));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
await page.goto(`http://localhost:5173/metal/c.html?v=${Date.now()}`, { waitUntil: 'networkidle' });

const boardBtn = page.locator('#openBoard');
const box = await boardBtn.boundingBox();
const groupTitle = await page.locator('.group-item.active .g-title').innerText();
console.log('boardBtn', box);
console.log('groupTitle', groupTitle);

await page.screenshot({ path: join(out, 'c-narrow-chat.png') });
await boardBtn.click();
await page.waitForTimeout(250);
await page.screenshot({ path: join(out, 'c-narrow-board-open.png') });

const ok = box && box.width >= 100 && box.height >= 40 && groupTitle.includes('Superagent');
console.log(ok ? 'NARROW_FIX_OK' : 'NARROW_FIX_FAIL');
await browser.close();
process.exit(ok ? 0 : 1);
