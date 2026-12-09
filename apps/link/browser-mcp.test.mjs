import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundBrowser, PERSON_SAID_NOTE, SIGN_IN_PAGE, TOOLS, findBrowser, handle, launchOutsideTask, openForSignIn, requestSignIn, roomHeard, roomUpload, runningBrowser, screenshotPath, takeSignInRequest, uploadPaths, webUrl, windowsCommandLine } from './browser-mcp.mjs';

describe('background browser: rules', () => {
  it('opens only web pages', () => {
    assert.equal(webUrl('https://www.google.com'), 'https://www.google.com/');
    assert.equal(webUrl(' http://127.0.0.1:8080/a '), 'http://127.0.0.1:8080/a');
    for (const bad of ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'chrome://settings', 'data:text/html,x', 'not a url', '']) {
      assert.equal(webUrl(bad), null, bad);
    }
  });

  it('keeps screenshots inside the project folder', () => {
    const folder = join(tmpdir(), 'project');
    assert.equal(screenshotPath(folder, '../../evil.png'), join(folder, 'evil.png'));
    assert.equal(screenshotPath(folder, 'result'), join(folder, 'result.png'));
    assert.ok(screenshotPath(folder, '').startsWith(join(folder, 'screenshot-')));
  });

  it('prefers Chrome, falls back to Edge, and finds nothing on a bare machine', () => {
    const env = { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\LA' };
    const edge = join('C:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    const chrome = join('C:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe');
    assert.equal(findBrowser(env, (path) => path === edge || path === chrome), chrome);
    assert.equal(findBrowser(env, (path) => path === edge), edge);
    assert.equal(findBrowser(env, () => false), null);
  });

  it('lists its tools over MCP and reports a failed call as a tool error, not a crash', async () => {
    const listed = await handle({ id: 1, method: 'tools/list' }, null, tmpdir());
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), TOOLS.map((tool) => tool.name));
    const refused = await handle({ id: 2, method: 'tools/call', params: { name: 'browser_open', arguments: { url: 'file:///etc/passwd' } } },
      new BackgroundBrowser({ executable: null, profile: tmpdir() }), tmpdir());
    assert.equal(refused.result.isError, true);
    assert.match(refused.result.content[0].text, /http or https/);
  });
});

describe('employee browser window', () => {
  it('shows a window when asked, and runs headless otherwise; both are driven the same way', async () => {
    const started = [];
    const launch = (file, args) => { started.push(args); throw new Error('stop here'); };
    const profile = join(tmpdir(), 'superagent-visible-profile');
    for (const visible of [true, false]) {
      await assert.rejects(new BackgroundBrowser({ executable: 'chrome.exe', profile, visible, launch }).read(), /stop here/);
    }
    assert.equal(started[0].includes('--headless=new'), false);
    assert.equal(started[1].includes('--headless=new'), true);
    for (const args of started) assert.ok(args.includes('--remote-debugging-port=0'));
  });
});

