/**
 * SuperAgent Link: the employees' hands on Windows software, as an MCP server named `superagent_desktop`.
 *
 * Any program on this computer (WeChat, Excel, Notepad, an installer, a company app): the employee lists and opens
 * windows, looks at them as pictures, reads the controls Windows knows about (buttons, boxes and their words), and
 * clicks, types, presses keys, scrolls and drags like a person at the computer. It is Windows' own UI Automation,
 * window capture and SendInput, run by desktop-helper.cs in one PowerShell process: nothing depends on Codex's or
 * Claude's desktop apps being open. Unlike the background browser it does use the screen, so it needs the session
 * unlocked and connected (desktop.mjs).
 *
 * How far it goes is the person's switch on this computer (desktop-control.mjs), read again before every action:
 * off (nothing), apps (programs' windows, the default) or full (the screen itself: a chosen monitor, the mouse moved
 * freely, a part of the picture enlarged).
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { PERSON_SAID_NOTE, roomClaim, roomHeard, screenshotPath } from './browser-mcp.mjs';
import { desktopState } from './desktop.mjs';
import { desktopControl } from './desktop-control.mjs';
import { LinuxDesktopHelper } from './desktop-linux.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const HELPER_SOURCE = join(HERE, 'desktop-helper.cs');
const ASSEMBLIES = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase', 'System.Drawing', 'System.Windows.Forms', 'System.Web.Extensions'];

/** Where the compiled helper is kept between tasks: compiling it takes a few seconds, loading it a moment. */
export function helperLibrary(env = process.env, source = readFileSync(HELPER_SOURCE)) {
  const folder = env.SUPERAGENT_DESKTOP_CACHE || join(env.LOCALAPPDATA || tmpdir(), 'SuperAgentLink', 'desktop');
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return join(folder, `desktop-helper-${hash}.dll`);
}

/** The PowerShell that compiles (once) and runs the helper, answering one base64 line per request line. */
export const BOOTSTRAP = [
  "$ErrorActionPreference = 'Stop'",
  '$dll = $env:SUPERAGENT_DESKTOP_DLL',
  'if (-not (Test-Path -LiteralPath $dll)) {',
  '  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dll) | Out-Null',
  "  $tmp = $dll -replace '\\.dll$', \".$PID.dll\"",
  `  Add-Type -LiteralPath $env:SUPERAGENT_DESKTOP_CS -ReferencedAssemblies ${ASSEMBLIES.join(',')} -OutputAssembly $tmp -OutputType Library`,
  '  try { Move-Item -LiteralPath $tmp -Destination $dll -Force } catch { if (-not (Test-Path -LiteralPath $dll)) { throw } }',
  '}',
  ...ASSEMBLIES.map((name) => `Add-Type -AssemblyName ${name}`),
  'Add-Type -LiteralPath $dll',
  '[SuperAgentDesktop.Helper]::Init()',
  "[Console]::Out.WriteLine('ready')",
  'while ($true) { $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }; [Console]::Out.WriteLine([SuperAgentDesktop.Helper]::Run($line)) }',
].join('\n');

function spawnHelper(env = process.env) {
  const system32 = join(env.SystemRoot ?? 'C:\\Windows', 'System32');
  const powershell = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(BOOTSTRAP, 'utf16le').toString('base64')], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, SUPERAGENT_DESKTOP_CS: HELPER_SOURCE, SUPERAGENT_DESKTOP_DLL: helperLibrary(env) },
  });
}

/** One PowerShell running desktop-helper.cs; requests go one at a time. It is started again if it dies or hangs. */
export class DesktopHelper {
  #spawn;
  #timeoutMs;
  #child = null;
  #ready = null;
  #waiting = null;
  #queue = Promise.resolve();

  constructor({ spawn: start = spawnHelper, timeoutMs = 60_000 } = {}) {
    this.#spawn = start;
    this.#timeoutMs = timeoutMs;
  }

  /** Runs one operation; resolves to its result, or rejects with the helper's own words. */
  call(op, args = {}) {
    const run = this.#queue.then(() => this.#send({ ...args, op }));
    this.#queue = run.catch(() => {});
    return run;
  }

