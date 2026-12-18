import { chromium } from 'playwright';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = dirname(fileURLToPath(import.meta.url));
const base = 'http://localhost:5173/metal';
const log = [];

async function checkAsset(page, path) {
  const res = await page.request.get(`${base}/${path}`, {
    headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
  });
  const ct = res.headers()['content-type'] || '';
  const body = await res.text();
  const info = {
    path,
    status: res.status(),
    contentType: ct,
    bytes: Buffer.byteLength(body),
    looksLikeHtml: /^\s*</.test(body),
    sample: body.slice(0, 80).replace(/\s+/g, ' '),
  };
  log.push(JSON.stringify(info));
  return info;
}

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  extraHTTPHeaders: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' },
});
const page = await context.newPage();

// From unified index entry
await page.goto(`${base}/index.html?nocache=${Date.now()}`, { waitUntil: 'networkidle' });
await page.locator('a[href="./b.html"]').click();
await page.waitForLoadState('networkidle');

const css = await checkAsset(page, 'b.css');
const js = await checkAsset(page, 'b.js');
const aCss = await checkAsset(page, 'a.css');
const aJs = await checkAsset(page, 'a.js');

const styled = await page.evaluate(() => {
  const body = getComputedStyle(document.body);
  return {
    bg: body.backgroundColor,
    font: body.fontFamily,
    hasBBody: document.body.classList.contains('b-body'),
    threadKids: document.querySelectorAll('#bThread > *').length,
    lanes: document.querySelectorAll('#bLanes > *').length,
  };
});
log.push('b-styled ' + JSON.stringify(styled));

// Open T-14, close, reopen
const t14 = page.locator('[data-task="T-14"]').first();
await t14.click();
await page.waitForTimeout(300);
const open1 = await page.locator('#bModal:not([hidden]), .b-modal:not([hidden]), [aria-hidden="false"]').count();
log.push('open1=' + open1);
await page.screenshot({ path: join(out, 'verify-b-t14-open.png') });

// close
const closeBtn = page.locator('#bModal button, .b-sheet button, [aria-label*="关闭"], button:has-text("关闭")').first();
if (await closeBtn.count()) await closeBtn.click().catch(() => {});
else await page.keyboard.press('Escape');
await page.waitForTimeout(200);
await t14.click();
await page.waitForTimeout(300);
const open2 = await page.locator('#bModal:not([hidden]), .b-modal:not([hidden])').count();
log.push('open2=' + open2);
await page.screenshot({ path: join(out, 'verify-b-t14-reopen.png') });

// A quick check too
await page.goto(`${base}/a.html?nocache=${Date.now()}`, { waitUntil: 'networkidle' });
const aStyled = await page.evaluate(() => ({
  bg: getComputedStyle(document.body).backgroundColor,
  thread: document.querySelectorAll('#aThread > *').length,
  tasks: document.querySelectorAll('[data-task]').length,
}));
log.push('a-styled ' + JSON.stringify(aStyled));
await page.locator('[data-task="T-14"]').first().click();
await page.waitForTimeout(250);
await page.screenshot({ path: join(out, 'verify-a-t14-open.png') });

await browser.close();

const cssOk = css.status === 200 && /css/i.test(css.contentType) && css.bytes > 1000 && !css.looksLikeHtml;
const jsOk = js.status === 200 && /javascript|ecmascript/i.test(js.contentType) && js.bytes > 1000 && !js.looksLikeHtml;
console.log(log.join('\n'));
console.log(cssOk && jsOk && styled.threadKids > 0 ? 'T13_VERIFY_PASS' : 'T13_VERIFY_FAIL');
process.exit(cssOk && jsOk && styled.threadKids > 0 ? 0 : 1);
