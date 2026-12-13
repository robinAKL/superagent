/**
 * SuperAgent Link on Linux: the employees' screen, and their hands on it.
 *
 * The screen is a virtual display that belongs to Link (Xvfb, with a small window manager): it is there whether or
 * not a person is looking, so closing a remote desktop, locking the computer or logging out of the console changes
 * nothing for the employee. A person watches or takes over through VNC on this computer's own loopback address.
 * On it the employee works with the X11 tools every distribution ships: wmctrl (windows), ImageMagick's import
 * (pictures), xdotool (mouse and keyboard) and xclip (pasting). The operations and their answers are the ones
 * desktop-helper.cs gives on Windows, so desktop-mcp.mjs serves both.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

/** What the desktop tools need, and the Ubuntu/Debian package each comes in. */
export const DESKTOP_COMMANDS = { xdotool: 'xdotool', wmctrl: 'wmctrl', import: 'imagemagick', xclip: 'xclip' };
export const DISPLAY_COMMANDS = { Xvfb: 'xvfb', xauth: 'xauth' };
const WINDOW_MANAGERS = ['openbox', 'xfwm4', 'metacity', 'marco', 'fluxbox', 'icewm'];

/** The full path of a command on PATH, or null. */
export function which(command, env = process.env) {
  if (isAbsolute(command)) return existsSync(command) ? command : null;
  for (const folder of String(env.PATH ?? '').split(delimiter)) {
    if (!folder) continue;
    const candidate = join(folder, command);
    try { accessSync(candidate, constants.X_OK); if (statSync(candidate).isFile()) return candidate; } catch { /* not here */ }
  }
  return null;
}

/** The packages to install for the commands that are missing ("sudo apt install -y …"), or [] when all are there. */
export function missingPackages(commands, env = process.env, find = which) {
  return [...new Set(Object.entries(commands).filter(([command]) => !find(command, env)).map(([, pkg]) => pkg))];
}

/** The display the employees work on: one a person named, the one Link started, or the session's own. */
export function displayOf(env = process.env) {
  return env.SUPERAGENT_DISPLAY || env.DISPLAY || '';
}

/**
 * Starts Link's own display and returns { display, xauthority, vnc, stop }. With SUPERAGENT_DISPLAY set (for example
 * ":0", a person's own X session) nothing is started and that display is used. Returns null when Xvfb is not
 * installed: Link then runs without desktop tools, and web work still goes through the background browser.
 */