  #start() {
    if (this.#ready) return this.#ready;
    const child = this.#spawn();
    this.#child = child;
    let stderr = '';
    child.stderr?.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-4_000); });
    this.#ready = new Promise((resolveReady, rejectReady) => {
      const lines = createInterface({ input: child.stdout });
      let ready = false;
      lines.on('line', (line) => {
        if (!ready) {
          if (line.trim() === 'ready') { ready = true; resolveReady(); }
          return;
        }
        const waiting = this.#waiting;
        this.#waiting = null;
        waiting?.(line.trim());
      });
      const gone = (why) => {
        if (this.#child === child) { this.#child = null; this.#ready = null; }
        const message = `The desktop helper stopped${why ? ` (${why})` : ''}${stderr.trim() ? `: ${stderr.trim().slice(-1_500)}` : ''}`;
        if (!ready) rejectReady(new Error(message));
        const waiting = this.#waiting;
        this.#waiting = null;
        waiting?.(null, message);
      };
      child.once('error', (error) => gone(error.message));
      child.once('close', (code) => gone(code === null ? '' : `exit ${code}`));
    });
    this.#ready.catch(() => {});
    return this.#ready;
  }

  async #send(request) {
    await this.#start();
    const child = this.#child;
    if (!child) throw new Error('The desktop helper is not running.');
    const line = await new Promise((resolveLine, rejectLine) => {
      const timer = setTimeout(() => {
        this.#waiting = null;
        this.stop();
        rejectLine(new Error(`The desktop did not answer within ${Math.round(this.#timeoutMs / 1000)} seconds; the program may be stuck. Take a screenshot to see.`));
      }, this.#timeoutMs);
      this.#waiting = (text, failure) => {
        clearTimeout(timer);
        if (text === null) rejectLine(new Error(failure));
        else resolveLine(text);
      };
      child.stdin.write(Buffer.from(JSON.stringify(request), 'utf8').toString('base64') + '\n');
    });
    let reply;
    try { reply = JSON.parse(Buffer.from(line, 'base64').toString('utf8')); } catch { throw new Error('The desktop helper gave an answer that could not be read.'); }
    if (!reply?.ok) throw new Error(String(reply?.error || 'The desktop action failed.'));
    return reply.result;
  }

  stop() {
    const child = this.#child;
    this.#child = null;
    this.#ready = null;
    if (!child) return;
    try { child.stdin.end(); } catch { /* already gone */ }
    try { child.kill(); } catch { /* already gone */ }
  }
}

const WINDOW = { type: 'string', description: 'The window: its title or part of it (for example "微信", "记事本", "Excel"), the program name, or the "window" id from desktop_windows. "screen" means the whole screen. Empty: the window in front.' };
const LOOK = { type: 'boolean', description: 'Return a fresh picture of the window after the action (default true). Set false when doing several quick steps.' };

