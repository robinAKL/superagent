import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BROWSER_HINT, DESKTOP_HINT, SCREEN_HINT, codexMcpArgs, desktopHint, desktopServer } from './agent.mjs';
import { PERSON_SAID_NOTE } from './browser-mcp.mjs';
import { CONTROL_MODES, controlFile, desktopControl, savedControl, setDesktopControl } from './desktop-control.mjs';
import { Desktop, DesktopHelper, SCREEN_TOOLS, TOOLS, handle, helperLibrary, refusal, toolsFor } from './desktop-mcp.mjs';

// These tests do not depend on what the person at this computer chose: no file means the default (apps).
process.env.SUPERAGENT_DESKTOP_CONTROL_FILE = join(tmpdir(), 'superagent-no-such-folder', 'desktop-control.json');
delete process.env.SUPERAGENT_DESKTOP_CONTROL;
delete process.env.SUPERAGENT_DESKTOP_DISABLED;

/** A stand-in for the PowerShell helper: says ready, then answers each base64 request line by `answer`. */
function fakeHelper(answer) {
  const script = `
    const answer = ${answer.toString()};
    const rl = require('node:readline').createInterface({ input: process.stdin });
    console.log('ready');
    rl.on('line', (line) => {
      const request = JSON.parse(Buffer.from(line, 'base64').toString('utf8'));
      const reply = answer(request);
      if (reply === 'hang') return;
      if (reply === 'die') process.exit(3);
      console.log(Buffer.from(JSON.stringify(reply), 'utf8').toString('base64'));
    });`;
  return () => spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
}