describe('employee browser for signing in', () => {
  it('opens a plain window (no remote debugging, so Google accepts the sign-in), waits while a task drives the browser, and replaces one a finished task left open', async () => {
    const launched = [];
    const launch = (file, args) => { launched.push([file, args]); return { unref() {} }; };
    const profile = await mkdtemp(join(tmpdir(), 'superagent-signin-'));
    const none = async () => { throw new Error('nothing running'); };
    assert.equal(await openForSignIn({ executable: 'chrome.exe', profile, launch, inUse: () => false, request: none }), 'opened');
    assert.deepEqual(launched[0], ['chrome.exe', [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--new-window', SIGN_IN_PAGE]]);
    assert.ok(!launched[0][1].some((arg) => /remote-debugging|headless|automation/.test(arg)), 'a person signs in to a plain window nothing drives');
    assert.equal(await openForSignIn({ executable: 'chrome.exe', profile, launch, inUse: () => false, request: none, url: 'javascript:alert(1)' }), 'opened');
    assert.equal(launched[1][1].at(-1), SIGN_IN_PAGE);
    // The sign-in window is already open: the browser opens another window of it. A task driving it keeps it.
    assert.equal(await openForSignIn({ executable: 'chrome.exe', profile, launch, inUse: () => true, busy: () => false, request: none }), 'opened');
    assert.equal(await openForSignIn({ executable: 'chrome.exe', profile, launch, inUse: () => true, busy: () => true, request: none }), 'busy');
    assert.equal(await openForSignIn({ executable: null, profile, launch }), 'missing');
    assert.equal(launched.length, 3);
    // Link opening it for a report (again: false) leaves a sign-in window that is already open alone.
    assert.equal(await openForSignIn({ executable: 'chrome.exe', profile, launch, inUse: () => true, busy: () => false, request: none, again: false }), 'opened');
    assert.equal(launched.length, 3);
    assert.equal(await openForSignIn({ executable: 'chrome.exe', profile, launch, inUse: () => false, request: none, again: false }), 'opened');
    assert.equal(launched.length, 4);
    launched.pop();

    // A task is driving the browser (with debugging) now: it keeps it.
    writeFileSync(join(profile, 'DevToolsActivePort'), '9333\n/devtools/browser/x');
    const running = async () => ({ json: async () => ({ 'User-Agent': 'Mozilla/5.0 Chrome/140' }) });
    assert.equal(await openForSignIn({ executable: 'chrome.exe', profile, launch, request: running, busy: () => true }), 'busy');
    assert.equal(launched.length, 3);
    // A finished task left it open (a window or headless): it is closed and a plain window opens on the same profile.
    let up = true;
    const leftOpen = async () => {
      if (!up) throw new Error('closed');
      return { json: async () => ({ 'User-Agent': 'Mozilla/5.0 Chrome/140' }) };
    };
    const replaced = await openForSignIn({
      executable: 'chrome.exe', profile, launch, request: leftOpen, inUse: () => false, busy: () => false, sleep: async () => { up = false; },
    });
    assert.equal(replaced, 'opened');
    assert.equal(launched.length, 4);
    assert.ok(!launched[3][1].some((arg) => /remote-debugging|headless/.test(arg)), 'the person gets a plain window');
    assert.equal(existsSync(join(profile, 'DevToolsActivePort')), false, 'the next task does not look for the closed one');
    await rm(profile, { recursive: true, force: true });
  });
});

describe('the employees\' browser outlives the task', () => {
  it('on Windows starts through a launcher that exits, so stopping the task\'s process tree leaves it running', { skip: process.platform !== 'win32' }, async () => {
    const keep = 'setInterval(() => {}, 1000)';
    const task = spawn(process.execPath, ['--input-type=module', '-e',
      `import { launchOutsideTask } from ${JSON.stringify(new URL('./browser-mcp.mjs', import.meta.url).href)};`
      + `const child = launchOutsideTask(process.execPath, ['-e', ${JSON.stringify(keep)}], { windowsHide: true });`
      + `console.log(child.pid); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const pid = Number(await new Promise((ok) => task.stdout.once('data', (data) => ok(String(data).trim()))));
    assert.ok(pid > 0);
    spawnSync('taskkill', ['/PID', String(task.pid), '/T', '/F'], { stdio: 'ignore' });
    await new Promise((ok) => setTimeout(ok, 500));
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    try { process.kill(pid); } catch { /* gone */ }
    assert.equal(alive, true, 'the browser survived taskkill /T of the task');
  });

  it('reports a launcher that could not start it, and watches the started browser for a stop while starting', async () => {
    assert.throws(() => launchOutsideTask('chrome.exe', [], {}, { platform: 'win32', run: () => ({ stdout: '', stderr: 'ENOENT' }) }), /could not be started\. ENOENT/);
    let alive = true;
    const child = launchOutsideTask('chrome.exe', ['--x'], {}, { platform: 'win32', run: () => ({ stdout: '4242' }), alive: () => alive });
    assert.equal(child.pid, 4242);
    const stopped = new Promise((ok) => child.once('exit', ok));
    alive = false;
    // The watch timer is unref'd (it must not keep Link alive): hold the event loop open while waiting for it.
    const hold = setInterval(() => {}, 50);
    try { await stopped; } finally { clearInterval(hold); }
  });
});

describe('the employees\' window stays', () => {
  it('knows a running employees\' browser from a stale port file', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'superagent-running-'));
    assert.equal(await runningBrowser(profile), null);
    writeFileSync(join(profile, 'DevToolsActivePort'), '9444\n/devtools/browser/y');
    assert.equal(await runningBrowser(profile, async () => { throw new Error('refused'); }), null);
    assert.deepEqual(await runningBrowser(profile, async () => ({ json: async () => ({ 'User-Agent': 'Chrome/140' }) })), { port: 9444, headless: false });
    await rm(profile, { recursive: true, force: true });
  });
});

const executable = findBrowser();

describe('background browser: a real headless browser', { skip: executable ? false : 'no Chrome or Edge on this machine' }, () => {
  // YouTube Studio with unsaved edits: leaving shows "Leave site?", and until it is answered the page takes nothing.
  // The employee hung on every call; now each one says what the dialog is, and the employee answers it.
  it('says when a "Leave site?" dialog holds the page, and the employee answers it: stay and save, or leave', { timeout: 60_000 }, async (t) => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (req.url === '/other') return res.end('<title>别处</title><h1>到了别处</h1>');
      res.end(`<title>频道设置</title><input name="name" placeholder="频道名称"><button id="save">Publish</button><p id="state"></p>
<script>let dirty = false;
document.querySelector('input').addEventListener('input', () => { dirty = true; });
document.getElementById('save').onclick = () => { dirty = false; document.getElementById('state').innerText = '已保存'; };
addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });</script>`);
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = await mkdtemp(join(tmpdir(), 'superagent-dialog-'));
    const profile = join(folder, 'profile');
    let browser = new BackgroundBrowser({ executable, profile });
    t.after(async () => { await browser.quit().catch(() => {}); server.close(); await rm(folder, { recursive: true, force: true }).catch(() => {}); });

    await browser.open(base + '/');
    await browser.click({ selector: 'input[name=name]' }); // a person's click: the page may now ask before it is left
    await browser.type({ selector: 'input[name=name]', value: 'Agent Room' });
    // Leaving with unsaved changes: told at once, not left hanging.
    const started = Date.now();
    await assert.rejects(browser.open(base + '/other'), /Leave site\?[\s\S]*"Leave" or "Cancel"/);
    assert.ok(Date.now() - started < 15_000);
    await assert.rejects(browser.type({ selector: 'input[name=name]', value: 'x' }), /Leave site\?/);
    const held = await browser.read();
    assert.equal(held.dialog.type, 'beforeunload');
    assert.deepEqual(held.dialog.buttons, ['Leave', 'Cancel']);
    await assert.rejects(browser.click({ text: 'Publish' }), /Leave site\?/);
    // Stay, save, then leave freely.
    const stayed = await browser.click({ text: 'Cancel' });
    assert.equal(stayed.title, '频道设置');
    assert.equal(stayed.answeredDialog.pressed, 'Cancel');
    const saved = await browser.click({ text: 'Publish' });
    assert.match(saved.text, /已保存/);
    assert.equal((await browser.open(base + '/other')).title, '别处');
    // Or leave without saving, when that is right.
    await browser.open(base + '/');
    await browser.click({ selector: 'input[name=name]' });
    await browser.type({ selector: 'input[name=name]', value: 'draft' });
    await assert.rejects(browser.open(base + '/other'), /Leave site\?/);
    const left = await browser.click({ text: 'Leave' });
    assert.equal(left.title, '别处');

    // A task that ends with the dialog up answers it "Cancel": the next task finds the page as it was, not frozen.
    await browser.open(base + '/');
    await browser.click({ selector: 'input[name=name]' });
    await browser.type({ selector: 'input[name=name]', value: 'kept' });
    await assert.rejects(browser.open(base + '/other'), /Leave site\?/);
    await browser.release();
    browser = new BackgroundBrowser({ executable, profile });
    const next = await browser.read();
    assert.equal(next.title, '频道设置');
    assert.ok(!next.dialog);

    // One left open anyway (Link stopped mid-task): seen as such at once, and "Leave" goes on in a new tab.
    await assert.rejects(browser.open(base + '/other'), /Leave site\?/);
    browser.close();
    browser = new BackgroundBrowser({ executable, profile });
    const orphan = await browser.read();
    assert.equal(orphan.dialog.type, 'unknown');
    await assert.rejects(browser.click({ text: 'Cancel' }), /desktop tools/);
    const fresh = await browser.click({ text: 'Leave' });
    assert.equal(fresh.answeredDialog.pressed, 'Leave');
    assert.equal((await browser.open(base + '/other')).title, '别处');
  });

  it('opens a page, types and submits a form, clicks a link and saves a screenshot without any screen', { timeout: 60_000 }, async (t) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (url.pathname === '/search') return res.end(`<title>结果</title><p>你搜索了：${url.searchParams.get('q')}</p><a href="/done">下一页</a>`);
      if (url.pathname === '/done') return res.end('<title>完成</title><h1>到了下一页</h1>');
      res.end('<title>询价单</title><h1>欢迎</h1><form action="/search"><input name="q" placeholder="搜索"><button>搜索</button></form>');
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = await mkdtemp(join(tmpdir(), 'superagent-browser-'));
    const profile = join(folder, 'profile');
    const sealed = { 'secret-1': { value: 'S3cret!', username: 'dev@example.com' } };
    const secrets = async (id) => { if (!sealed[id]) throw new Error('No such credential was given to you.'); return sealed[id]; };
    const browser = new BackgroundBrowser({ executable, profile, secrets });
    t.after(async () => { await browser.quit().catch(() => {}); server.close(); await rm(folder, { recursive: true, force: true }).catch(() => {}); });

    const opened = await browser.open(base + '/');
    assert.equal(opened.title, '询价单');
    assert.match(opened.text, /欢迎/);
    assert.deepEqual(opened.fields.map((field) => field.name), ['q']);

    const searched = await browser.type({ selector: 'input[name=q]', value: '百叶窗', submit: true });
    assert.equal(searched.title, '结果');
    assert.match(searched.text, /你搜索了：百叶窗/);

    const next = await browser.click({ text: '下一页' });
    assert.equal(next.url, base + '/done');
    assert.match(next.text, /到了下一页/);

    const saved = await browser.screenshot(folder, 'page.png');
    assert.equal(saved, join(folder, 'page.png'));
    assert.ok(existsSync(saved));

    // A sealed credential is typed by id; the model never sees its value.
    await browser.open(base + '/');
    const typed = await browser.type({ selector: 'input[name=q]', secretId: 'secret-1', field: 'username', submit: true });
    assert.match(typed.text, /你搜索了：dev@example\.com/);
    await assert.rejects(() => browser.type({ selector: 'input[name=q]', secretId: 'nope' }), /No such credential/);

    // The task ends: the browser stays on its last page, and the next task carries on there.
    browser.close();
    const later = new BackgroundBrowser({ executable, profile, secrets });
    const still = await later.read();
    assert.equal(still.title, '结果');
    assert.match(still.text, /dev@example\.com/);
    // Closed only when asked.
    assert.deepEqual(await later.quit(), { closed: true });
    for (let waited = 0; waited < 5_000 && await runningBrowser(profile); waited += 200) await new Promise((ok) => setTimeout(ok, 200));
    assert.equal(await runningBrowser(profile), null);
  });
});

describe('a sign-in only the person can do', () => {
  it('closes the background browser and opens the plain window on the site to sign in to, or where the employee stopped', async () => {
    const profile = await mkdtemp(join(tmpdir(), 'superagent-person-'));
    writeFileSync(join(profile, 'DevToolsActivePort'), '9444\n/devtools/browser/x');
    const tab = (url) => async (address) => ({
      json: async () => (address.endsWith('/json/list') ? [{ type: 'page', url }] : { 'User-Agent': 'Mozilla/5.0 HeadlessChrome/140' }),
    });
    const opened = [];
    const open = async (options) => { opened.push(options); return 'opened'; };

    let browser = new BackgroundBrowser({ executable: 'chrome.exe', profile, request: tab('https://github.com/session') });
    const named = await browser.signInWindow('https://github.com/login', open);
    assert.equal(named.opened, true);
    assert.equal(opened[0].url, 'https://github.com/login');
    assert.equal(opened[0].profile, profile);
    assert.match(named.note, /Do not use the browser tools again/);

    // No page given: the one the employee stopped at. Google's refusal page starts Google's sign-in afresh.
    await browser.signInWindow(undefined, open);
    assert.equal(opened[1].url, 'https://github.com/session');
    browser = new BackgroundBrowser({ executable: 'chrome.exe', profile, request: tab('https://accounts.google.com/v3/signin/rejected?x=1') });
    await browser.signInWindow('javascript:alert(1)', open);
    assert.equal(opened[2].url, SIGN_IN_PAGE);

    const busy = await browser.signInWindow('https://github.com/login', async () => 'busy');
    assert.equal(busy.opened, false);
    await rm(profile, { recursive: true, force: true });
  });

  it('started by Link: frees the profile and leaves the page for Link to open when the task ends, opening nothing itself', async () => {
    // A window started from inside the client ended with the client (Codex), so the person saw it open and close.
    const profile = await mkdtemp(join(tmpdir(), 'superagent-vialink-'));
    writeFileSync(join(profile, 'DevToolsActivePort'), '9445\n/devtools/browser/x');
    let up = true;
    const request = async (address) => {
      if (!up) throw new Error('closed');
      return { json: async () => (address.endsWith('/json/list') ? [{ type: 'page', url: 'https://github.com/session' }] : { 'User-Agent': 'Mozilla/5.0 HeadlessChrome/140' }) };
    };
    const opened = [];
    const browser = new BackgroundBrowser({ executable: 'chrome.exe', profile, request, viaLink: true });
    const asked = await browser.signInWindow('https://github.com/login', async (options) => { opened.push(options); return 'opened'; }, async () => { up = false; });
    assert.equal(asked.opened, true);
    assert.equal(asked.url, 'https://github.com/login');
    assert.match(asked.note, /as soon as this task ends/);
    assert.deepEqual(opened, [], 'nothing is started from inside the client');
    assert.equal(up, false, 'the driven browser was closed, so the profile is free for the plain window');
    // Link takes the page once.
    assert.equal(takeSignInRequest(profile), 'https://github.com/login');
    assert.equal(takeSignInRequest(profile), null);
    requestSignIn(profile, 'javascript:alert(1)');
    assert.equal(takeSignInRequest(profile), null);
    await rm(profile, { recursive: true, force: true });
  });

  it('is offered to the employee as a tool', async () => {
    assert.ok(TOOLS.some((tool) => tool.name === 'browser_sign_in_window'));
    const calls = [];
    const reply = await handle({ id: 7, method: 'tools/call', params: { name: 'browser_sign_in_window', arguments: { url: 'https://github.com/login' } } },
      { signInWindow: async (url) => { calls.push(url); return { opened: true }; } }, tmpdir());
    assert.deepEqual(calls, ['https://github.com/login']);
    assert.equal(reply.result.isError, undefined);
  });
});

describe('a page that waits for its person', { skip: executable ? false : 'no Chrome or Edge on this machine' }, () => {
  it('stays open while the person confirms on their phone, and the employee carries on from the page it lands on', { timeout: 90_000 }, async (t) => {
    // Like GitHub's "approve this sign-in in GitHub Mobile": the page shows a number, asks the server now and then,
    // and goes on by itself once the person has approved. It has nothing for the employee to click.
    let approved = false;
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/approved') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ approved })); }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (url.pathname === '/home') return res.end('<title>已登录</title><h1>欢迎回来</h1>');
      res.end('<title>两步验证</title><h1>在手机上批准登录</h1><p>在 App 里输入数字 42</p>'
        + '<script>setInterval(async () => { if ((await (await fetch("/approved")).json()).approved) location.href = "/home"; }, 300);</script>');
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = await mkdtemp(join(tmpdir(), 'superagent-wait-'));
    const pictures = [];
    const browser = new BackgroundBrowser({ executable, profile: join(folder, 'profile'), upload: async (name, base64) => { pictures.push({ name, png: Buffer.from(base64, 'base64').subarray(1, 4).toString() }); } });
    t.after(async () => { await browser.quit().catch(() => {}); server.close(); await rm(folder, { recursive: true, force: true }).catch(() => {}); });

    await browser.open(base + '/two-factor');
    // Nobody has approved yet: the call comes back still waiting, and the page is where it was.
    const waiting = await browser.waitForPerson({}, { stepMs: 1_500 });
    assert.equal(waiting.done, false);
    assert.equal(waiting.gaveUp, undefined);
    assert.match(waiting.note, /Call browser_wait_for_person again/);
    assert.equal((await browser.read()).url, base + '/two-factor');

    // The person approves on their phone while the employee waits: the same page moves on, and the employee has it.
    setTimeout(() => { approved = true; }, 1_000);
    const done = await browser.waitForPerson({}, { stepMs: 20_000 });
    assert.equal(done.done, true);
    assert.equal(done.page.url, base + '/home');
    assert.match(done.page.text, /欢迎回来/);
    // The person may be away from this computer: a picture of the waiting page went into the conversation, once.
    assert.equal(pictures.length, 1);
    assert.match(pictures[0].name, /^needs-you-127\.0\.0\.1-\d{6}\.png$/);
    assert.equal(pictures[0].png, 'PNG');
    assert.match(waiting.screenshot, /A picture of the page was sent to the command room/);
  });

  it('gives up after its time limit without closing the page, and notices a page that changes without changing its address', { timeout: 90_000 }, async (t) => {
    let confirmed = false;
    const server = createServer((req, res) => {
      if (req.url === '/state') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ confirmed })); }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<title>验证</title><p id="s">等待手机确认</p><script>setInterval(async () => { if ((await (await fetch("/state")).json()).confirmed) document.getElementById("s").innerText = "已确认"; }, 300);</script>');
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = await mkdtemp(join(tmpdir(), 'superagent-wait-'));
    const browser = new BackgroundBrowser({ executable, profile: join(folder, 'profile') });
    t.after(async () => { await browser.quit().catch(() => {}); server.close(); await rm(folder, { recursive: true, force: true }).catch(() => {}); });

    await browser.open(base + '/verify');
    const gaveUp = await browser.waitForPerson({}, { stepMs: 500, limitMs: 400 });
    assert.equal(gaveUp.done, false);
    assert.equal(gaveUp.gaveUp, true);
    assert.equal((await browser.read()).url, base + '/verify', 'the page is left open as it was');

    setTimeout(() => { confirmed = true; }, 800);
    const done = await browser.waitForPerson({ gone: '等待手机确认' }, { stepMs: 20_000 });
    assert.equal(done.done, true);
    assert.match(done.page.text, /已确认/);
  });

  it('is offered to the employee as a tool, and the sign-in window is no longer the answer to a phone confirmation', async () => {
    const tool = TOOLS.find((item) => item.name === 'browser_wait_for_person');
    assert.deepEqual(tool.inputSchema.required, ['message']);
    assert.match(TOOLS.find((item) => item.name === 'browser_sign_in_window').description, /Never use it while a page is waiting for the person to confirm on their phone/);
    const calls = [];
    const reply = await handle({ id: 9, method: 'tools/call', params: { name: 'browser_wait_for_person', arguments: { message: '请在 GitHub Mobile 里输入 42' } } },
      { waitForPerson: async (args) => { calls.push(args); return { done: true }; } }, tmpdir());
    assert.deepEqual(calls, [{ message: '请在 GitHub Mobile 里输入 42' }]);
    assert.equal(JSON.parse(reply.result.content[0].text).done, true);
  });
});

describe('the employees\' browser is nobody\'s child', () => {
  it('writes one Windows command line that reads back as the same arguments', () => {
    const B = String.fromCharCode(92);
    assert.equal(
      windowsCommandLine(`C:${B}Program Files${B}Chrome${B}chrome.exe`, [`--user-data-dir=C:${B}a b${B}p${B}`, '--new-window', 'https://x.y/?a=1', 'say "hi"', 'plain']),
      `"C:${B}Program Files${B}Chrome${B}chrome.exe" "--user-data-dir=C:${B}a b${B}p${B}${B}" --new-window https://x.y/?a=1 "say ${B}"hi${B}"" plain`,
    );
  });

  it('on Windows is started by Windows itself, so the client ending everything it started leaves it open', () => {
    // Codex ends its whole job with the task: a browser its tool started, however detached, closed with every task.
    const runs = [];
    const run = (command, args, options) => { runs.push({ command, args, options }); return { stdout: command === 'powershell.exe' ? '7001' : '9999' }; };
    const child = launchOutsideTask('C:/Program Files/Chrome/chrome.exe', ['--remote-debugging-port=0', 'about:blank'], {}, { platform: 'win32', run, alive: () => true });
    assert.equal(child.pid, 7001);
    assert.equal(runs.length, 1, 'no launcher of our own when Windows started it');
    assert.match(runs[0].args.join(' '), /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
    assert.equal(runs[0].options.env.SUPERAGENT_START_COMMAND, '"C:/Program Files/Chrome/chrome.exe" --remote-debugging-port=0 about:blank');
  });

  it('falls back to its own launcher where Windows will not start it', () => {
    const runs = [];
    const run = (command) => { runs.push(command); if (command === 'powershell.exe') return { stdout: '', status: 1 }; return { stdout: '8002' }; };
    assert.equal(launchOutsideTask('chrome.exe', ['about:blank'], {}, { platform: 'win32', run, alive: () => true }).pid, 8002);
    assert.deepEqual(runs, ['powershell.exe', process.execPath]);
    const broken = (command) => { if (command === 'powershell.exe') throw new Error('no powershell'); return { stdout: '8003' }; };
    assert.equal(launchOutsideTask('chrome.exe', [], {}, { platform: 'win32', run: broken, alive: () => true }).pid, 8003);
  });

  it('really outlives a client that ends its whole job', { skip: process.platform !== 'win32' }, async () => {
    const child = launchOutsideTask(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true });
    const parent = Number(spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${child.pid}").ParentProcessId`], { encoding: 'utf8' }).stdout.trim());
    try { process.kill(child.pid); } catch { /* gone */ }
    assert.ok(child.pid > 0);
    assert.notEqual(parent, process.pid, 'this process is not its parent');
  });
});

describe('a picture for the command room', () => {
  it('goes through Link\'s bridge for this task, and says so when there is none', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'superagent-upload-'));
    const file = join(folder, 'bridge.json');
    writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:4555/room-docs', secret: 's3' }));
    const sent = [];
    const request = async (url, init) => { sent.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) }); return { ok: true, json: async () => ({ document: { id: 'd1' } }) }; };
    await roomUpload('needs-you.png', 'AAAA', { SUPERAGENT_ROOM_DOCS_FILE: file }, request);
    assert.deepEqual(sent, [{ url: 'http://127.0.0.1:4555/room-docs/upload', auth: 'Bearer s3', body: { name: 'needs-you.png', base64: 'AAAA' } }]);
    await assert.rejects(roomUpload('x.png', 'AAAA', {}, request), /not available/);
    await assert.rejects(roomUpload('x.png', 'AAAA', { SUPERAGENT_ROOM_DOCS_FILE: file }, async () => ({ ok: false })), /could not be sent/);
    await rm(folder, { recursive: true, force: true });
  });
});

