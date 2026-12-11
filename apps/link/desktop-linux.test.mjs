import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { desktopServer } from './agent.mjs';
import { desktopState } from './desktop.mjs';
import {
  DESKTOP_COMMANDS, DISPLAY_COMMANDS, LinuxDesktopHelper, desktopCommand, findProgram, installedPrograms, missingPackages, parseWindows, pngSize,
  startDisplay, which, xdotoolKeys,
} from './desktop-linux.mjs';

const WMCTRL = [
  '0x02a00003  0 4321   10   40  800  600 host 无标题文档 - LibreOffice Writer',
  '0x03000007  0 4400  100  120  640  480 host Files',
  '0x01200002 -1 900     0    0 1920 1080 host Desktop',
  '',
].join('\n');

test('window lists, keys and launcher lines are read the way the tools give them', () => {
  assert.deepEqual(parseWindows(WMCTRL), [
    { window: '0x02a00003', title: '无标题文档 - LibreOffice Writer', pid: 4321, x: 10, y: 40, width: 800, height: 600 },
    { window: '0x03000007', title: 'Files', pid: 4400, x: 100, y: 120, width: 640, height: 480 },
  ]);
  assert.deepEqual(xdotoolKeys('ctrl+a delete'), ['ctrl+a', 'Delete']);
  assert.deepEqual(xdotoolKeys('Win+D alt+F4 enter pagedown'), ['super+d', 'alt+F4', 'Return', 'Next']);
  assert.throws(() => xdotoolKeys('ctrl+bogus'), /Unknown key/);
  assert.equal(desktopCommand('/usr/bin/soffice --writer %U'), '/usr/bin/soffice --writer');
  assert.equal(desktopCommand('env A=1 app --rate=50%% %f'), 'env A=1 app --rate=50%');
});

test('a program is found by the name its menu entry shows, in any language', () => {
  const files = {
    'writer.desktop': '[Desktop Entry]\nType=Application\nName=LibreOffice Writer\nName[zh_CN]=LibreOffice 文字处理\nExec=libreoffice --writer %U\n\n[Desktop Action New]\nName=New\nExec=libreoffice --writer --new\n',
    'hidden.desktop': '[Desktop Entry]\nType=Application\nName=Hidden Thing\nNoDisplay=true\nExec=hidden\n',
    'org.gnome.Nautilus.desktop': '[Desktop Entry]\nType=Application\nName=Files\nExec=nautilus --new-window %U\n',
  };
  const programs = installedPrograms({ HOME: '/home/u' }, (path) => files[path.split(/[\\/]/).pop()], (folder) => {
    if (!folder.replace(/\\/g, '/').endsWith('/usr/share/applications')) throw new Error('none');
    return Object.keys(files);
  });
  assert.deepEqual(programs.map((item) => item.name), ['LibreOffice Writer', 'Files']);
  assert.equal(findProgram('文字处理', programs).command, 'libreoffice --writer');
  assert.equal(findProgram('files', programs).command, 'nautilus --new-window');
  assert.equal(findProgram('nautilus', programs).name, 'Files');
  assert.equal(findProgram('photoshop', programs), null);
});

test('what is missing is named by its package', () => {
  const have = new Set(['xdotool', 'xclip']);
  assert.deepEqual(missingPackages(DESKTOP_COMMANDS, {}, (command) => (have.has(command) ? '/usr/bin/' + command : null)), ['wmctrl', 'imagemagick']);
  assert.deepEqual(missingPackages(DISPLAY_COMMANDS, {}, () => '/usr/bin/x'), []);
});

/** A helper whose tools are recorded, on a screen with the two windows above; the Writer window is in front. */
function fake(answers = {}) {
  const calls = [];
  const helper = new LinuxDesktopHelper({
    env: { DISPLAY: ':99', PATH: '' }, sleep: async () => {}, find: () => '/usr/bin/tool',
    exec: async (file, args) => {
      calls.push([file, ...args].join(' '));
      if (file === 'wmctrl' && args[0] === '-l') return WMCTRL;
      if (file === 'xdotool' && args[0] === 'getactivewindow') return String(0x02a00003);
      if (file === 'xdotool' && args[0] === 'getwindowgeometry') return Number(args[2]) === 0x02a00003 ? 'WINDOW=1\nX=12\nY=70\nWIDTH=796\nHEIGHT=568\nSCREEN=0\n' : 'X=100\nY=150\nWIDTH=640\nHEIGHT=450\n';
      if (file === 'xdotool' && args[0] === 'getdisplaygeometry') return '1920 1080\n';
      return answers[file]?.(args) ?? '';
    },
  });
  return { helper, calls, acts: () => calls.filter((line) => !/^(wmctrl -l|xdotool get)/.test(line)) };
}