export async function startDisplay({
  env = process.env, dataDir, size = env.SUPERAGENT_DISPLAY_SIZE || '1920x1080', find = which, start = spawn, run = execFileAsync, exists = existsSync,
  sleep = delay, log = () => {},
} = {}) {
  if (env.SUPERAGENT_DISPLAY) return { display: env.SUPERAGENT_DISPLAY, xauthority: env.XAUTHORITY ?? '', vnc: null, own: false, stop() {} };
  if (!find('Xvfb', env) || !find('xauth', env)) return null;
  let number = 99;
  while (number < 140 && (exists(`/tmp/.X11-unix/X${number}`) || exists(`/tmp/.X${number}-lock`))) number += 1;
  const display = `:${number}`;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Only this account may connect to the display: a fresh cookie each time, never "-ac".
  const xauthority = join(dataDir, 'display.xauth');
  writeFileSync(xauthority, '', { mode: 0o600 });
  await run('xauth', ['-f', xauthority, 'add', display, '.', randomBytes(16).toString('hex')]);
  const children = [];
  const launch = (command, args) => {
    const child = start(command, args, { stdio: 'ignore', env: { ...env, DISPLAY: display, XAUTHORITY: xauthority } });
    child.on?.('error', (error) => log(`${command} could not start: ${error.message}`));
    children.push(child);
    return child;
  };
  const stop = () => { for (const child of children.reverse()) { try { child.kill(); } catch { /* already gone */ } } };
  const server = launch('Xvfb', [display, '-screen', '0', `${/^\d{3,5}x\d{3,5}$/.test(size) ? size : '1920x1080'}x24`, '-nolisten', 'tcp', '-auth', xauthority]);
  let failed = false;
  server.once?.('exit', () => { failed = true; });
  for (let i = 0; i < 100 && !failed && !exists(`/tmp/.X11-unix/X${number}`); i += 1) await sleep(100);
  if (failed || !exists(`/tmp/.X11-unix/X${number}`)) { stop(); throw new Error(`The virtual display ${display} did not start.`); }
  // Windows need a window manager to come to the front, be moved and be closed like on any desktop.
  const manager = WINDOW_MANAGERS.find((name) => find(name, env));
  if (manager) {
    launch(manager, []);
    // Until it has taken the screen, windows cannot be listed or brought forward.
    if (find('wmctrl', env)) {
      for (let i = 0; i < 50; i += 1) {
        try { await run('wmctrl', ['-m'], { env: { ...env, DISPLAY: display, XAUTHORITY: xauthority }, timeout: 5000 }); break; } catch { await sleep(100); }
      }
    }
  } else log('No window manager found (sudo apt install -y openbox): windows will have no title bars.');
  // A person looks at, or takes over, the same screen through VNC. Loopback only, behind a password of its own.
  let vnc = null;
  if (find('x11vnc', env) && env.SUPERAGENT_VNC !== '0') {
    const secret = join(dataDir, 'vnc.pass');
    const plain = join(dataDir, 'vnc-password.txt');
    try {
      if (!exists(secret) || !exists(plain)) {
        const password = randomBytes(6).toString('base64url').slice(0, 8);
        await run('x11vnc', ['-storepasswd', password, secret]);
        writeFileSync(plain, password + '\n', { mode: 0o600 });
      }
      const port = Number(env.SUPERAGENT_VNC_PORT) || 5900 + number;
      launch('x11vnc', ['-display', display, '-auth', xauthority, '-rfbauth', secret, '-localhost', '-rfbport', String(port), '-forever', '-shared', '-quiet', '-noxdamage']);
      vnc = { port, passwordFile: plain, secretFile: secret };
    } catch (error) {
      log(`VNC was not started: ${error.message}`);
    }
  }
  return { display, xauthority, vnc, own: true, stop };
}

/** Width and height of a PNG file, from its header. */
export function pngSize(file) {
  const handle = openSync(file, 'r');
  try {
    const head = Buffer.alloc(24);
    readSync(handle, head, 0, 24, 0);
    if (head.toString('latin1', 1, 4) !== 'PNG') throw new Error('The picture could not be read.');
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } finally {
    closeSync(handle);
  }
}

/** `wmctrl -l -p -G` → windows. Docks and desktops (desktop -1 with no title of their own) are left out. */
export function parseWindows(text) {
  const windows = [];
  for (const line of String(text ?? '').split('\n')) {
    const match = /^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(-?\d+)\s+(-?\d+)\s+(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/i.exec(line.trim());
    if (!match) continue;
    const title = (match[9] ?? '').trim();
    if (!title || (match[2] === '-1' && /^(desktop|xfce4-panel|plank)$/i.test(title))) continue;
    windows.push({ window: match[1].toLowerCase(), title, pid: Number(match[3]), x: Number(match[4]), y: Number(match[5]), width: Number(match[6]), height: Number(match[7]) });
  }
  return windows;
}

const KEY_NAMES = {
  ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', win: 'super', windows: 'super', cmd: 'super', super: 'super', meta: 'super',
  enter: 'Return', return: 'Return', tab: 'Tab', esc: 'Escape', escape: 'Escape', space: 'space', backspace: 'BackSpace',
  delete: 'Delete', del: 'Delete', insert: 'Insert', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', capslock: 'Caps_Lock', printscreen: 'Print', menu: 'Menu', apps: 'Menu',
  plus: 'plus', minus: 'minus', comma: 'comma', period: 'period',
};

/** "ctrl+a delete" → ["ctrl+a", "Delete"], as xdotool names keys. Throws on a key it does not know. */
export function xdotoolKeys(keys) {
  const chords = String(keys ?? '').trim().split(/\s+/).filter(Boolean);
  if (!chords.length) throw new Error('keys is required, for example "enter" or "ctrl+s".');
  return chords.map((chord) => chord.split('+').map((part) => {
    const key = part.trim();
    const lower = key.toLowerCase();
    if (KEY_NAMES[lower]) return KEY_NAMES[lower];
    if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) return lower.toUpperCase();
    if ([...key].length === 1) return /[a-z]/i.test(key) ? lower : key;
    throw new Error(`Unknown key "${part}". Use names like enter, esc, tab, ctrl+c, alt+f4, f5, up, pagedown.`);
  }).join('+'));
}