describe('a page that gives up while it waits for its person', { skip: executable ? false : 'no Chrome or Edge on this machine' }, () => {
  it('is handed back to the employee, who asks again and waits again; a ticking countdown is not a change', { timeout: 90_000 }, async (t) => {
    // Like GitHub's mobile approval: after a while the same address says "Sign-in request timed out" and offers a
    // retry. The employee used to wait in front of it for ten minutes, and the person saw nothing happen.
    let approved = false;
    let expired = false;
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/state') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ approved, expired })); }
      if (url.pathname === '/retry') { expired = false; res.setHeader('content-type', 'application/json'); return res.end('{}'); }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (url.pathname === '/home') return res.end('<title>Signed in</title><h1>Welcome back</h1>');
      res.end('<title>Two-factor authentication</title><div id="box"></div><button id="retry" hidden>Retry Mobile</button><script>'
        + 'const box = document.getElementById("box"); const retry = document.getElementById("retry"); let left = 300;'
        + 'retry.onclick = async () => { await fetch("/retry"); };'
        + 'setInterval(async () => { const state = await (await fetch("/state")).json();'
        + '  if (state.approved) { location.href = "/home"; return; }'
        + '  left -= 1; retry.hidden = !state.expired;'
        + '  box.innerText = state.expired ? "Sign-in request timed out." : "We sent you a sign-in request on your phone. Expires in " + left + " s";'
        + '}, 300);'
        + 'box.innerText = "We sent you a sign-in request on your phone. Expires in 300 s";</script>');
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = await mkdtemp(join(tmpdir(), 'superagent-timeout-'));
    const pictures = [];
    const browser = new BackgroundBrowser({ executable, profile: join(folder, 'profile'), upload: async (name) => { pictures.push(name); } });
    t.after(async () => { await browser.quit().catch(() => {}); server.close(); await rm(folder, { recursive: true, force: true }).catch(() => {}); });

    await browser.open(base + '/two-factor');
    // The countdown ticks for a second and a half: still waiting, not "changed".
    const ticking = await browser.waitForPerson({}, { stepMs: 1_200 });
    assert.equal(ticking.done, false);
    assert.equal(ticking.changed, undefined);

    // The request times out on the same address: the employee gets the page as it now reads.
    setTimeout(() => { expired = true; }, 500);
    const timedOut = await browser.waitForPerson({}, { stepMs: 20_000 });
    assert.equal(timedOut.done, false);
    assert.equal(timedOut.changed, true);
    assert.match(timedOut.page.text, /Sign-in request timed out/);
    assert.match(timedOut.note, /click its retry button/);
    assert.equal(timedOut.page.url, base + '/two-factor', 'the page is still open');

    // It asks again, waits again (with a fresh picture for the person), and this time the person approves.
    await browser.click({ text: 'Retry Mobile' });
    setTimeout(() => { approved = true; }, 800);
    const done = await browser.waitForPerson({}, { stepMs: 20_000 });
    assert.equal(done.done, true);
    assert.equal(done.page.url, base + '/home');
    assert.equal(pictures.length, 2, 'one picture for each request the person was asked to confirm');
  });
});