export const TOOLS = [
  {
    name: 'desktop_windows',
    description: 'List the open windows of the programs on this computer: window id, title, program name, size, and which is in front. Use this to find the program you need.',
    inputSchema: { type: 'object', properties: { filter: { type: 'string', description: 'Only windows whose title or program name contains this.' } } },
  },
  {
    name: 'desktop_open',
    description: 'Open a program, as from the Start menu or the applications menu: its name there (for example "微信", "WeChat", "Excel", "记事本", "Files", "LibreOffice Writer"), a command such as notepad, calc or gedit, a full path to a program or file, or on Windows a settings address such as ms-settings:display. Brings an already running program forward. Returns its window.',
    inputSchema: { type: 'object', properties: { app: { type: 'string' } }, required: ['app'] },
  },
  {
    name: 'desktop_screenshot',
    description: 'See a window (or "screen") as a picture. x and y used by desktop_click, desktop_type, desktop_scroll and desktop_drag are pixels in this picture, from its top-left corner. Works for every program, including ones that show nothing to desktop_read (WeChat, games, custom-drawn apps).',
    inputSchema: {
      type: 'object',
      properties: {
        window: WINDOW,
        save: { type: 'string', description: 'Also keep the picture in the project folder under this file name (for example result.png), to send it on.' },
        zoom: {
          type: 'object',
          description: 'Enlarge one part of the picture to read small words: x, y (its top-left corner), width and height, all in the pixels of the normal picture. For looking only: x and y for clicking still come from the normal picture.',
          properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } },
          required: ['x', 'y', 'width', 'height'],
        },
      },
    },
  },
  {
    name: 'desktop_read',
    description: 'Read the controls the system knows on a window (Windows only; on Linux work from desktop_screenshot): buttons, menus, boxes, list items, tabs, with their words, current values, ref and position (x, y in the screenshot picture). Click or type by name or ref afterwards. Some programs show few or none: then work from desktop_screenshot.',
    inputSchema: { type: 'object', properties: { window: WINDOW, filter: { type: 'string', description: 'Only controls whose words contain this.' } } },
  },
  {
    name: 'desktop_click',
    description: 'Click in a window with the real mouse. Say what: name (a control\'s exact words wins over one that only contains them), ref (from desktop_read), or x and y (from desktop_screenshot). The window is brought to the front first.',
    inputSchema: {
      type: 'object',
      properties: {
        window: WINDOW, name: { type: 'string' }, ref: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean', description: 'Double-click.' },
        hold: { type: 'string', description: 'Keys held down during the click (Windows only): "ctrl" to pick several items, "shift" for a range, "ctrl+shift".' }, look: LOOK,
      },
    },
  },
  {
    name: 'desktop_type',
    description: 'Type text into a window like the keyboard, in any language. Optionally click a box first (name, ref, or x and y). replace: select all in the box and delete before typing. Each new line in text presses Enter (shiftEnter: Shift+Enter instead, for chat boxes where Enter sends). enter: press Enter after typing (for example to send a chat message or run a search). Long text is pasted.',
    inputSchema: {
      type: 'object',
      properties: {
        window: WINDOW, text: { type: 'string' }, name: { type: 'string' }, ref: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' },
        replace: { type: 'boolean' }, enter: { type: 'boolean' }, shiftEnter: { type: 'boolean' }, paste: { type: 'boolean', description: 'Paste through the clipboard instead of typing.' }, look: LOOK,
      },
      required: ['text'],
    },
  },
  {
    name: 'desktop_key',
    description: 'Press keys in a window: one key or chord ("enter", "esc", "ctrl+f", "ctrl+s", "alt+f4", "win+d") or several separated by spaces ("ctrl+a delete").',
    inputSchema: { type: 'object', properties: { window: WINDOW, keys: { type: 'string' }, repeat: { type: 'number' }, look: LOOK }, required: ['keys'] },
  },
  {
    name: 'desktop_scroll',
    description: 'Scroll with the mouse wheel over a window, at x and y from the picture (default: its middle).',
    inputSchema: {
      type: 'object',
      properties: { window: WINDOW, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'number', description: 'Wheel notches, default 3.' }, x: { type: 'number' }, y: { type: 'number' }, look: LOOK },
      required: ['direction'],
    },
  },
  {
    name: 'desktop_drag',
    description: 'Drag with the left mouse button from one point to another in a window (picture coordinates): move a file, a slider, a selection.',
    inputSchema: {
      type: 'object',
      properties: { window: WINDOW, fromX: { type: 'number' }, fromY: { type: 'number' }, toX: { type: 'number' }, toY: { type: 'number' }, look: LOOK },
      required: ['fromX', 'fromY', 'toX', 'toY'],
    },
  },
];