/** The Exec line of a .desktop entry as a command for sh: its %-codes (file, URL, icon) are dropped. */
export function desktopCommand(exec) {
  return String(exec ?? '').replace(/%%/g, '\u0000').replace(/%[a-zA-Z]/g, '').replace(/\u0000/g, '%').replace(/\s+/g, ' ').trim();
}

/** The installed programs (.desktop entries): { name, names, command, file }. */
export function installedPrograms(env = process.env, read = readFileSync, list = readdirSync) {
  const home = env.HOME || homedir();
  const folders = [
    join(home, '.local', 'share', 'applications'), '/usr/local/share/applications', '/usr/share/applications',
    '/var/lib/snapd/desktop/applications', '/var/lib/flatpak/exports/share/applications', join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'applications'),
  ];
  const seen = new Set();
  const programs = [];
  for (const folder of folders) {
    let files = [];
    try { files = list(folder).filter((file) => file.endsWith('.desktop')); } catch { continue; }
    for (const file of files) {
      if (seen.has(file)) continue;
      seen.add(file);
      let text = '';
      try { text = String(read(join(folder, file), 'utf8')); } catch { continue; }
      const entry = /\[Desktop Entry\]([\s\S]*?)(?:\n\[|$)/.exec(text)?.[1] ?? '';
      const value = (key) => new RegExp(`^${key}=(.*)$`, 'm').exec(entry)?.[1]?.trim() ?? '';
      if (value('Type') && value('Type') !== 'Application') continue;
      if (/^true$/i.test(value('NoDisplay')) || /^true$/i.test(value('Hidden'))) continue;
      const command = desktopCommand(value('Exec'));
      if (!command) continue;
      const names = [...entry.matchAll(/^(?:Name|GenericName)(?:\[[^\]]+\])?=(.*)$/gm)].map((match) => match[1].trim()).filter(Boolean);
      programs.push({ name: value('Name') || file.replace(/\.desktop$/, ''), names: [...new Set([...names, file.replace(/\.desktop$/, '')])], command, file: join(folder, file) });
    }
  }
  return programs;
}

/** The program a person means by `app`: an exact name first, then one that contains it. */
export function findProgram(app, programs) {
  const wanted = String(app ?? '').trim().toLowerCase();
  if (!wanted) return null;
  return programs.find((program) => program.names.some((name) => name.toLowerCase() === wanted))
    ?? programs.find((program) => program.names.some((name) => name.toLowerCase().includes(wanted)))
    ?? null;
}

const BUTTONS = { left: 1, middle: 2, right: 3 };
const WHEEL = { up: 4, down: 5, left: 6, right: 7 };
const NO_CONTROLS = 'This computer runs Linux, where windows do not list their controls: look with desktop_screenshot and click by x and y from the picture.';

/** The desktop operations on Linux. One at a time, like the Windows helper; `exec(file, args, options)` runs a tool. */
export class LinuxDesktopHelper {
  #env;
  #exec;
  #start;
  #sleep;
  #find;
  #queue = Promise.resolve();
  #checked = false;

  constructor({ env = process.env, exec, start = spawn, sleep = delay, find = which } = {}) {
    this.#find = find;
    const display = displayOf(env);
    this.#env = { ...env, ...(display ? { DISPLAY: display } : {}) };
    this.#exec = exec ?? (async (file, args, options = {}) => (await execFileAsync(file, args, { env: this.#env, timeout: 20_000, maxBuffer: 8 * 1024 * 1024, ...options })).stdout);
    this.#start = start;
    this.#sleep = sleep;
  }

  call(op, args = {}) {
    const run = this.#queue.then(() => this.#run(op, args));
    this.#queue = run.catch(() => {});
    return run;
  }

  stop() {}

