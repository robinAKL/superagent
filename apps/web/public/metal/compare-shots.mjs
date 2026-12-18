import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = dirname(fileURLToPath(import.meta.url));
const base = 'http://localhost:5173/metal';
const viewport = { width: 1440, height: 900 };

async function openTask(page, version) {
  // Prefer T-14; fall back to first task-like control.
  const candidates = [
    '.task[data-task="T-14"]',
    '[data-task="T-14"]',
    'button:has-text("T-14")',
    'text=T-14',
    '.task',
    '[data-task]',
  ];
  for (const sel of candidates) {
    const loc = page.locator(sel).first();
    if (await loc.count()) {
      await loc.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(250);
      return sel;
    }
  }
  return 'none';
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport });

for (const id of ['a', 'b', 'c']) {
  await page.goto(`${base}/${id}.html`, { waitUntil: 'networkidle' });
  // Scroll message stream to bottom so the latest shared context is visible.
  const stream = page.locator('.stream, .a-thread, .b-thread, main [aria-live], .stage .stream').first();
  if (await stream.count()) await stream.evaluate((el) => { el.scrollTop = el.scrollHeight; }).catch(() => {});
  const used = await openTask(page, id);
  await page.screenshot({ path: join(out, `compare-${id}-desktop.png`) });
  console.log(id, 'taskSelector=', used);
}

await browser.close();
console.log('COMPARE_OK');
