import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BROWSER_HINT, DESKTOP_HINT, codexMcpArgs, desktopServer } from './agent.mjs';
import { PERSON_SAID_NOTE } from './browser-mcp.mjs';
import { Desktop, DesktopHelper, TOOLS, handle, helperLibrary } from './desktop-mcp.mjs';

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