  async #run(op, args) {
    if (!this.#checked) {
      if (!this.#env.DISPLAY) throw new Error('There is no screen for programs on this computer: SuperAgent Link\'s virtual display is not running. Report: “没有做成：这台电脑没有可用的图形桌面，请运行 superagent-link doctor 检查。”');
      const missing = missingPackages(DESKTOP_COMMANDS, this.#env, this.#find);
      if (missing.length) throw new Error(`The desktop tools are not installed on this computer. Report: “没有做成：这台电脑缺少桌面工具，请运行 sudo apt install -y ${missing.join(' ')}。”`);
      this.#checked = true;
    }
    switch (op) {
      case 'windows': return { windows: await this.#windows(args.filter) };
      case 'open': return this.#open(String(args.app ?? ''), Number(args.waitMs) || 15_000);
      case 'shot': return this.#shot(args.window, String(args.path ?? ''));
      case 'read': return { controls: [], note: NO_CONTROLS };
      case 'click': return this.#click(args);
      case 'type': return this.#type(args);
      case 'key': return this.#key(args);
      case 'scroll': return this.#scroll(args);
      case 'drag': return this.#drag(args);
      default: throw new Error('Unknown desktop operation.');
    }
  }

  async #tool(file, args, options) {
    try {
      return String(await this.#exec(file, args, options) ?? '');
    } catch (error) {
      const said = String(error?.stderr || error?.message || error).trim().split('\n').at(-1)?.slice(0, 300);
      throw new Error(`${file} failed${said ? `: ${said}` : ''}`);
    }
  }

  async #windows(filter = '') {
    let listed = '';
    try {
      listed = await this.#tool('wmctrl', ['-l', '-p', '-G']);
    } catch (error) {
      // A screen with no window manager yet, or none at all, has no list of windows: nothing is open.
      if (!/_NET_CLIENT_LIST|_WIN_CLIENT_LIST/.test(error.message)) throw error;
    }
    const all = parseWindows(listed);
    const front = await this.#front();
    const wanted = String(filter ?? '').trim().toLowerCase();
    return all.map((item) => {
      let app = '';
      try { app = readFileSync(`/proc/${item.pid}/comm`, 'utf8').trim(); } catch { /* gone, or not ours to read */ }
      return { window: item.window, title: item.title, app, pid: item.pid, x: item.x, y: item.y, width: item.width, height: item.height, front: Number(item.window) === front };
    }).filter((item) => !wanted || item.title.toLowerCase().includes(wanted) || item.app.toLowerCase().includes(wanted));
  }

  async #front() {
    try { return Number((await this.#exec('xdotool', ['getactivewindow'])).trim()) || 0; } catch { return 0; }
  }

  /** The window a tool call means; null for the whole screen. */
  async #resolve(window) {
    const wanted = String(window ?? '').trim();
    if (wanted.toLowerCase() === 'screen') return null;
    const all = await this.#windows();
    if (!wanted) {
      const front = all.find((item) => item.front) ?? all.at(-1);
      if (!front) throw new Error('No window is open. Open a program with desktop_open, or use "screen".');
      return front;
    }
    const lower = wanted.toLowerCase();
    const id = /^(0x[0-9a-f]+|\d+)$/i.test(wanted) ? Number(wanted) : NaN;
    const found = all.find((item) => Number(item.window) === id)
      ?? all.find((item) => item.title.toLowerCase() === lower)
      ?? all.find((item) => item.front && (item.title.toLowerCase().includes(lower) || item.app.toLowerCase().includes(lower)))
      ?? all.find((item) => item.title.toLowerCase().includes(lower))
      ?? all.find((item) => item.app.toLowerCase().includes(lower));
    if (!found) throw new Error(`No open window matches "${wanted}". See what is open with desktop_windows, or open the program with desktop_open.`);
    return found;
  }

  async #activate(target) {
    if (!target) return;
    await this.#tool('wmctrl', ['-i', '-a', target.window]);
    await this.#sleep(200);
  }

  /** The window's client area on the screen, where the picture's (0, 0) is. */
  async #origin(target) {
    if (!target) return { x: 0, y: 0 };
    const text = await this.#tool('xdotool', ['getwindowgeometry', '--shell', String(Number(target.window))]);
    const value = (key) => Number(new RegExp(`^${key}=(-?\\d+)$`, 'm').exec(text)?.[1] ?? 0);
    return { x: value('X'), y: value('Y'), width: value('WIDTH'), height: value('HEIGHT') };
  }