/** Offered only when the person turned full screen control on (desktop-control.mjs), on Windows. */
export const SCREEN_TOOLS = [
  {
    name: 'desktop_screens',
    description: 'List this computer\'s screens (monitors): "screen:1" is the main one, with each one\'s size and where the mouse is now. Use a screen\'s name, "primary" (the main screen) or "screen" (all of them together) as the window in the other tools.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'desktop_move',
    description: 'Move the mouse to x and y (from desktop_screenshot) without clicking, and leave it there: to open a menu that shows under the pointer, see a tooltip, or reveal buttons that only appear on hover.',
    inputSchema: {
      type: 'object',
      properties: { window: WINDOW, x: { type: 'number' }, y: { type: 'number' }, waitMs: { type: 'number', description: 'How long to rest there before the picture is taken, default 400.' }, look: LOOK },
      required: ['x', 'y'],
    },
  },
];

const SCREEN_WINDOW = `${WINDOW.description} With full screen control: "primary" is the main screen, "screen:2" the second (see desktop_screens).`;

/** The tools for the setting in force: none when off, the screen's own when full (Windows). */
export function toolsFor(mode, platform = process.platform) {
  if (mode === 'off') return [];
  if (mode !== 'full' || platform !== 'win32') return TOOLS;
  const named = TOOLS.map((tool) => (tool.inputSchema.properties?.window
    ? { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, window: { ...WINDOW, description: SCREEN_WINDOW } } } }
    : tool));
  return [...named, ...SCREEN_TOOLS];
}