describe('what the person says while the employee works', () => {
  it('comes back with the next thing the employee does in the browser, with how to judge it', async () => {
    const said = [['用qr码'], []];
    const browser = { read: async () => ({ title: 'Log in', url: 'https://www.rednote.com/' }), heard: async () => said.shift() ?? [] };
    const first = JSON.parse((await handle({ id: 1, method: 'tools/call', params: { name: 'browser_read', arguments: {} } }, browser, tmpdir())).result.content[0].text);
    assert.deepEqual(first.personSaid, ['用qr码']);
    assert.equal(first.note, PERSON_SAID_NOTE);
    assert.match(PERSON_SAID_NOTE, /judge/);
    assert.equal(first.title, 'Log in');
    const second = JSON.parse((await handle({ id: 2, method: 'tools/call', params: { name: 'browser_read', arguments: {} } }, browser, tmpdir())).result.content[0].text);
    assert.equal(second.personSaid, undefined);
    assert.equal(second.note, undefined);
  });

  it('is asked of Link through the task\'s bridge; no bridge or a failing one means nothing was said', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'superagent-heard-'));
    const file = join(folder, 'bridge.json');
    writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:4556/room-docs', secret: 's4' }));
    const asked = [];
    const request = async (url, init) => { asked.push([url, init.headers.authorization]); return { ok: true, json: async () => ({ messages: ['超时了，刷新一下'] }) }; };
    assert.deepEqual(await roomHeard({ SUPERAGENT_ROOM_DOCS_FILE: file }, request), ['超时了，刷新一下']);
    assert.deepEqual(asked, [['http://127.0.0.1:4556/room-docs/person-said', 'Bearer s4']]);
    assert.deepEqual(await roomHeard({}, request), []);
    assert.deepEqual(await roomHeard({ SUPERAGENT_ROOM_DOCS_FILE: file }, async () => ({ ok: false })), []);
    const deaf = new BackgroundBrowser({ executable: null, profile: tmpdir(), heard: async () => { throw new Error('bridge down'); } });
    assert.deepEqual(await deaf.heard(), []);
    await rm(folder, { recursive: true, force: true });
  });
});