  async #point(target, x, y) {
    const origin = await this.#origin(target);
    if (x !== null && y !== null && x !== undefined && y !== undefined && Number.isFinite(Number(x)) && Number.isFinite(Number(y))) {
      return { x: Math.round(origin.x + Number(x)), y: Math.round(origin.y + Number(y)) };
    }
    if (!target) {
      const [width, height] = (await this.#tool('xdotool', ['getdisplaygeometry'])).trim().split(/\s+/).map(Number);
      return { x: Math.round((width || 0) / 2), y: Math.round((height || 0) / 2) };
    }
    return { x: Math.round(origin.x + (origin.width ?? target.width) / 2), y: Math.round(origin.y + (origin.height ?? target.height) / 2) };
  }

  async #shot(window, path) {
    if (!path) throw new Error('path is required.');
    const target = await this.#resolve(window);
    await this.#activate(target);
    await this.#tool('import', ['-window', target ? target.window : 'root', path]);
    const picture = pngSize(path);
    return target ? { window: target.window, title: target.title, app: target.app, picture } : { window: 'screen', picture };
  }

  async #open(app, waitMs) {
    const wanted = app.trim();
    if (!wanted) throw new Error('app is required: a program\'s name, a command, or a path.');
    const before = await this.#windows();
    const programs = installedPrograms(this.#env);
    const program = findProgram(wanted, programs);
    const running = before.find((item) => item.title.toLowerCase().includes(wanted.toLowerCase()) || item.app.toLowerCase() === wanted.toLowerCase()
      || (program && item.app && program.command.split(/[\s/]/).includes(item.app)));
    if (running) {
      await this.#activate(running);
      return { opened: running, how: 'already open' };
    }
    const options = { detached: true, stdio: 'ignore', env: this.#env, cwd: this.#env.HOME || homedir() };
    let how;
    let child;
    if (program) {
      // The launcher line the system itself uses for this program.
      child = this.#start('/bin/sh', ['-c', `exec ${program.command}`], options);
      how = `started "${program.name}"`;
    } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(wanted) || (isAbsolute(wanted) && existsSync(wanted) && !isExecutableFile(wanted))) {
      child = this.#start('xdg-open', [wanted], options);
      how = 'opened with its default program';
    } else {
      const [command, ...rest] = wanted.split(/\s+/);
      const file = which(command, this.#env);
      if (!file) {
        const like = programs.map((item) => item.name).slice(0, 25).join(', ');
        throw new Error(`No program named "${wanted}" is installed on this computer.${like ? ` Installed programs include: ${like}.` : ''}`);
      }
      child = this.#start(file, rest, options);
      how = `ran ${command}`;
    }
    child.on?.('error', () => {});
    child.unref?.();
    const known = new Set(before.map((item) => item.window));
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      await this.#sleep(400);
      const fresh = (await this.#windows()).filter((item) => !known.has(item.window));
      if (fresh.length) {
        const found = fresh.find((item) => item.front) ?? fresh.at(-1);
        await this.#activate(found);
        return { opened: found, how };
      }
    }
    return { how, note: 'The program started but no new window appeared yet. It may still be loading, or ask to sign in. Look with desktop_windows or desktop_screenshot of "screen".' };
  }

  async #click(args) {
    if ((args.name !== undefined && args.name !== '') || args.ref !== undefined) {
      if (args.x === undefined || args.y === undefined) throw new Error(`Clicking by name or ref is not available here. ${NO_CONTROLS}`);
    }
    const target = await this.#resolve(args.window);
    await this.#activate(target);
    const point = await this.#point(target, args.x, args.y);
    const button = BUTTONS[String(args.button ?? 'left')] ?? 1;
    await this.#tool('xdotool', ['mousemove', '--sync', String(point.x), String(point.y)]);
    await this.#tool('xdotool', ['click', ...(args.double ? ['--repeat', '2', '--delay', '90'] : []), String(button)]);
    await this.#sleep(250);
    return { clicked: args.x === undefined ? 'the middle of the window' : `x ${Math.round(Number(args.x))}, y ${Math.round(Number(args.y))}`, ...(args.double ? { double: true } : {}) };
  }

  async #type(args) {
    const text = String(args.text ?? '');
    const target = await this.#resolve(args.window);
    await this.#activate(target);
    if (args.x !== undefined && args.y !== undefined) {
      const point = await this.#point(target, args.x, args.y);
      await this.#tool('xdotool', ['mousemove', '--sync', String(point.x), String(point.y)]);
      await this.#tool('xdotool', ['click', '1']);
      await this.#sleep(200);
    } else if ((args.name !== undefined && args.name !== '') || args.ref !== undefined) {
      throw new Error(`Choosing a box by name or ref is not available here: give x and y. ${NO_CONTROLS}`);
    }
    if (args.replace) await this.#tool('xdotool', ['key', '--clearmodifiers', 'ctrl+a', 'BackSpace']);
    const paste = args.paste === true || text.length > 400;
    if (paste) {
      await this.#copy(text);
      await this.#tool('xdotool', ['key', '--clearmodifiers', 'ctrl+v']);
      await this.#sleep(200);
    } else {
      const lines = text.split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        if (line) await this.#tool('xdotool', ['type', '--clearmodifiers', '--delay', '12', '--', line], { timeout: 60_000 });
        if (index < lines.length - 1) await this.#tool('xdotool', ['key', '--clearmodifiers', args.shiftEnter ? 'shift+Return' : 'Return']);
      }
    }
    if (args.enter) await this.#tool('xdotool', ['key', '--clearmodifiers', 'Return']);
    await this.#sleep(200);
    return { typed: text.length, how: paste ? 'pasted' : 'typed' };
  }

  /** Puts text on the clipboard. xclip stays behind to serve it, so it is not waited for. */
  #copy(text) {
    return new Promise((done, failed) => {
      const child = this.#start('xclip', ['-selection', 'clipboard'], { stdio: ['pipe', 'ignore', 'ignore'], env: this.#env });
      child.once('error', (error) => failed(new Error(`xclip failed: ${error.message}`)));
      child.once('close', (code) => (code ? failed(new Error(`xclip failed (exit ${code}).`)) : done()));
      child.stdin.end(text);
    });
  }

  async #key(args) {
    const chords = xdotoolKeys(args.keys);
    const target = await this.#resolve(args.window);
    await this.#activate(target);
    const times = Math.min(Math.max(Math.round(Number(args.repeat) || 1), 1), 50);
    for (let i = 0; i < times; i += 1) await this.#tool('xdotool', ['key', '--clearmodifiers', ...chords]);
    await this.#sleep(200);
    return { pressed: String(args.keys), times };
  }

  async #scroll(args) {
    const button = WHEEL[String(args.direction ?? '')];
    if (!button) throw new Error('direction must be up, down, left or right.');
    const target = await this.#resolve(args.window);
    await this.#activate(target);
    const point = await this.#point(target, args.x, args.y);
    const amount = Math.min(Math.max(Math.round(Number(args.amount) || 3), 1), 50);
    await this.#tool('xdotool', ['mousemove', '--sync', String(point.x), String(point.y)]);
    await this.#tool('xdotool', ['click', '--repeat', String(amount), '--delay', '40', String(button)]);
    await this.#sleep(250);
    return { scrolled: String(args.direction), amount };
  }

  async #drag(args) {
    for (const key of ['fromX', 'fromY', 'toX', 'toY']) if (!Number.isFinite(Number(args[key]))) throw new Error('fromX, fromY, toX and toY are required.');
    const target = await this.#resolve(args.window);
    await this.#activate(target);
    const from = await this.#point(target, args.fromX, args.fromY);
    const to = await this.#point(target, args.toX, args.toY);
    await this.#tool('xdotool', ['mousemove', '--sync', String(from.x), String(from.y)]);
    await this.#tool('xdotool', ['mousedown', '1']);
    try {
      // In steps: programs follow a drag only when they see the pointer move.
      for (let step = 1; step <= 8; step += 1) {
        await this.#tool('xdotool', ['mousemove', '--sync', String(Math.round(from.x + ((to.x - from.x) * step) / 8)), String(Math.round(from.y + ((to.y - from.y) * step) / 8))]);
        await this.#sleep(30);
      }
    } finally {
      await this.#tool('xdotool', ['mouseup', '1']);
    }
    await this.#sleep(250);
    return { dragged: true };
  }
}

function isExecutableFile(path) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}