describe('desktop control: rules', () => {
  it('offers Windows programs to Codex and Claude Code on Windows only, with what the server needs passed explicitly', () => {
    const project = { directory: 'C:\\work\\shop' };
    assert.equal(desktopServer(project, {}, 'linux'), null);
    assert.equal(desktopServer(project, { SUPERAGENT_DESKTOP_DISABLED: '1' }, 'win32'), null);
    const server = desktopServer(project, { SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', TEMP: 'C:\\Temp', SECRET: 'no' }, 'win32');
    assert.match(server.args[0], /desktop-mcp\.mjs$/);
    assert.deepEqual(server.env, { SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', TEMP: 'C:\\Temp', SUPERAGENT_DESKTOP_OUT: 'C:\\work\\shop' });
    const overrides = codexMcpArgs('superagent_desktop', server);
    assert.match(overrides[1], /^mcp_servers\.superagent_desktop\.command=/);
    // The employee is told to use it, not a client's own Computer Use, and to ask before what cannot be undone.
    assert.match(DESKTOP_HINT, /superagent_desktop/);
    assert.match(DESKTOP_HINT, /Computer Use/);
    assert.match(DESKTOP_HINT, /付款/);
    // A browser that stops answering is looked at and clicked on the screen by the employee, not left to the person.
    assert.match(BROWSER_HINT, /浏览器工具超时[\s\S]*desktop_screenshot[\s\S]*desktop_click/);
  });

  it('keeps one compiled helper per version of its source', () => {
    const a = helperLibrary({ SUPERAGENT_DESKTOP_CACHE: 'C:\\cache' }, Buffer.from('one'));
    assert.equal(a, helperLibrary({ SUPERAGENT_DESKTOP_CACHE: 'C:\\cache' }, Buffer.from('one')));
    assert.notEqual(a, helperLibrary({ SUPERAGENT_DESKTOP_CACHE: 'C:\\cache' }, Buffer.from('two')));
    assert.match(a, /desktop-helper-[0-9a-f]{16}\.dll$/);
  });

  it('lists every tool the hint names', () => {
    const names = TOOLS.map((tool) => tool.name);
    for (const name of ['desktop_windows', 'desktop_open', 'desktop_screenshot', 'desktop_read', 'desktop_click', 'desktop_type', 'desktop_key', 'desktop_scroll', 'desktop_drag']) {
      assert.ok(names.includes(name), name);
      assert.match(DESKTOP_HINT, new RegExp(name));
    }
  });

  it('talks to the helper one request at a time, in any language, and passes its errors on', async () => {
    const helper = new DesktopHelper({
      spawn: fakeHelper((request) => request.op === 'echo' ? { ok: true, result: { text: request.text } } : { ok: false, error: `No ${request.op}.` }),
    });
    try {
      const replies = await Promise.all(['你好', 'two', '三'].map((text) => helper.call('echo', { text })));
      assert.deepEqual(replies, [{ text: '你好' }, { text: 'two' }, { text: '三' }]);
      await assert.rejects(helper.call('fly'), /No fly\./);
    } finally {
      helper.stop();
    }
  });

  it('starts the helper again after it hangs or dies', async () => {
    let starts = 0;
    const spawnOne = fakeHelper((request) => request.op === 'hang' ? 'hang' : request.op === 'die' ? 'die' : { ok: true, result: 'fine' });
    const helper = new DesktopHelper({ spawn: () => { starts++; return spawnOne(); }, timeoutMs: 1_000 });
    try {
      await assert.rejects(helper.call('hang'), /did not answer within 1 seconds/);
      assert.equal(await helper.call('ok'), 'fine');
      await assert.rejects(helper.call('die'), /stopped/);
      assert.equal(await helper.call('ok'), 'fine');
      assert.equal(starts, 3);
    } finally {
      helper.stop();
    }
  });

  it('says plainly when the screen is locked, and does not touch it', async () => {
    const calls = [];
    const desktop = new Desktop({ helper: { call: async (op) => { calls.push(op); return { windows: [] }; } }, state: async () => 'locked', heard: async () => [] });
    await assert.rejects(desktop.run('desktop_click', { window: '微信', x: 1, y: 1 }), /已锁屏/);
    await assert.rejects(desktop.run('desktop_screenshot', {}), /screen is locked/);
    // Listing windows is harmless and still works.
    assert.deepEqual(await desktop.run('desktop_windows', {}), [{ windows: [] }]);
    assert.deepEqual(calls, ['windows']);
  });

  it('answers with a picture after an action, and passes on what the person said meanwhile', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'desktop-mcp-'));
    try {
      const helper = {
        call: async (op, args) => {
          if (op === 'shot') { writeFileSync(args.path, Buffer.from('png')); return { window: '42', title: '微信', picture: { width: 10, height: 10 } }; }
          return { clicked: args.name };
        },
      };
      let said = ['用二维码登录'];
      const desktop = new Desktop({ helper, output: folder, state: async () => 'available', heard: async () => { const out = said; said = []; return out; } });
      const reply = await handle({ id: 1, method: 'tools/call', params: { name: 'desktop_click', arguments: { window: '微信', name: '发送' } } }, desktop);
      const [text, image] = reply.result.content;
      const value = JSON.parse(text.text);
      assert.equal(value.clicked, '发送');
      assert.deepEqual(value.picture, { width: 10, height: 10 });
      assert.deepEqual(value.personSaid, ['用二维码登录']);
      assert.equal(value.note, PERSON_SAID_NOTE);
      assert.deepEqual(image, { type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' });
      // A screenshot can be kept in the project folder to send on.
      const kept = await handle({ id: 2, method: 'tools/call', params: { name: 'desktop_screenshot', arguments: { window: '微信', save: 'chat.png' } } }, desktop);
      assert.equal(readFileSync(join(folder, 'chat.png'), 'utf8'), 'png');
      assert.equal(JSON.parse(kept.result.content[0].text).saved, join(folder, 'chat.png'));
      // look:false skips the picture.
      const quick = await handle({ id: 3, method: 'tools/call', params: { name: 'desktop_key', arguments: { keys: 'enter', look: false } } }, desktop);
      assert.equal(quick.result.content.length, 1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('refuses unknown tools and methods', async () => {
    const desktop = new Desktop({ helper: { call: async () => ({}) }, state: async () => 'available', heard: async () => [] });
    assert.equal((await handle({ id: 1, method: 'tools/call', params: { name: 'desktop_fly' } }, desktop)).error.code, -32602);
    assert.equal((await handle({ id: 2, method: 'nope' }, desktop)).error.code, -32601);
    assert.equal((await handle({ id: 3, method: 'tools/list' }, desktop)).result.tools.length, TOOLS.length);
  });
});

describe('desktop control: the person\'s switch', () => {
  const none = join(tmpdir(), 'superagent-no-such-folder', 'desktop-control.json');
  const reads = (mode) => () => JSON.stringify({ mode });

  it('is programs only until the person chooses, and the environment can only narrow the choice', () => {
    assert.deepEqual(CONTROL_MODES, ['off', 'apps', 'full']);
    assert.equal(desktopControl({ SUPERAGENT_DESKTOP_CONTROL_FILE: none }, 'win32'), 'apps');
    assert.equal(desktopControl({}, 'win32', () => 'not json'), 'apps');
    assert.equal(desktopControl({}, 'win32', reads('everything')), 'apps');
    assert.equal(desktopControl({}, 'win32', reads('full')), 'full');
    assert.equal(desktopControl({ SUPERAGENT_DESKTOP_DISABLED: '1' }, 'win32', reads('full')), 'off');
    assert.equal(desktopControl({ SUPERAGENT_DESKTOP_CONTROL: 'apps' }, 'win32', reads('full')), 'apps');
    // Asking for more than the person chose changes nothing.
    assert.equal(desktopControl({ SUPERAGENT_DESKTOP_CONTROL: 'full' }, 'win32', reads('apps')), 'apps');
    assert.equal(desktopControl({ SUPERAGENT_DESKTOP_CONTROL: 'full' }, 'win32', reads('off')), 'off');
    assert.match(controlFile({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32'), /SuperAgent[\\/]desktop-control\.json$/);
  });

  it('keeps the choice in one file on this computer', () => {
    const folder = mkdtempSync(join(tmpdir(), 'desktop-control-'));
    const env = { SUPERAGENT_DESKTOP_CONTROL_FILE: join(folder, 'deep', 'desktop-control.json') };
    try {
      assert.equal(savedControl(env), 'apps');
      assert.equal(setDesktopControl('full', env), 'full');
      assert.equal(desktopControl(env), 'full');
      setDesktopControl('off', env);
      assert.equal(desktopControl(env), 'off');
      assert.throws(() => setDesktopControl('everything', env), /off, apps, full/);
      assert.equal(savedControl(env), 'off');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('gives the employee no desktop tools when off, and the screen\'s own tools only when full', () => {
    const project = { directory: 'C:\\work\\shop' };
    const env = (mode) => ({ SystemRoot: 'C:\\Windows', SUPERAGENT_DESKTOP_CONTROL_FILE: none, SUPERAGENT_DESKTOP_CONTROL: mode });
    assert.equal(desktopServer(project, env('off'), 'win32'), null);
    // The server is told where the person's choice is kept and what narrows it.
    assert.deepEqual(desktopServer(project, env('apps'), 'win32').env, { SystemRoot: 'C:\\Windows', SUPERAGENT_DESKTOP_CONTROL: 'apps', SUPERAGENT_DESKTOP_CONTROL_FILE: none, SUPERAGENT_DESKTOP_OUT: 'C:\\work\\shop' });
    assert.deepEqual(toolsFor('off'), []);
    assert.equal(toolsFor('apps', 'win32'), TOOLS);
    assert.equal(toolsFor('full', 'linux'), TOOLS);
    const full = toolsFor('full', 'win32').map((tool) => tool.name);
    assert.deepEqual(full, [...TOOLS.map((tool) => tool.name), 'desktop_screens', 'desktop_move']);
    assert.match(toolsFor('full', 'win32').find((tool) => tool.name === 'desktop_click').inputSchema.properties.window.description, /primary/);
    // The employee is told about the screen only when it has it, and to stop when the person turns it off.
    assert.equal(desktopHint('apps', 'win32'), DESKTOP_HINT);
    assert.ok(desktopHint('full', 'win32').endsWith(SCREEN_HINT));
    assert.equal(desktopHint('full', 'linux').includes(SCREEN_HINT), false);
    for (const tool of SCREEN_TOOLS) assert.match(SCREEN_HINT, new RegExp(tool.name));
    assert.match(SCREEN_HINT, /primary[\s\S]*zoom[\s\S]*立刻停手/);
  });

  it('decides each action by the setting in force at that moment', () => {
    assert.match(refusal('off', 'desktop_windows'), /已关闭屏幕控制/);
    assert.match(refusal('off', 'desktop_click', { window: '微信' }), /turned off/);
    assert.equal(refusal('apps', 'desktop_click', { window: '微信', x: 1, y: 1 }), null);
    assert.equal(refusal('apps', 'desktop_screenshot', { window: 'screen' }), null);
    for (const window of ['primary', 'Main', '主屏幕', 'screen:2', 'Display 1', ' 屏幕2 ']) assert.match(refusal('apps', 'desktop_screenshot', { window }), /完全控制主屏幕/, window);
    assert.match(refusal('apps', 'desktop_move', { x: 1, y: 1 }), /full screen control/);
    assert.match(refusal('apps', 'desktop_screens'), /full screen control/);
    // A program whose title only contains such a word is a window like any other.
    assert.equal(refusal('apps', 'desktop_click', { window: 'Main Menu - Game' }), null);
    for (const [tool, args] of [['desktop_move', { x: 1, y: 1 }], ['desktop_screens', {}], ['desktop_click', { window: 'screen:2', x: 1, y: 1 }]]) assert.equal(refusal('full', tool, args), null);
  });

  it('stops the employee in the middle of a task when the person turns it off', async () => {
    const calls = [];
    const helper = {
      call: async (op, args) => {
        calls.push([op, args.window ?? null]);
        if (op === 'shot') { writeFileSync(args.path, Buffer.from('png')); return { window: args.window, picture: { width: 1280, height: 800 }, zoom: args.zoomWidth ? { x: args.zoomX, y: args.zoomY, width: args.zoomWidth, height: args.zoomHeight } : undefined }; }
        if (op === 'screens') return { screens: [{ screen: 'screen:1', primary: true }] };
        return { moved: { x: args.x, y: args.y } };
      },
    };
    const desktop = new Desktop({ helper, state: async () => 'available', heard: async () => [] });
    let mode = 'full';
    const call = (id, name, args) => handle({ id, method: 'tools/call', params: { name, arguments: args } }, desktop, async () => {}, () => mode);
    assert.equal((await handle({ id: 0, method: 'tools/list' }, desktop, async () => {}, () => mode)).result.tools.length, process.platform === 'win32' ? TOOLS.length + SCREEN_TOOLS.length : TOOLS.length);
    assert.deepEqual(JSON.parse((await call(1, 'desktop_screens', {})).result.content[0].text).screens, [{ screen: 'screen:1', primary: true }]);
    // Moving the mouse on the main screen answers with a picture of that screen.
    const moved = await call(2, 'desktop_move', { window: 'primary', x: 640, y: 400 });
    assert.deepEqual(JSON.parse(moved.result.content[0].text).moved, { x: 640, y: 400 });
    assert.equal(moved.result.content[1].type, 'image');
    const zoomed = await call(3, 'desktop_screenshot', { window: 'primary', zoom: { x: 10, y: 20, width: 300, height: 100 } });
    assert.deepEqual(JSON.parse(zoomed.result.content[0].text).zoom, { x: 10, y: 20, width: 300, height: 100 });
    assert.deepEqual(calls, [['screens', null], ['move', 'primary'], ['shot', 'primary'], ['shot', 'primary']]);
    // Narrowed to programs: the screen's own tools stop, windows go on.
    mode = 'apps';
    const narrowed = await call(4, 'desktop_move', { window: 'primary', x: 1, y: 1 });
    assert.equal(narrowed.result.isError, true);
    assert.match(narrowed.result.content[0].text, /完全控制主屏幕/);
    assert.equal((await call(5, 'desktop_move', { window: '微信', x: 1, y: 1 })).result.isError, true);
    assert.equal((await call(6, 'desktop_key', { window: '微信', keys: 'enter', look: false })).result.isError, undefined);
    // Turned off: nothing reaches the screen, not even a look, and nothing waits for the screen's turn.
    mode = 'off';
    const before = calls.length;
    let claimed = 0;
    for (const [name, args] of [['desktop_click', { window: '微信', x: 1, y: 1 }], ['desktop_screenshot', {}], ['desktop_windows', {}], ['desktop_type', { text: 'hi' }]]) {
      const stopped = await handle({ id: 9, method: 'tools/call', params: { name, arguments: args } }, desktop, async () => { claimed++; }, () => mode);
      assert.equal(stopped.result.isError, true, name);
      assert.match(stopped.result.content[0].text, /已关闭屏幕控制/);
    }
    assert.equal(calls.length, before);
    assert.equal(claimed, 0);
    assert.deepEqual((await handle({ id: 10, method: 'tools/list' }, desktop, async () => {}, () => mode)).result.tools, []);
  });
});

// Real windows on this computer's screen: run with SUPERAGENT_DESKTOP_TEST=1 on an unlocked Windows desktop.
const real = process.platform === 'win32' && process.env.SUPERAGENT_DESKTOP_TEST === '1';
describe('desktop control: real Windows programs', { skip: real ? false : 'needs an unlocked Windows desktop (SUPERAGENT_DESKTOP_TEST=1)' }, () => {
  it('opens Notepad, types Chinese on two lines, reads it back, and sees it', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'desktop-real-'));
    const desktop = new Desktop({ output: folder, heard: async () => [] });
    let pid = null;
    try {
      const [opened] = await desktop.run('desktop_open', { app: 'notepad' });
      pid = opened.opened.pid;
      const window = opened.opened.window;
      await desktop.run('desktop_type', { window, text: '你好，桌面\nsecond line', look: false });
      const [read] = await desktop.run('desktop_read', { window, filter: 'Text' });
      assert.ok(read.controls.some((control) => control.value === '你好，桌面\r\nsecond line'), JSON.stringify(read.controls));
      const [shot, png] = await desktop.run('desktop_screenshot', { window });
      assert.ok(shot.picture.width > 100);
      assert.equal(Buffer.from(png, 'base64').subarray(1, 4).toString(), 'PNG');
      await assert.rejects(desktop.run('desktop_click', { window, name: 'No Such Button Here' }), /No control named/);
    } finally {
      desktop.close();
      if (pid) try { process.kill(pid); } catch { /* closed */ }
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

// The screen itself: looks at it and moves the mouse (and puts it back), presses nothing. SUPERAGENT_DESKTOP_TEST=1.
describe('desktop control: this computer\'s real screen', { skip: real ? false : 'needs a Windows desktop (SUPERAGENT_DESKTOP_TEST=1)' }, () => {
  it('lists the screens, pictures the main one with a part enlarged, and moves the mouse without clicking', async () => {
    const desktop = new Desktop({ heard: async () => [], state: async () => 'available' });
    try {
      const [{ screens, mouse }] = await desktop.run('desktop_screens', {});
      assert.equal(screens[0].screen, 'screen:1');
      assert.equal(screens[0].primary, true);
      assert.ok(screens[0].picture.width <= 1280 && screens[0].picture.width > 100);
      const [shot, png] = await desktop.run('desktop_screenshot', { window: 'primary' });
      assert.equal(shot.window, 'primary');
      assert.deepEqual(shot.picture, screens[0].picture);
      assert.equal(Buffer.from(png, 'base64').subarray(1, 4).toString(), 'PNG');
      const [zoomed] = await desktop.run('desktop_screenshot', { window: 'screen:1', zoom: { x: 0, y: 0, width: 200, height: 100 } });
      assert.deepEqual(zoomed.zoom, { x: 0, y: 0, width: 200, height: 100 });
      assert.ok(zoomed.picture.width > 200);
      await assert.rejects(desktop.run('desktop_screenshot', { window: 'screen:99' }), /This computer has \d+ screen/);
      const [moved] = await desktop.run('desktop_move', { window: 'primary', x: 321, y: 234, waitMs: 50, look: false });
      assert.deepEqual(moved.moved, { x: 321, y: 234 });
      const [{ mouse: now }] = await desktop.run('desktop_screens', {});
      assert.ok(Math.abs(now.x - 321) <= 1 && Math.abs(now.y - 234) <= 1, JSON.stringify(now));
      if (mouse) await desktop.run('desktop_move', { window: mouse.screen, x: mouse.x, y: mouse.y, waitMs: 0, look: false });
    } finally {
      desktop.close();
    }
  });
});