/** A monitor named as the window ("primary", "screen:2"): part of full screen control. "screen" alone is not. */
const MONITOR = /^\s*(?:primary|main|主屏幕|主屏|主显示器|(?:screen|display|monitor|屏幕|显示器)\s*[:#]?\s*\d+)\s*$/iu;
const OFF = 'Desktop control is turned off on this computer by the person who owns it. Do not try another way to use the screen. Report: “没有做成：这台电脑已关闭屏幕控制，请在这台电脑上打开后告诉我重试。”';
const NOT_FULL = 'This needs full screen control, which is not turned on on this computer; programs\' windows still work (name the window, or use "screen"). If the task cannot be done that way, report: “没有做成：这一步需要「完全控制主屏幕」，这台电脑还没有打开。”';

/** Why this call may not run under the setting in force, or null when it may. */
export function refusal(mode, tool, args = {}) {
  if (mode === 'off') return OFF;
  if (mode === 'full') return null;
  if (SCREEN_TOOLS.some((entry) => entry.name === tool)) return NOT_FULL;
  if (typeof args.window === 'string' && MONITOR.test(args.window)) return NOT_FULL;
  return null;
}

const ACTIONS = { desktop_click: 'click', desktop_type: 'type', desktop_key: 'key', desktop_scroll: 'scroll', desktop_drag: 'drag', desktop_move: 'move' };
const SCREEN_WHY = { locked: 'the screen is locked', disconnected: 'the remote desktop is disconnected' };

/** The desktop as the employee uses it: the helper, the screen's state, pictures, and what the person said meanwhile. */
export class Desktop {
  #helper;
  #output;
  #state;
  #heard;
  #checked = { at: 0, state: 'unknown' };

  constructor({ helper = process.platform === 'linux' ? new LinuxDesktopHelper() : new DesktopHelper(), output = process.cwd(), state = desktopState, heard = () => roomHeard() } = {}) {
    this.#helper = helper;
    this.#output = output;
    this.#state = state;
    this.#heard = heard;
  }

  async #usable() {
    if (Date.now() - this.#checked.at > 20_000) this.#checked = { at: Date.now(), state: await this.#state().catch(() => 'unknown') };
    const why = SCREEN_WHY[this.#checked.state];
    if (why) {
      this.#checked.at = 0;
      throw new Error(`Programs on the screen cannot be used now: ${why}. Report: “没有做成：这台电脑的屏幕不可用（${this.#checked.state === 'locked' ? '已锁屏' : '远程桌面已断开'}），请解锁或连上后告诉我重试。”`);
    }
  }

  /** A picture of the window: [details, base64 PNG]. Kept in the project folder too when `save` names a file. */
  async shot(window, save, zoom) {
    await this.#usable();
    const file = join(tmpdir(), `superagent-desktop-${randomUUID()}.png`);
    const part = zoom && typeof zoom === 'object' && Number(zoom.width) > 0 && Number(zoom.height) > 0
      ? { zoomX: Number(zoom.x) || 0, zoomY: Number(zoom.y) || 0, zoomWidth: Number(zoom.width), zoomHeight: Number(zoom.height) } : {};
    try {
      const details = await this.#helper.call('shot', { window: window ?? '', path: file, ...part });
      const png = readFileSync(file);
      if (save) {
        const kept = screenshotPath(this.#output, save);
        mkdirSync(dirname(kept), { recursive: true });
        copyFileSync(file, kept);
        details.saved = kept;
      }
      return [details, png.toString('base64')];
    } finally {
      rmSync(file, { force: true });
    }
  }

  async run(tool, args = {}) {
    if (tool === 'desktop_windows') return [await this.#helper.call('windows', { filter: args.filter ?? '' })];
    if (tool === 'desktop_screenshot') return this.shot(args.window, args.save, args.zoom);
    await this.#usable();
    if (tool === 'desktop_screens') return [await this.#helper.call('screens', {})];
    if (tool === 'desktop_open') return this.#withPicture(await this.#helper.call('open', { app: args.app ?? '' }), (value) => value.opened?.window);
    if (tool === 'desktop_read') return [await this.#helper.call('read', { window: args.window ?? '', filter: args.filter ?? '' })];
    const op = ACTIONS[tool];
    if (!op) throw new Error('Unknown tool');
    const value = await this.#helper.call(op, { ...args, window: args.window ?? '' });
    return args.look === false ? [value] : this.#withPicture(value, () => args.window || '');
  }

  async #withPicture(value, windowOf) {
    const window = windowOf(value);
    if (window === undefined || window === null) return [value];
    try {
      const [details, png] = await this.shot(window);
      return [{ ...value, picture: details.picture }, png];
    } catch {
      return [value];
    }
  }

  async heard() {
    try {
      const messages = await this.#heard();
      return Array.isArray(messages) ? messages.filter((text) => typeof text === 'string' && text.trim()) : [];
    } catch {
      return [];
    }
  }

  close() { this.#helper.stop?.(); }
}

/** Answers one MCP request; `desktop` does the work. */
export async function handle(message, desktop, claim = roomClaim, control = () => desktopControl()) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    return { id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'superagent-desktop', version: '1.0.0' } } };
  }
  if (method === 'ping') return { id, result: {} };
  if (method === 'tools/list') return { id, result: { tools: toolsFor(control()) } };
  if (method === 'tools/call') {
    if (![...TOOLS, ...SCREEN_TOOLS].some((tool) => tool.name === params?.name)) return { id, error: { code: -32602, message: 'Unknown tool' } };
    try {
      // The person's switch is read for every action: turned off, the employee's next step stops here.
      const refused = refusal(control(), params.name, params?.arguments ?? {});
      if (refused) throw new Error(refused);
      // One task at a time drives the screen; another employee's waits for it. Listing windows touches nothing.
      if (params.name !== 'desktop_windows') await claim('screen');
      let [value, png] = await desktop.run(params.name, params?.arguments ?? {});
      // What the person said while the employee was working reaches it with the next thing it does.
      const personSaid = await desktop.heard();
      if (personSaid.length) value = { ...value, personSaid, note: value?.note ? `${value.note} ${PERSON_SAID_NOTE}` : PERSON_SAID_NOTE };
      const content = [{ type: 'text', text: JSON.stringify(value) }];
      if (png) content.push({ type: 'image', data: png, mimeType: 'image/png' });
      return { id, result: { content } };
    } catch (error) {
      return { id, result: { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] } };
    }
  }
  if (id !== undefined) return { id, error: { code: -32601, message: 'Method not found' } };
  return null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const desktop = new Desktop({ output: process.env.SUPERAGENT_DESKTOP_OUT || process.cwd() });
  const reader = createInterface({ input: process.stdin });
  reader.on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    void handle(message, desktop).then((reply) => {
      if (reply) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...reply }) + '\n');
    });
  });
  reader.on('close', () => desktop.close());
  process.on('exit', () => desktop.close());
}