describe('a page waiting for its person, when the person speaks', { skip: executable ? false : 'no Chrome or Edge on this machine' }, () => {
  it('stops waiting at once and gives the employee what was said, with the page as it is', { timeout: 60_000 }, async (t) => {
    const server = createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end('<title>Log in</title><h1>Log in</h1><p>Phone number</p><a href="#qr">QR code</a>'); });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = await mkdtemp(join(tmpdir(), 'superagent-said-'));
    let said = [];
    const browser = new BackgroundBrowser({ executable, profile: join(folder, 'profile'), upload: async () => {}, heard: async () => said.splice(0) });
    t.after(async () => { await browser.quit().catch(() => {}); server.close(); await rm(folder, { recursive: true, force: true }).catch(() => {}); });
    await browser.open(base + '/');
    setTimeout(() => { said = ['用qr码']; }, 1_200);
    const started = Date.now();
    const heard = await browser.waitForPerson({}, { stepMs: 30_000 });
    assert.ok(Date.now() - started < 10_000, 'it did not wait out its step');
    assert.equal(heard.done, false);
    assert.deepEqual(heard.personSaid, ['用qr码']);
    assert.equal(heard.note, PERSON_SAID_NOTE);
    assert.match(heard.page.text, /QR code/);
  });
});

describe('files for a page to upload', () => {
  it('are found in the project folder, by path or by the name of a file downloaded from the room; a missing one is named', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'superagent-upload-paths-'));
    mkdirSync(join(folder, 'room-documents'));
    writeFileSync(join(folder, 'room-documents', 'video-v2.mp4'), 'video');
    writeFileSync(join(folder, 'cover.png'), 'cover');
    assert.deepEqual(uploadPaths(folder, ['room-documents/video-v2.mp4', 'cover.png']), [join(folder, 'room-documents', 'video-v2.mp4'), join(folder, 'cover.png')]);
    assert.deepEqual(uploadPaths(folder, 'video-v2.mp4'), [join(folder, 'room-documents', 'video-v2.mp4')]);
    assert.deepEqual(uploadPaths(folder, [join(folder, 'cover.png')]), [join(folder, 'cover.png')]);
    assert.throws(() => uploadPaths(folder, ['nowhere.mp4']), /nowhere.mp4.*room_document_download/);
    assert.throws(() => uploadPaths(folder, ['room-documents']), /no file/);
    assert.throws(() => uploadPaths(folder, []), /Give the files/);
    await rm(folder, { recursive: true, force: true });
  });

  it('is a tool the employee is offered, and told to use instead of the file window', async () => {
    const tool = TOOLS.find(({ name }) => name === 'browser_upload');
    assert.deepEqual(tool.inputSchema.required, ['files']);
    assert.match(tool.description, /only way to upload/);
    const calls = [];
    const browser = { upload: async (folder, args) => { calls.push([folder, args]); return { uploaded: ['a.mp4'], page: { title: 'Publish' } }; } };
    const answer = await handle({ id: 1, method: 'tools/call', params: { name: 'browser_upload', arguments: { files: ['a.mp4'], text: '上传视频' } } }, browser, 'C:/project');
    assert.deepEqual(JSON.parse(answer.result.content[0].text), { uploaded: ['a.mp4'], page: { title: 'Publish' } });
    assert.deepEqual(calls, [['C:/project', { files: ['a.mp4'], text: '上传视频' }]]);
  });
});