test('clicks land where the picture says, in the window that was named', async () => {
  const { helper, acts } = fake();
  const listed = await helper.call('windows', { filter: 'files' });
  assert.deepEqual(listed.windows.map((item) => [item.window, item.title, item.front]), [['0x03000007', 'Files', false]]);

  // x, y are pixels in the window's picture: the window's place on the screen is added.
  assert.deepEqual(await helper.call('click', { window: 'Files', x: 20, y: 30, double: true }), { clicked: 'x 20, y 30', double: true });
  assert.deepEqual(acts(), ['wmctrl -i -a 0x03000007', 'xdotool mousemove --sync 120 180', 'xdotool click --repeat 2 --delay 90 1']);

  // No window named: the one in front; no point: its middle. "screen" takes the numbers as they are.
  const again = fake();
  await again.helper.call('click', { button: 'right' });
  assert.deepEqual(again.acts(), ['wmctrl -i -a 0x02a00003', 'xdotool mousemove --sync 410 354', 'xdotool click 3']);
  const whole = fake();
  await whole.helper.call('scroll', { window: 'screen', direction: 'down', amount: 5, x: 300, y: 400 });
  assert.deepEqual(whole.acts(), ['xdotool mousemove --sync 300 400', 'xdotool click --repeat 5 --delay 40 5']);

  await assert.rejects(helper.call('click', { window: 'Photoshop', x: 1, y: 1 }), /No open window matches "Photoshop"/);
  await assert.rejects(helper.call('click', { name: '保存' }), /not available here.*desktop_screenshot/);
  assert.deepEqual(await helper.call('read', { window: 'Files' }), { controls: [], note: 'This computer runs Linux, where windows do not list their controls: look with desktop_screenshot and click by x and y from the picture.' });
});

test('typing, keys and drags go through the keyboard and mouse, line by line', async () => {
  const { helper, acts } = fake();
  assert.deepEqual(await helper.call('type', { window: 'Writer', text: '第一行\n-second', x: 5, y: 5, replace: true, enter: true }), { typed: 11, how: 'typed' });
  assert.deepEqual(acts(), [
    'wmctrl -i -a 0x02a00003', 'xdotool mousemove --sync 17 75', 'xdotool click 1',
    'xdotool key --clearmodifiers ctrl+a BackSpace',
    'xdotool type --clearmodifiers --delay 12 -- 第一行', 'xdotool key --clearmodifiers Return',
    'xdotool type --clearmodifiers --delay 12 -- -second', 'xdotool key --clearmodifiers Return',
  ]);
  const keys = fake();
  assert.deepEqual(await keys.helper.call('key', { keys: 'ctrl+s enter', repeat: 2 }), { pressed: 'ctrl+s enter', times: 2 });
  assert.deepEqual(keys.acts().slice(1), ['xdotool key --clearmodifiers ctrl+s Return', 'xdotool key --clearmodifiers ctrl+s Return']);
  const drag = fake();
  assert.deepEqual(await drag.helper.call('drag', { window: 'Files', fromX: 0, fromY: 0, toX: 80, toY: 40 }), { dragged: true });
  const moves = drag.acts();
  assert.equal(moves[1], 'xdotool mousemove --sync 100 150');
  assert.equal(moves[2], 'xdotool mousedown 1');
  assert.equal(moves.at(-2), 'xdotool mousemove --sync 180 190');
  assert.equal(moves.at(-1), 'xdotool mouseup 1');
});

test('without a screen or the tools the employee is told what to report', async () => {
  await assert.rejects(new LinuxDesktopHelper({ env: { PATH: '' } }).call('windows'), /没有可用的图形桌面/);
  await assert.rejects(new LinuxDesktopHelper({ env: { DISPLAY: ':99', PATH: '' }, find: () => null }).call('windows'), /sudo apt install -y xdotool wmctrl imagemagick xclip/);
});