describe('a page that takes a file from this computer', { skip: executable ? false : 'no Chrome or Edge on this machine' }, () => {
  const PAGE = '<title>Publish</title><h1>Publish</h1>'
    + '<button id="pick-video">上传视频</button><input id="video" type="file" accept="video/*" style="display:none">'
    + '<button id="pick-cover">上传封面</button>'
    + '<input id="cover" type="file" accept=".png,.jpg" style="display:none">'
    + '<p id="got-video">no video</p><p id="got-cover">no cover</p><p id="got-made">no attachment</p>'
    + '<button id="pick-made">添加附件</button>'
    + '<script>'
    + 'const show = (id, input) => { const f = input.files[0]; document.getElementById(id).innerText = f ? "chosen " + f.name + " " + f.size + " bytes" : "none"; };'
    + 'const video = document.getElementById("video"), cover = document.getElementById("cover");'
    + 'video.onchange = () => show("got-video", video); cover.onchange = () => show("got-cover", cover);'
    + 'document.getElementById("pick-video").onclick = () => video.click();'
    + 'document.getElementById("pick-cover").onclick = () => cover.click();'
    // A file field that is never in the page: made on the click, as many upload buttons do.
    + 'document.getElementById("pick-made").onclick = () => { const made = document.createElement("input"); made.type = "file"; made.onchange = () => show("got-made", made); made.click(); };'
    + '</script>';

  it('is given the file without any file window: by the page\'s own field, by its button, and by a field made on the click', { timeout: 90_000 }, async (t) => {
    const server = createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(req.url === '/plain' ? '<title>Plain</title><h1>Nothing to upload here</h1>' : PAGE); });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = 'http://127.0.0.1:' + server.address().port;
    const folder = await mkdtemp(join(tmpdir(), 'superagent-upload-'));
    mkdirSync(join(folder, 'room-documents'));
    writeFileSync(join(folder, 'room-documents', 'taxtidy-video-v2.mp4'), 'x'.repeat(2048));
    writeFileSync(join(folder, 'room-documents', 'taxtidy-cover-v2.png'), 'y'.repeat(512));
    writeFileSync(join(folder, 'notes.txt'), 'z'.repeat(7));
    const browser = new BackgroundBrowser({ executable, profile: join(folder, 'profile'), upload: async () => {}, heard: async () => [] });
    t.after(async () => { await browser.quit().catch(() => {}); server.close(); await rm(folder, { recursive: true, force: true }).catch(() => {}); });
    await browser.open(base + '/');

    // No selector: each file goes to the field that takes its kind.
    const video = await browser.upload(folder, { files: ['room-documents/taxtidy-video-v2.mp4'] });
    assert.deepEqual(video.uploaded, ['taxtidy-video-v2.mp4']);
    assert.match(video.page.text, /chosen taxtidy-video-v2.mp4 2048 bytes/);
    assert.match(video.page.text, /no cover/);
    const cover = await browser.upload(folder, { files: ['taxtidy-cover-v2.png'] });
    assert.match(cover.page.text, /chosen taxtidy-cover-v2.png 512 bytes/);

    // A text file is not put into a field that takes only videos or only pictures.
    await assert.rejects(browser.upload(folder, { files: ['notes.txt'] }), /no place to upload/);
    assert.match((await browser.read()).text, /chosen taxtidy-video-v2.mp4 2048 bytes/);
    // By the visible text of the button that would open the file window, whose field exists only for that click.
    const made = await browser.upload(folder, { files: ['notes.txt'], text: '添加附件' });
    assert.match(made.page.text, /chosen notes.txt 7 bytes/);
    assert.equal(made.page.text.split('chosen notes.txt').length, 2, 'it went to that button, and nowhere else');
    assert.match(made.page.text, /chosen taxtidy-video-v2.mp4 2048 bytes/);
    // By the selector of a file field, and through the tool as the employee calls it.
    await browser.open(base + '/');
    const answer = await handle({ id: 3, method: 'tools/call', params: { name: 'browser_upload', arguments: { files: ['room-documents/taxtidy-cover-v2.png'], selector: '#cover' } } }, browser, folder);
    assert.match(JSON.parse(answer.result.content[0].text).page.text, /chosen taxtidy-cover-v2.png 512 bytes/);

    // A file that is not on this computer, and a page with nowhere to put one, are said plainly.
    const missing = await handle({ id: 4, method: 'tools/call', params: { name: 'browser_upload', arguments: { files: ['gone.mp4'] } } }, browser, folder);
    assert.equal(missing.result.isError, true);
    assert.match(missing.result.content[0].text, /no file gone.mp4/);
    await browser.open(base + '/plain');
    await assert.rejects(browser.upload(folder, { files: ['notes.txt'] }), /no place to upload/);
  });
});

describe('a publish page built for a mouse and a keyboard', { skip: executable ? false : 'no Chrome or Edge on this machine' }, () => {
  // Like RedNote's: the body is a rich-text box that takes only typed text, and the cover's 编辑封面 is a span shown
  // only while the mouse is over the cover, reacting to a real press only.
  const PAGE = '<title>Publish</title><style>.cover{width:200px;height:120px;background:#ccc;position:relative}'
    + '.cover .edit{display:none;position:absolute;inset:40px}.cover:hover .edit{display:block}</style>'
    + '<input id="title" placeholder="Title">'
    + '<div class="editor" contenteditable="true" role="textbox" style="min-height:60px"><p data-placeholder="Write the text"><br></p></div>'
    + '<div class="cover"><div class="edit"><span class="edit-text">编辑封面</span></div></div>'
    + '<p id="pressed">not pressed</p><p id="body-seen">nothing typed</p>'
    + '<script>'
    + 'const editor = document.querySelector(".editor");'
    // Like ProseMirror: a value set by a script is not taken; only typed input counts.
    + 'let typed = 0; editor.addEventListener("beforeinput", () => { typed++; });'
    + 'editor.addEventListener("input", () => { document.getElementById("body-seen").innerText = typed ? "typed " + editor.innerText.trim().split("\\n").filter(Boolean).length + " lines" : "ignored"; });'
    + 'document.querySelector(".edit-text").addEventListener("mousedown", (e) => { if (e.isTrusted) document.getElementById("pressed").innerText = "cover editor opened"; });'
    + '</script>';

  it('types into the rich-text box as a keyboard does, and clicks a button shown only on hover', { timeout: 60_000 }, async (t) => {
    const server = createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(PAGE); });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const folder = await mkdtemp(join(tmpdir(), 'superagent-editor-'));
    const browser = new BackgroundBrowser({ executable, profile: join(folder, 'profile'), upload: async () => {}, heard: async () => [] });
    t.after(async () => { await browser.quit().catch(() => {}); server.close(); await rm(folder, { recursive: true, force: true }).catch(() => {}); });
    const page = await browser.open('http://127.0.0.1:' + server.address().port + '/');

    // The page says where the body is and that 编辑封面 is there though not shown.
    const editor = page.fields.find((field) => field.type === 'rich-text');
    assert.equal(editor.placeholder, 'Write the text');
    assert.ok(page.hiddenControls.includes('编辑封面'));
    assert.doesNotMatch(page.text, /编辑封面/);

    const typed = await browser.type({ selector: editor.selector, value: '一句话，让AI去报GST\n第二行 #报税' });
    assert.match(typed.text, /一句话，让AI去报GST\n+第二行 #报税/);
    assert.match(typed.text, /typed 2 lines/);
    // Typing again replaces what is there.
    const again = await browser.type({ selector: editor.selector, value: '只有这一行' });
    assert.match(again.text, /只有这一行/);
    assert.doesNotMatch(again.text, /第二行/);
    // A plain field is still set as before.
    assert.equal((await browser.type({ selector: '#title', value: '报税小助手' })).fields.find((field) => field.id === 'title').type, 'text');

    const clicked = await browser.click({ text: '编辑封面' });
    assert.match(clicked.text, /cover editor opened/);
  });
});