test('the desktop tools are offered on Linux only when there is a display', async () => {
  const project = { directory: '/work' };
  assert.equal(desktopServer(project, {}, 'linux'), null);
  assert.equal(desktopServer(project, { DISPLAY: ':99', SUPERAGENT_DESKTOP_DISABLED: '1' }, 'linux'), null);
  const server = desktopServer(project, { DISPLAY: ':0', SUPERAGENT_DISPLAY: ':99', XAUTHORITY: '/x', HOME: '/home/u', SECRET: 'no' }, 'linux');
  assert.deepEqual(server.env, { DISPLAY: ':99', XAUTHORITY: '/x', HOME: '/home/u', SUPERAGENT_DESKTOP_OUT: '/work' });
  assert.equal(desktopServer(project, {}, 'darwin'), null);
  // Link's own display is always there: no lock screen or remote desktop to wait for.
  const saved = process.env.DISPLAY;
  process.env.DISPLAY = ':99';
  try {
    assert.equal(await desktopState('linux', async () => '1920 1080'), 'available');
    assert.equal(await desktopState('linux', async () => { throw new Error('no display'); }), 'unknown');
  } finally {
    if (saved === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = saved;
  }
});

test('a display someone named is used as it is; without Xvfb there is none', async () => {
  assert.deepEqual(
    (({ display, own, vnc }) => ({ display, own, vnc }))(await startDisplay({ env: { SUPERAGENT_DISPLAY: ':0' }, dataDir: '/nowhere' })),
    { display: ':0', own: false, vnc: null },
  );
  assert.equal(await startDisplay({ env: {}, dataDir: '/nowhere', find: () => null }), null);
});

test('the size of a picture is read from the file', () => {
  const folder = mkdtempSync(join(tmpdir(), 'sa-png-'));
  try {
    const file = join(folder, 'a.png');
    const head = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
    head.writeUInt32BE(13, 8);
    head.write('IHDR', 12, 'latin1');
    head.writeUInt32BE(1024, 16);
    head.writeUInt32BE(768, 20);
    writeFileSync(file, head);
    assert.deepEqual(pngSize(file), { width: 1024, height: 768 });
    writeFileSync(file, 'not a picture at all, just text');
    assert.throws(() => pngSize(file), /could not be read/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

// The real thing, where it can run: a Linux computer with Xvfb and the tools (the Linux package job in CI).
const real = process.platform === 'linux' && [...Object.keys(DESKTOP_COMMANDS), ...Object.keys(DISPLAY_COMMANDS), 'xterm', 'openbox'].every((command) => which(command));

test('on a real virtual display: a program opens, is seen, typed into and closed, with nobody looking', { skip: real ? false : 'needs Linux with Xvfb, openbox, xdotool, wmctrl, ImageMagick, xclip and xterm' }, async () => {
  const folder = mkdtempSync(join(tmpdir(), 'sa-display-'));
  const display = await startDisplay({ env: { ...process.env, SUPERAGENT_DISPLAY: '', SUPERAGENT_DISPLAY_SIZE: '1280x800', SUPERAGENT_VNC: '0' }, dataDir: folder });
  assert.ok(display?.own, 'Link started its own display');
  const env = { ...process.env, DISPLAY: display.display, XAUTHORITY: display.xauthority };
  try {
    // The cookie is needed: the display refuses a client without it.
    assert.throws(() => execFileSync('xdotool', ['getdisplaygeometry'], { env: { ...env, XAUTHORITY: join(folder, 'none') }, stdio: 'pipe' }));
    assert.equal(execFileSync('xdotool', ['getdisplaygeometry'], { env }).toString().trim(), '1280 800');

    const out = join(folder, 'typed.txt');
    const script = join(folder, 'notes.sh');
    writeFileSync(script, `#!/bin/sh\nexec xterm -T "Link Notes" -e sh -c 'cat > "${out}"'\n`);
    chmodSync(script, 0o755);
    const helper = new LinuxDesktopHelper({ env });
    const opened = await helper.call('open', { app: script });
    assert.equal(opened.opened?.title, 'Link Notes');
    assert.deepEqual((await helper.call('windows', { filter: 'notes' })).windows.map((item) => item.title), ['Link Notes']);
    // Opening it again brings the same window forward instead of starting a second one.
    assert.equal((await helper.call('open', { app: 'Link Notes' })).how, 'already open');

    const picture = join(folder, 'window.png');
    const shot = await helper.call('shot', { window: 'Link Notes', path: picture });
    assert.ok(shot.picture.width > 100 && shot.picture.height > 50, 'a picture of the window');
    const screen = await helper.call('shot', { window: 'screen', path: join(folder, 'screen.png') });
    assert.deepEqual(screen, { window: 'screen', picture: { width: 1280, height: 800 } });

    await helper.call('click', { window: 'Link Notes', x: 40, y: 40 });
    await helper.call('type', { window: 'Link Notes', text: 'hello from link\nsecond line', enter: true });
    await helper.call('key', { window: 'Link Notes', keys: 'ctrl+d' });
    for (let i = 0; i < 50 && (!existsSync(out) || !readFileSync(out, 'utf8').includes('second line')); i += 1) await new Promise((done) => setTimeout(done, 100));
    assert.equal(readFileSync(out, 'utf8'), 'hello from link\nsecond line\n');
    // The program ended with its input: its window is gone.
    for (let i = 0; i < 50 && (await helper.call('windows', { filter: 'notes' })).windows.length; i += 1) await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual((await helper.call('windows', { filter: 'notes' })).windows, []);
  } finally {
    display.stop();
    rmSync(folder, { recursive: true, force: true });
  }
});