describe('a button inside one of the page\'s own widgets', { skip: executable ? false : 'no Chrome or Edge on this machine' }, () => {
  // Like RedNote's editor: the side menu has 发布笔记, and the red 发布 at the bottom is <xhs-publish-btn> whose words
  // are in a closed shadow root, which no script in the page can look into.
  const PAGE = '<title>编辑笔记</title>'
    + '<nav><div class="publish-video"><span class="btn-text">发布笔记</span></div></nav>'
    + '<p id="where">editing</p>'
    + '<xhs-publish-btn></xhs-publish-btn>'
    + '<script>'
    + 'document.querySelector(".publish-video").addEventListener("click", () => { document.getElementById("where").innerText = "side menu opened"; });'
    + 'customElements.define("xhs-publish-btn", class extends HTMLElement { constructor() { super(); const root = this.attachShadow({ mode: "closed" });'
    + 'root.innerHTML = "<div class=\\"bar\\"><button class=\\"draft\\">暂存离开</button> <button class=\\"red\\" style=\\"background:red;color:#fff;padding:8px 24px\\">发布</button></div>";'
    + 'root.querySelector(".red").addEventListener("click", (e) => { document.getElementById("where").innerText = e.isTrusted ? "published" : "script click ignored"; }); } });'
    + '</script>';

  it('is listed, and clicked by its exact words instead of a side-menu item that only contains them', { timeout: 60_000 }, async (t) => {
    const server = createServer((req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(PAGE); });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const folder = await mkdtemp(join(tmpdir(), 'superagent-widget-'));
    const browser = new BackgroundBrowser({ executable, profile: join(folder, 'profile'), upload: async () => {}, heard: async () => [] });
    t.after(async () => { await browser.quit().catch(() => {}); server.close(); await rm(folder, { recursive: true, force: true }).catch(() => {}); });
    const page = await browser.open('http://127.0.0.1:' + server.address().port + '/');
    assert.doesNotMatch(page.text, /暂存离开/);
    assert.deepEqual(page.widgetControls, ['暂存离开', '发布']);
    const clicked = await browser.click({ text: '发布' });
    assert.match(clicked.text, /published/);
    // Words only a side-menu item contains still reach it when nothing has exactly those words.
    assert.match((await browser.click({ text: '发布笔' })).text, /side menu opened/);
  });
});
