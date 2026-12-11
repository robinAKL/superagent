#!/usr/bin/env node
/**
 * The background browser Link gives every employee's client (Claude Code, Codex) as the MCP server
 * `superagent_browser`.
 *
 * Driving the person's own screen fails whenever that screen is not there: the computer is locked, the remote
 * desktop is minimised or disconnected ("Access is denied"). This browser never touches the screen. It is the
 * computer's own Chrome or Edge, started headless with a profile that belongs to Link, and driven over the
 * DevTools protocol on loopback. Logins made in it stay in that profile for the next task.
 *
 * The browser is not closed when a task ends: it stays on the last page (signed in, form half filled, the result on
 * screen) until a person asks for it to be closed, and the next task carries on in the same tab. Credentials the
 * command room sealed for the employee (room/secrets.ts on the server) are typed in by id: the value goes from Link
 * to the page and never through the model.
 *
 * No dependencies: Node's own fetch and WebSocket speak to the browser; MCP is newline-delimited JSON-RPC on stdio.
 */
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const TEXT_LIMIT = 20_000;
const LOAD_TIMEOUT_MS = 30_000;
/** How long the mouse rests over a part of the page before the buttons it shows on hover are looked for. */
const HOVER_MS = 400;
const NOT_FOUND = 'Nothing on the page matched. Read the page and use a selector or visible text that is there (hiddenControls lists buttons shown only on hover, widgetControls buttons inside the page\'s widgets).';
const START_TIMEOUT_MS = 45_000;
/** One browser_wait_for_person call waits this long (under a client's tool time limit); the employee calls again. */
export const PERSON_WAIT_STEP_MS = 40_000;
/** How long a page may wait for its person in all before the employee gives up and reports it. */
export const PERSON_WAIT_LIMIT_MS = 10 * 60_000;

/** Chrome first (what people use), then Edge (on every Windows 10/11), then common Linux and macOS installs. */
export function findBrowser(env = process.env, exists = existsSync) {
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const candidates = [
    env.SUPERAGENT_BROWSER,
    join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium', '/usr/bin/microsoft-edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find((path) => path && exists(path)) ?? null;
}

/** Only web pages: no file:, javascript:, chrome: or data: URLs. */
export function webUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** A screenshot name that stays inside the output folder. */
export function screenshotPath(folder, name) {
  const base = basename(String(name || `screenshot-${Date.now()}.png`)).replace(/[^\w.\-\u4e00-\u9fff]/gu, '_');
  return resolve(folder, base.toLowerCase().endsWith('.png') ? base : `${base}.png`);
}

/**
 * The files to upload, as full paths: a path in the project folder, a full path, or just the name of a file the
 * employee downloaded from the room (room-documents/<name>). A file that is not there is named, so the employee
 * fetches it instead of the page being given nothing.
 */
export function uploadPaths(folder, files) {
  const list = (Array.isArray(files) ? files : [files]).filter((file) => typeof file === 'string' && file.trim());
  if (!list.length) throw new Error('Give the files to upload: paths in the project folder, for example room-documents/video.mp4.');
  return list.map((file) => {
    const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };
    const found = [resolve(folder, file), resolve(folder, 'room-documents', basename(file))].find(isFile);
    if (!found) throw new Error(`There is no file ${file} on this computer. Download it into the project folder first (room_document_download), then upload it.`);
    return found;
  });
}

/** The page as text a model can read: title, address, visible text and the first links. */
const READ_PAGE = `(() => {
  const text = (document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n');
  const links = [...document.querySelectorAll('a[href]')].slice(0, 60)
    .map((a) => ({ text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 80), href: a.href }))
    .filter((link) => link.text);
  const fields = [...document.querySelectorAll('input, textarea, select')].slice(0, 40).map((el) => ({
    tag: el.tagName.toLowerCase(), type: el.type || '', name: el.name || '', id: el.id || '',
    placeholder: el.placeholder || '', label: (el.labels && el.labels[0] ? el.labels[0].innerText : '').trim().slice(0, 60),
  }));
  // Rich-text boxes (a post's body, a comment box) are not form fields: each is given a selector browser_type can use.
  const editable = '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
  [...document.querySelectorAll(editable)].filter((el) => !(el.parentElement && el.parentElement.closest(editable))).slice(0, 10).forEach((el, n) => {
    el.setAttribute('data-superagent-editor', String(n + 1));
    const hint = el.querySelector('[data-placeholder]');
    fields.push({ tag: el.tagName.toLowerCase(), type: 'rich-text', name: '', id: el.id || '', selector: '[data-superagent-editor="' + (n + 1) + '"]',
      placeholder: (el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder') || (hint ? hint.getAttribute('data-placeholder') : '') || '').slice(0, 60), label: (el.getAttribute('aria-label') || '').slice(0, 60) });
  });
  // Buttons that are on the page but not shown: many appear only while the mouse is over a picture or a card.
  const shown = (el) => { const box = el.getBoundingClientRect(); if (!box.width || !box.height) return false; for (let up = el; up && up !== document.body; up = up.parentElement) { const style = getComputedStyle(up); if (style.visibility === 'hidden' || Number(style.opacity) < 0.05) return false; } return true; };
  const hiddenControls = [];
  for (const el of document.querySelectorAll('body *')) {
    if (hiddenControls.length >= 20) break;
    if (['SCRIPT', 'STYLE', 'TEMPLATE', 'OPTION', 'NOSCRIPT'].includes(el.tagName)) continue;
    const own = [...el.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent).join('').trim();
    if (!own || own.length > 20 || hiddenControls.includes(own) || shown(el)) continue;
    const near = el.parentElement && el.parentElement.parentElement;
    if (near && shown(near)) hiddenControls.push(own);
  }
  return JSON.stringify({ title: document.title, url: location.href, text: text.slice(0, ${TEXT_LIMIT}), links, fields, ...(hiddenControls.length ? { hiddenControls } : {}) });
})()`;

const FIND = `(target) => {
  if (target.selector) return document.querySelector(target.selector);
  const want = String(target.text || '').trim().toLowerCase();
  const named = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || el.textContent || '').trim().toLowerCase();
  const own = (el) => [...el.childNodes].filter((node) => node.nodeType === 3).map((node) => node.textContent).join('').trim().toLowerCase();
  const items = [...document.querySelectorAll('a, button, input[type=submit], input[type=button], [role=button], label, summary')];
  // Not every button is a button: many pages make them of a div or a span with the words in it.
  const all = () => [...document.querySelectorAll('body *')];
  const exact = items.find((el) => named(el) === want) || all().find((el) => own(el) === want);
  if (exact || target.exactOnly) return exact;
  return items.find((el) => named(el).includes(want)) || all().find((el) => own(el) && own(el).includes(want));
}`;

/**
 * Where to click the element: its middle, when it is shown and nothing else is on top of it. One that is not shown
 * yet (a picture's 编辑 button, shown while the mouse is over the picture) gives the middle of the part of the page
 * it belongs to, so the mouse can be moved there first.
 */
const LOCATE = `((target) => {
  const el = (${FIND})(target);
  if (!el) return 'not_found';
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const spot = (node) => {
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height) return null;
    for (let up = node; up && up !== document.body; up = up.parentElement) { const style = getComputedStyle(up); if (style.visibility === 'hidden' || Number(style.opacity) < 0.05) return null; }
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  };
  const at = spot(el);
  if (at) { const top = document.elementFromPoint(at.x, at.y); return { ...at, shown: true, covered: !(top && (top === el || el.contains(top) || top.contains(el))) }; }
  for (let up = el.parentElement; up; up = up.parentElement) { const near = spot(up); if (near) return { ...near, shown: false }; }
  return { shown: false };
})`;

/** A rich-text box (contenteditable) to type into: focused, with what is in it selected so typing replaces it. */
const FOCUS_EDITOR = `((target) => {
  const el = (${FIND})(target);
  if (!el) return 'not_found';
  const editable = '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
  const box = el.isContentEditable ? el : el.querySelector ? el.querySelector(editable) : null;
  if (!box) return 'field';
  box.scrollIntoView({ block: 'center' });
  if (target.select) {
    box.focus();
    const range = document.createRange();
    range.selectNodeContents(box);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return 'editor';
  }
  const at = box.getBoundingClientRect();
  return { x: at.left + Math.min(12, at.width / 2), y: at.top + Math.min(12, at.height / 2) };
})`;

/**
 * The file field to give files to: the one named, else the page's own (also inside open shadow roots), preferring one
 * that accepts these files and never one that does not (a cover picture is not put where the video goes). Returns nothing when the named element is not a file field (it is the button to click).
 */
const FILE_FIELD = `(target) => {
  const isFile = (el) => el && el.tagName === 'INPUT' && el.type === 'file';
  if (target.selector || target.text) {
    const el = (${FIND})(target);
    if (isFile(el)) return el;
    const inside = el && el.querySelector ? el.querySelector('input[type=file]') : null;
    const labelled = el && el.tagName === 'LABEL' && el.control;
    return isFile(inside) ? inside : isFile(labelled) ? labelled : undefined;
  }
  const all = [];
  const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (isFile(el)) all.push(el); if (el.shadowRoot) walk(el.shadowRoot); } };
  walk(document);
  const kinds = target.names.map((name) => name.slice(name.lastIndexOf('.')).toLowerCase());
  const video = ['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v'], image = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];
  const takes = (el) => {
    const accept = (el.accept || '').toLowerCase();
    if (!accept) return 1;
    return kinds.every((kind) => accept.includes(kind) || (accept.includes('video/') && video.includes(kind)) || (accept.includes('image/') && image.includes(kind))) ? 2 : 0;
  };
  return all.filter((el) => takes(el) === 2)[0] || all.filter((el) => takes(el) === 1)[0];
}`;

const CLICK = `((target) => {
  const el = (${FIND})(target);
  if (!el) return 'not_found';
  el.scrollIntoView({ block: 'center' });
  el.click();
  return 'clicked';
})`;

const TYPE = `((target) => {
  const el = (${FIND})(target);
  if (!el) return 'not_found';
  el.focus();
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, target.value); else el.value = target.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  if (target.submit) {
    if (el.form && el.form.requestSubmit) el.form.requestSubmit();
    else el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }
  return 'typed';
})`;

export const TOOLS = [
  {
    name: 'browser_open',
    description: 'Open a web page in the employees\' browser on this computer and return its title, address, text, links and form fields. Use this for every web page task: it needs no screen control, so it works even when the screen is locked or the remote desktop is minimised. Never try to control the desktop or the person\'s own browser window.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'An http or https address.' } }, required: ['url'] },
  },
  {
    name: 'browser_read',
    description: 'Read the page currently open in the background browser: title, address, text, links and form fields.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_click',
    description: 'Click a link or button in the background browser, found by a CSS selector or by its visible text (a div or span with those words counts too). The mouse moves there and clicks as a person would. '
      + 'A button shown only while the mouse is over a picture or card (for example 编辑封面 over a video cover) is listed in the page\'s hiddenControls: click it by its text, and the mouse goes over that part of the page first. '
      + 'A button inside one of the page\'s own widgets (for example RedNote\'s red 发布 at the bottom of the editor) is not in the page text: it is listed in widgetControls; click it by its exact words. '
      + 'Words that are exactly a button\'s always win over a button that only contains them (发布 is not 发布笔记). Returns the page after the click. '
      + 'When the page shows a browser dialog (a "Leave site?" box, an alert, OK / Cancel), every tool says so and nothing else works until it is answered: decide first (save unsaved changes before leaving), then click its button by text, "Leave", "OK" or "Cancel" (value: the text for a prompt).',
    inputSchema: { type: 'object', properties: { selector: { type: 'string' }, text: { type: 'string' }, value: { type: 'string', description: 'Only for a dialog that asks for text: what to enter.' } } },
  },
  {
    name: 'browser_type',
    description: 'Type into a form field in the background browser, found by a CSS selector (for example input[name=q]). Set submit to send the form. Returns the page afterwards. '
      + 'A rich-text box (a post\'s body, listed in fields with type rich-text) is typed into as with a keyboard, replacing what is in it, each new line as Enter: use the selector the page gives it. '
      + 'For an account, password, key or verification code a person gave you in the command room, pass its secretId instead of value (field "username" types the account of a login): the value is typed without passing through you. A password the person told you in the conversation may be typed as value; never repeat it in files or your report.',
    inputSchema: {
      type: 'object', required: ['selector'],
      properties: {
        selector: { type: 'string' }, value: { type: 'string' }, submit: { type: 'boolean' },
        secretId: { type: 'string', description: 'A credential from room_secrets_list / room_secret_wait, typed instead of value.' },
        field: { type: 'string', enum: ['value', 'username'], description: 'With secretId: "username" types the account of a login, otherwise the secret itself.' },
      },
    },
  },
  {
    name: 'browser_upload',
    description: 'Give files on this computer to the page in the background browser: a video, picture or document for an upload button or file field (a post, a form, an attachment). '
      + 'The page\'s file window never opens and cannot be clicked, and browser_type cannot fill a file field: this is the only way to upload. '
      + 'files are paths in the project folder (for example room-documents/video.mp4) or full paths. Without selector or text, the page\'s own file field is used; '
      + 'pass selector (a file field, or the button that opens the file window) or text (that button\'s visible text) when the page has several. '
      + 'Returns the page afterwards: read it to see the upload going on or finished before you continue.',
    inputSchema: {
      type: 'object', required: ['files'],
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: 'One or more files on this computer.' },
        selector: { type: 'string' }, text: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_close',
    description: 'Close the employees\' browser on this computer. It is never closed by itself: after a task it stays on the last page so the person can see it and the next task can go on from there. Call this only when the person asks you to close it.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_sign_in_window',
    description: 'Open a normal browser window on this computer for the person to sign in themselves, on the employees\' profile (the sign-in is kept for later tasks). '
      + 'Sign in yourself first (click "Continue with Google", pick the signed-in account, type the credentials you were given). Use this only when the page will not take the sign-in from you: it says the browser is not secure or cannot sign in, or it wants a passkey or a human check you cannot do. '
      + 'Never use it while a page is waiting for the person to confirm on their phone: that closes the waiting page. Use browser_wait_for_person there. '
      + 'Closes the background browser first. Pass the sign-in page of the site the task needs (for example https://github.com/login); without url it opens the page you stopped at.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'The http(s) page to open for the person.' } } },
  },
  {
    name: 'browser_wait_for_person',
    description: 'The open page is waiting for something only the person can do away from you: approve the sign-in on their phone, type the number the page shows into an app, scan a code. '
      + 'Keeps the page open and waits for it to move on. The person is told `message` in the command room at once, with a picture of the page as it is now, so say exactly what to do and include any number or code the page shows. '
      + 'Returns done: true with the page once it has moved on (carry on with the task), or done: false while it is still waiting: call it again with the same message. '
      + 'changed: true means the page now says something else (the request timed out or was denied, or it went on in place): read the page it returns and act on it, for example click its retry button and wait again. '
      + 'gaveUp: true means nobody acted in ten minutes: report that, and leave the page open. Never close the browser, open another page or call browser_sign_in_window while a page is waiting like this.',
    inputSchema: {
      type: 'object', required: ['message'],
      properties: {
        message: { type: 'string', description: 'What the person must do now, in their language, with any number or code the page shows.' },
        gone: { type: 'string', description: 'Optional: text on the waiting page that disappears once the person has acted, for a page that changes without changing its address.' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Save a PNG screenshot of the page in the background browser into the project folder and return its path.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'File name, for example result.png.' } } },
  },
];

/**
 * Starts the employees' browser so that it is not part of the task's process tree. When a task ends, Link stops the
 * employee's client with everything it started (taskkill /T on Windows): a browser started straight from this MCP
 * server went with it, so the window the person was told to look at vanished. On Windows a short-lived launcher
 * starts it and exits, which leaves the browser without a living parent and outside that tree. Returns an object
 * like a child process: its pid, and an 'exit' event (polled) for a browser that stops while starting.
 */
export function launchOutsideTask(file, args, options = {}, { platform = process.platform, run = spawnSync, alive = isAlive } = {}) {
  if (platform !== 'win32') return spawn(file, args, options);
  let pid = startThroughWindows(file, args, run);
  const starter = 'const { spawn } = require("node:child_process");'
    + 'const [file, hide, ...args] = process.argv.slice(1);'
    + 'const child = spawn(file, args, { detached: true, stdio: "ignore", windowsHide: hide === "1" });'
    + 'child.on("error", () => process.exit(2)); if (child.pid) { process.stdout.write(String(child.pid)); child.unref(); }';
  // Windows would not start it (its management service is off or locked down): the launcher that only escapes taskkill.
  const started = pid ? null : run(process.execPath, ['-e', starter, file, options.windowsHide ? '1' : '0', ...args], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  if (!pid) pid = Number(String(started.stdout ?? '').trim()) || 0;
  if (!pid) throw new Error('The background browser could not be started.' + (started.stderr ? ' ' + String(started.stderr).trim().slice(-300) : ''));
  const child = new EventEmitter();
  child.pid = pid;
  child.stderr = null;
  let watch = null;
  child.on('newListener', (event) => {
    if (event !== 'exit' || watch) return;
    watch = setInterval(() => { if (!alive(pid)) { clearInterval(watch); child.emit('exit', null); } }, 250);
    watch.unref?.();
  });
  // Started: stop watching (the browser outlives this process on purpose).
  child.unref = () => { if (watch) clearInterval(watch); };
  return child;
}

/** One Windows command line from a program and its arguments, quoted the way CreateProcess reads them back. */
export function windowsCommandLine(file, args) {
  return [file, ...args].map((part) => {
    const text = String(part);
    if (text && !/[\s"]/.test(text)) return text;
    return '"' + text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
  }).join(' ');
}

/**
 * Asks Windows itself (its management service, WMI) to start the program, and returns its pid, or 0 when that did not
 * work. A program started that way is nobody's child here. That matters because Codex puts everything it starts, and
 * everything those start, in one job that Windows ends with the task: a browser started by the launcher below, though
 * detached, was in that job, so the employees' browser closed every time a task finished, whatever page it was on.
 */
function startThroughWindows(file, args, run) {
  try {
    const script = '$ErrorActionPreference = "Stop"; '
      + '$made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:SUPERAGENT_START_COMMAND }; '
      + 'if ($made.ReturnValue -eq 0) { [Console]::Out.Write($made.ProcessId) }';
    const started = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 30_000, env: { ...process.env, SUPERAGENT_START_COMMAND: windowsCommandLine(file, args) },
    });
    return Number(String(started?.stdout ?? '').trim()) || 0;
  } catch {
    return 0;
  }
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

/** One headless browser for this MCP session, started on first use. */
export class BackgroundBrowser {
  #executable;
  #profile;
  #visible;
  #launch;
  #request;
  #child = null;
  #socket = null;
  #port = 0;
  #secrets;
  #viaLink;
  #upload;
  #heard;
  #next = 1;
  /** The page a person is being waited for: its address, and since when. */
  #waitingFor = null;
  #pending = new Map();
  #waiters = [];
  /** A dialog the page opened (Leave site?, alert, confirm, prompt): until it is answered the page does nothing else. */
  #dialog = null;
  #dialogWatchers = new Set();
  /** The tab driven: its id in the browser. */
  #pageId = null;

  /** `visible`: a window the person at the computer can watch; otherwise headless. Driven the same way either way. */
  /** `viaLink`: Link started this task and opens the sign-in window itself when the task ends (requestSignIn). */
  constructor({ executable = findBrowser(), profile, visible = false, launch = launchOutsideTask, request = fetch, secrets = roomSecret, viaLink = false, upload = roomUpload, heard = roomHeard } = {}) {
    this.#viaLink = viaLink;
    this.#upload = upload;
    this.#heard = heard;
    this.#secrets = secrets;
    this.#executable = executable;
    this.#profile = profile;
    this.#visible = visible;
    this.#launch = launch;
    this.#request = request;
  }

  async #start() {
    if (this.#socket) return;
    if (!this.#executable) throw new Error('No Chrome or Edge was found on this computer for the background browser.');
    mkdirSync(this.#profile, { recursive: true });
    // Already open (left on its last page by the last task, or opened to sign in): carry on in it.
    const running = await runningBrowser(this.#profile, this.#request);
    if (running) return this.#connect(running.port, true);
    if (profileInUse(this.#profile)) {
      // Most often the plain window a person opened to sign in (plain, so websites such as Google accept the sign-in).
      throw new Error('The employees\' browser is open on this computer as the window a person signs in with, which you cannot drive. '
        + 'Ask the person to finish signing in and close that window, then try again. Do not try another browser.');
    }
    const portFile = join(this.#profile, 'DevToolsActivePort');
    rmSync(portFile, { force: true });
    this.#child = this.#launch(this.#executable, [
      ...(this.#visible ? [] : ['--headless=new']), `--user-data-dir=${this.#profile}`, '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
      '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=1366,900', 'about:blank',
    // Detached either way: the browser stays after the task, on its last page, until a person asks to close it.
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: !this.#visible, detached: true });
    // What the browser says on the way up, kept to explain a start that fails.
    let said = '';
    this.#child.stderr?.on('data', (chunk) => { said = (said + String(chunk)).slice(-2_000); });
    this.#child.once('exit', () => { this.#child = null; this.#socket = null; });
    const why = () => (said.trim() ? ` ${said.trim().split('\n').slice(-3).join(' ')}` : '');
    let port = 0;
    // A first start on a slow or busy computer can take a while; the port file may also exist before it is written.
    for (const deadline = Date.now() + START_TIMEOUT_MS; !port && Date.now() < deadline;) {
      if (!this.#child) throw new Error('The background browser stopped while starting.' + why());
      try { port = Number(readFileSync(portFile, 'utf8').split('\n')[0]) || 0; } catch { port = 0; }
      if (!port) await delay(100);
    }
    if (!port) throw new Error('The background browser did not start in time.' + why());
    this.#child.stderr?.destroy();
    this.#child.unref?.();
    return this.#connect(port, false);
  }

  /**
   * Drives one tab: in a browser that was already open, the tab the last task left (so work goes on where it stopped),
   * else the first page of the one just started.
   */
  async #connect(port, running) {
    const pages = (await (await this.#request(`http://127.0.0.1:${port}/json/list`)).json()).filter((target) => target.type === 'page');
    const page = pages[0] ?? (running ? await (await this.#request(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json() : null);
    if (!page?.webSocketDebuggerUrl) throw new Error('The background browser has no page to use.');
    this.#pageId = page.id ?? null;
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = () => fail(new Error('Could not connect to the background browser.')); });
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.#pending.has(message.id)) {
        const { ok, fail } = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.error) fail(new Error(message.error.message)); else ok(message.result);
      } else if (message.method) {
        if (message.method === 'Page.javascriptDialogOpening') {
          const { type, message: said, defaultPrompt } = message.params ?? {};
          this.#dialog = { type: String(type ?? 'alert'), message: String(said ?? '').slice(0, 500), ...(defaultPrompt ? { defaultPrompt: String(defaultPrompt).slice(0, 200) } : {}) };
          for (const watcher of this.#dialogWatchers) watcher();
        }
        if (message.method === 'Page.javascriptDialogClosed') this.#dialog = null;
        this.#waiters = this.#waiters.filter((waiter) => !(waiter.method === message.method && (waiter.ok(message.params), true)));
      }
    };
    this.#socket = socket;
    this.#port = port;
    claimProfile(this.#profile);
    // A dialog the page opened in an earlier task (Leave site?) is not announced again, and the page answers nothing
    // while it is up, not even this: a page found open that does not answer at once is taken to be held by one, for
    // the employee to answer.
    const enabled = this.#send('Page.enable').then(() => true, () => true);
    if (!running) await enabled;
    else if (!await Promise.race([enabled, delay(DIALOG_PROBE_MS).then(() => false)]) && !this.#dialog) this.#dialog = { type: 'unknown', message: '' };
    // The window is off screen or behind others, so it never has the focus: without this, typed keys go nowhere.
    await this.#send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  }

  #send(method, params = {}) {
    // A page showing a dialog answers nothing until the dialog is answered: say so at once instead of waiting forever.
    const answersDialog = method === 'Page.handleJavaScriptDialog' || method === 'Page.enable';
    if (this.#dialog && !answersDialog) return Promise.reject(new Error(dialogNote(this.#dialog)));
    const id = this.#next++;
    const reply = new Promise((ok, fail) => {
      this.#pending.set(id, { ok, fail });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
    if (answersDialog) return reply;
    let watcher;
    let timer;
    const opened = new Promise((ok, fail) => {
      watcher = () => fail(new Error(dialogNote(this.#dialog)));
      this.#dialogWatchers.add(watcher);
      // Nothing waits forever on a page that stopped answering.
      timer = setTimeout(() => fail(new Error(`The page did not answer within ${Math.round(SEND_TIMEOUT_MS / 1000)} seconds: it may be frozen, or held by a browser dialog. Call browser_read to see.`)), SEND_TIMEOUT_MS);
      timer.unref?.();
    });
    return Promise.race([reply, opened]).finally(() => { this.#dialogWatchers.delete(watcher); clearTimeout(timer); });
  }

  /** The dialog the page is showing, or null. */
  dialog() {
    return this.#dialog;
  }

  /** Answers the page's dialog: `accept` presses its OK / Leave, otherwise Cancel / Stay. */
  async #answerDialog(accept, promptText) {
    const dialog = this.#dialog;
    // A dialog left from an earlier task cannot be answered from here. Leaving: close the held tab, go on in a new
    // one. Staying is only possible on the screen itself.
    if (dialog?.type === 'unknown') {
      if (!accept) {
        throw new Error('This dialog was left open by an earlier task and cannot be answered "Cancel" from the browser tools. '
          + 'If the employees\' browser shows as a window on this screen, use the desktop tools to click "Cancel" in it (desktop_screenshot of the Chrome window, then desktop_click), then try again here. '
          + 'Otherwise press "Leave": the held tab is closed (changes not saved there are lost) and you go on in a new tab.');
      }
      const port = this.#port;
      const held = this.#pageId;
      this.close();
      this.#dialog = null;
      // The new tab first: a browser whose last tab closes quits.
      await this.#request(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).catch(() => null);
      if (held) await this.#request(`http://127.0.0.1:${port}/json/close/${held}`).catch(() => null);
      await delay(500);
      await this.#connect(port, true);
      return { ...(await this.read()), answeredDialog: { type: 'unknown', pressed: 'Leave', note: 'The held tab was closed; this is a new tab. Open the page you need again.' } };
    }
    try {
      await this.#send('Page.handleJavaScriptDialog', { accept, ...(typeof promptText === 'string' ? { promptText } : {}) });
    } catch (error) {
      // Taken for a dialog because the page did not answer, but there is none: it was only slow.
      if (dialog?.type !== 'unknown') throw error;
      this.#dialog = null;
      return { ...(await this.read()), note: 'There was no dialog after all; the page was only slow. Carry on.' };
    }
    this.#dialog = null;
    await this.#settle();
    return { ...(await this.read()), answeredDialog: { ...dialog, pressed: accept ? dialogButtons(dialog).accept : dialogButtons(dialog).dismiss } };
  }

  #event(method, timeoutMs) {
    return new Promise((ok) => {
      const waiter = { method, ok };
      this.#waiters.push(waiter);
      setTimeout(() => { this.#waiters = this.#waiters.filter((item) => item !== waiter); ok(null); }, timeoutMs).unref?.();
    });
  }

  async #evaluate(expression) {
    const { result, exceptionDetails } = await this.#send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'The page script failed.');
    return result.value;
  }

  /** Waits for a navigation the last action may have started, then for the page to settle. */
  async #settle() {
    await this.#event('Page.loadEventFired', 1_500);
    for (let waited = 0; waited < LOAD_TIMEOUT_MS; waited += 200) {
      if (await this.#evaluate('document.readyState').catch(() => null) === 'complete') return;
      await delay(200);
    }
  }

  async read() {
    await this.#start();
    if (this.#dialog) return { dialog: { ...this.#dialog, buttons: Object.values(dialogButtons(this.#dialog)) }, note: dialogNote(this.#dialog) };
    const page = JSON.parse(await this.#evaluate(READ_PAGE));
    const lines = new Set(String(page.text).split('\n').map((line) => line.trim()));
    const widgetControls = (await this.#widgetTexts().catch(() => [])).filter((words) => !lines.has(words));
    return widgetControls.length ? { ...page, widgetControls } : page;
  }

  /**
   * The whole page as the browser holds it, through every widget's own hidden part (closed shadow roots, which no
   * script in the page can look into) and every frame.
   */
  async #wholePage() {
    const { root } = await this.#send('DOM.getDocument', { depth: -1, pierce: true });
    return root;
  }

  /** Short words shown inside the page's widgets: buttons the page's text does not include (RedNote's 发布). */
  async #widgetTexts() {
    const found = [];
    const walk = (node, inWidget) => {
      if (found.length >= 30 || !node) return;
      if (node.nodeType === 3 && inWidget) {
        const words = String(node.nodeValue ?? '').trim();
        if (words && words.length <= 20 && !found.includes(words)) found.push(words);
      }
      if (['SCRIPT', 'STYLE'].includes(node.nodeName)) return;
      for (const child of node.children ?? []) walk(child, inWidget);
      for (const shadow of node.shadowRoots ?? []) if (shadow.shadowRootType !== 'user-agent') walk(shadow, true);
    };
    walk(await this.#wholePage(), false);
    return found;
  }

  /** Where to click words that are exactly a button's inside a widget: the middle of the element holding them. */
  async #widgetSpot(text) {
    const want = String(text ?? '').trim().toLowerCase();
    if (!want) return null;
    const holders = [];
    const walk = (node, parent, inWidget) => {
      if (!node) return;
      if (node.nodeType === 3 && inWidget && String(node.nodeValue ?? '').trim().toLowerCase() === want && parent) holders.push(parent.backendNodeId);
      if (['SCRIPT', 'STYLE'].includes(node.nodeName)) return;
      for (const child of node.children ?? []) walk(child, node, inWidget);
      for (const shadow of node.shadowRoots ?? []) if (shadow.shadowRootType !== 'user-agent') walk(shadow, node, true);
    };
    walk(await this.#wholePage().catch(() => null), null, false);
    for (const backendNodeId of holders) {
      await this.#send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
      const box = await this.#send('DOM.getBoxModel', { backendNodeId }).catch(() => null);
      const quad = box?.model?.border;
      if (!quad || !box.model.width || !box.model.height) continue;
      return { x: (quad[0] + quad[2] + quad[4] + quad[6]) / 4, y: (quad[1] + quad[3] + quad[5] + quad[7]) / 4 };
    }
    return null;
  }

  async open(url) {
    const address = webUrl(url);
    if (!address) throw new Error('Give an http or https address.');
    await this.#start();
    const loaded = this.#event('Page.loadEventFired', LOAD_TIMEOUT_MS);
    const { errorText } = await this.#send('Page.navigate', { url: address });
    if (errorText) throw new Error(`The page could not be opened: ${errorText}`);
    await loaded;
    await this.#settle();
    return this.read();
  }

  async #act(script, target) {
    await this.#start();
    const outcome = await this.#evaluate(`${script}(${JSON.stringify(target)})`);
    if (outcome === 'not_found') throw new Error(NOT_FOUND);
    await this.#settle();
    return this.read();
  }

  /**
   * Clicks as a person does: the mouse goes over the element and presses there. Pages built for a mouse react only to
   * that (a script's click does nothing on some), and show some buttons only while the mouse is over the part of the
   * page they belong to (a cover picture's 编辑封面): the mouse goes there first, then onto the button once shown.
   */
  async click({ selector, text, value } = {}) {
    if (!selector && !text) throw new Error('Give a selector or the visible text to click.');
    await this.#start();
    // The page's dialog (Leave site?, OK / Cancel) is answered by its button's words.
    if (this.#dialog) {
      const accept = dialogChoice(this.#dialog, text);
      if (accept === null) throw new Error(dialogNote(this.#dialog));
      return this.#answerDialog(accept, value);
    }
    // Words that are exactly a button's come first, also inside a page's own widgets (RedNote's 发布 lives in a closed
    // <xhs-publish-btn>); only then a button whose words merely contain them (发布笔记 in the side menu).
    let target = { selector, text, exactOnly: !selector };
    const locate = () => this.#evaluate(`${LOCATE}(${JSON.stringify(target)})`);
    let spot = await locate();
    if (spot === 'not_found' && !selector) {
      const inWidget = await this.#widgetSpot(text);
      if (inWidget) {
        await this.#mouse('mouseMoved', inWidget.x, inWidget.y);
        await this.#mouse('mousePressed', inWidget.x, inWidget.y);
        await this.#mouse('mouseReleased', inWidget.x, inWidget.y);
        await this.#settle();
        return this.read();
      }
      target = { selector, text };
      spot = await locate();
    }
    if (spot === 'not_found') throw new Error(NOT_FOUND);
    if (!spot.shown && Number.isFinite(spot.x)) {
      await this.#mouse('mouseMoved', spot.x, spot.y);
      await delay(HOVER_MS);
      spot = await locate();
      if (spot === 'not_found') throw new Error(NOT_FOUND);
    }
    if (spot.shown && !spot.covered) {
      await this.#mouse('mouseMoved', spot.x, spot.y);
      await this.#mouse('mousePressed', spot.x, spot.y);
      await this.#mouse('mouseReleased', spot.x, spot.y);
    } else if (await this.#evaluate(`${CLICK}(${JSON.stringify(target)})`) === 'not_found') {
      throw new Error(NOT_FOUND);
    }
    await this.#settle();
    return this.read();
  }

  #mouse(type, x, y) {
    const press = type !== 'mouseMoved';
    return this.#send('Input.dispatchMouseEvent', { type, x, y, button: press ? 'left' : 'none', buttons: type === 'mousePressed' ? 1 : 0, clickCount: press ? 1 : 0 });
  }

  #key(key, code, keyCode, text) {
    const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    return this.#send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) })
      .then(() => this.#send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }));
  }

  /**
   * Types into a rich-text box as a keyboard does. Such a box (a post's body on RedNote, built with ProseMirror) has no
   * value to set: it takes only typed text, and a new line is the Enter key.
   */
  async #typeIntoEditor(selector, text) {
    const lines = text.split(/\r?\n/);
    // Typed as a keyboard types: the editor sees the same input events a person's typing makes.
    if (!text) await this.#key('Backspace', 'Backspace', 8);
    for (const [n, line] of lines.entries()) {
      if (n > 0) await this.#key('Enter', 'Enter', 13, '\r');
      if (line) await this.#send('Input.insertText', { text: line });
    }
    const landed = await this.#evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.innerText : ''; })()`).catch(() => '');
    if (lines.every((line) => String(landed).includes(line))) return;
    // Keys did not reach it: the browser's own editing commands do the same from inside the page.
    await this.#evaluate(`${FOCUS_EDITOR}(${JSON.stringify({ selector, select: true })})`);
    const edit = (command, value = '') => this.#evaluate(`document.execCommand(${JSON.stringify(command)}, false, ${JSON.stringify(value)})`);
    if (!text) await edit('delete');
    for (const [n, line] of lines.entries()) {
      if (n > 0) await edit('insertParagraph');
      if (line) await edit('insertText', line);
    }
  }

  async type({ selector, value, submit = false, secretId, field } = {}) {
    if (!selector) throw new Error('Give the selector of the field to type into.');
    let text = String(value ?? '');
    if (typeof secretId === 'string' && secretId) {
      const sealed = await this.#secrets(secretId);
      text = field === 'username' ? sealed.username ?? '' : sealed.value;
      if (!text) throw new Error('This credential has no account name. Ask for a login (kind login) if you need one.');
    }
    await this.#start();
    const kind = await this.#evaluate(`${FOCUS_EDITOR}(${JSON.stringify({ selector })})`);
    if (kind === 'not_found') throw new Error(NOT_FOUND);
    if (kind && typeof kind === 'object') {
      // Clicked into first, as a person does: the editor then has its caret, and what is in it is selected to replace.
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await this.#mouse(type, kind.x, kind.y);
      await this.#evaluate(`${FOCUS_EDITOR}(${JSON.stringify({ selector, select: true })})`);
      await this.#typeIntoEditor(selector, text);
      await this.#settle();
      return this.read();
    }
    return this.#act(TYPE, { selector, value: text, submit: Boolean(submit) });
  }

  /**
   * Gives files on this computer to the page. A page's file window is the operating system's: nothing in the page can
   * click it, and a script may not set a file field's value, so an employee asked to post a video stopped at the
   * upload button. The browser itself may set the files of a file field, which is what choosing them by hand does.
   */
  async upload(folder, { files, selector, text } = {}) {
    const paths = uploadPaths(folder, files);
    await this.#start();
    const pick = `(${FILE_FIELD})(${JSON.stringify({ selector, text, names: paths.map((path) => basename(path)) })})`;
    const found = async () => (await this.#send('Runtime.evaluate', { expression: pick, returnByValue: false })).result;
    let field = await found();
    let backendNodeId = null;
    if (field?.subtype !== 'node' && (selector || text)) {
      // Not a file field: the button that opens the file window. Catch that window instead of letting it open.
      await this.#send('Page.setInterceptFileChooserDialog', { enabled: true });
      try {
        const opened = this.#event('Page.fileChooserOpened', 5_000);
        // A page may open its file window only on a person's click: this click counts as one.
        const clicked = await this.#send('Runtime.evaluate', { expression: `${CLICK}(${JSON.stringify({ selector, text })})`, returnByValue: true, userGesture: true });
        const outcome = clicked.result?.value;
        if (outcome === 'not_found') throw new Error('Nothing on the page matched. Read the page and use a selector or visible text that is there.');
        backendNodeId = (await opened)?.backendNodeId ?? null;
      } finally {
        await this.#send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
      }
      // Some pages add their file field only once the button is clicked, and open no window.
      if (!backendNodeId) field = await (async () => (await this.#send('Runtime.evaluate', { expression: `(${FILE_FIELD})(${JSON.stringify({ names: paths.map((path) => basename(path)) })})`, returnByValue: false })).result)();
    }
    if (!backendNodeId && field?.subtype !== 'node') throw new Error('This page has no place to upload a file right now. Read the page: open its upload step first, or pass the selector or visible text of the upload button meant for this kind of file.');
    await this.#send('DOM.setFileInputFiles', backendNodeId ? { files: paths, backendNodeId } : { files: paths, objectId: field.objectId });
    await this.#settle();
    return { uploaded: paths.map((path) => basename(path)), page: await this.read() };
  }

  async screenshot(folder, name) {
    await this.#start();
    const { data } = await this.#send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    const path = screenshotPath(folder, name);
    writeFileSync(path, Buffer.from(data, 'base64'));
    return path;
  }

  /**
   * The page is waiting for its person (a sign-in to approve on their phone, a number to type into an app): stay on it
   * until it moves on. Closing the browser here, or opening a fresh sign-in window, throws away the very page the
   * approval belongs to, and the person approves for nothing. One call waits `stepMs`; the employee calls again until
   * the page has moved on or `limitMs` has passed since the first call for this page.
   */
  async waitForPerson({ gone } = {}, { stepMs = PERSON_WAIT_STEP_MS, limitMs = PERSON_WAIT_LIMIT_MS, sleep = delay, now = Date.now } = {}) {
    await this.#start();
    const address = async () => String(await this.#evaluate('location.href').catch(() => '')).split('#')[0];
    // What the page says, without its digits and spacing: a countdown or a clock ticking is not the page changing.
    const wording = async () => {
      const said = await this.#evaluate('document.body ? document.body.innerText : ""').catch(() => null);
      return typeof said === 'string' ? Array.from(said).filter((letter) => letter.trim() && (letter < '0' || letter > '9')).join('') : null;
    };
    const here = await address();
    if (!this.#waitingFor || this.#waitingFor.url !== here) {
      this.#waitingFor = { url: here, since: now(), shown: await this.#showPerson(here), wording: await wording() };
    }
    const { url, since, shown, wording: before } = this.#waitingFor;
    const picture = shown ? { screenshot: `A picture of the page was sent to the command room (${shown}).` } : {};
    const text = typeof gone === 'string' ? gone.trim() : '';
    for (const until = now() + stepMs; ;) {
      const personSaid = await this.heard();
      if (personSaid.length) {
        // A fresh wait afterwards: the page may look different once the employee has done what was said.
        this.#waitingFor = null;
        return { done: false, personSaid, page: await this.read(), note: PERSON_SAID_NOTE };
      }
      const at = await address();
      const said = at && at === url ? await this.#evaluate('document.body ? document.body.innerText : ""').catch(() => null) : null;
      // No address for a moment: the page is on its way somewhere else.
      if (!at || at !== url || (text && typeof said === 'string' && !said.includes(text))) {
        this.#waitingFor = null;
        await this.#settle();
        return { done: true, page: await this.read() };
      }
      const after = await wording();
      if (before !== null && after !== null && after !== before) {
        // Same address, different words: the request timed out or was refused, or the page went on in place. The
        // employee reads it and acts (GitHub's "Sign-in request timed out" has a retry button); it used to sit here
        // for ten minutes in front of a page that had already given up.
        this.#waitingFor = null;
        return {
          done: false, changed: true, page: await this.read(),
          note: 'The page changed while waiting. Read it now. If the sign-in went through, carry on with the task. If it says the request timed out, expired or was denied, click its retry button (for example "Retry GitHub Mobile") or start the sign-in again, then call browser_wait_for_person with a message that says a new request was sent. Do not close the browser.',
        };
      }
      if (now() >= until) break;
      await sleep(1_000);
    }
    const waitedSeconds = Math.round((now() - since) / 1_000);
    if (now() - since >= limitMs) {
      this.#waitingFor = null;
      return { done: false, gaveUp: true, waitedSeconds, note: 'Nobody acted in time. The page is still open as it was: report that the person did not confirm, and that they can ask you to retry.' };
    }
    return { done: false, waitedSeconds, ...picture, note: 'Still waiting for the person; the page is open as it was. Call browser_wait_for_person again with the same message. Do not close the browser or open anything else.' };
  }

  /** What the person has said in the conversation since this task began (never throws: nothing heard is an empty list). */
  async heard() {
    try {
      const messages = await this.#heard();
      return Array.isArray(messages) ? messages.filter((text) => typeof text === 'string' && text.trim()) : [];
    } catch {
      return [];
    }
  }

  /**
   * The person may be nowhere near this computer: a picture of the page that is waiting for them goes into the
   * conversation, so they see what it asks (the number to type, the code to scan). Returns the file's name, or null
   * when it could not be sent (the wait goes on all the same).
   */
  async #showPerson(address) {
    try {
      const { data } = await this.#send('Page.captureScreenshot', { format: 'png' });
      let host = 'page';
      try { host = new URL(address).hostname.replace(/[^\w.-]/g, '') || 'page'; } catch { /* no address */ }
      const name = `needs-you-${host}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`;
      await this.#upload(name, data);
      return name;
    } catch {
      return null;
    }
  }

  /** The task is over: let go of the browser, which stays open on its last page for the person and the next task. */
  /**
   * The task is over. A dialog still open is answered "Cancel" (stay, keeping what was typed): left open, it would
   * hold the page so that the next task can do nothing there, and no later connection can answer it.
   */
  async release() {
    if (this.#socket && this.#dialog && this.#dialog.type !== 'unknown') {
      await Promise.race([this.#send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {}), delay(2_000)]);
    }
    this.close();
  }

  close() {
    try { this.#socket?.close(); } catch { /* closing */ }
    if (this.#socket) releaseProfile(this.#profile);
    this.#child = null;
    this.#socket = null;
  }

  /**
   * A sign-in only the person can do (Google and the like refuse a browser a program drives): close this browser and
   * open the plain sign-in window on this computer, on `url` or else the page the employee stopped at.
   */
  async signInWindow(url, open = openForSignIn, sleep = delay) {
    let page = webUrl(url);
    const port = this.#port || (await runningBrowser(this.#profile, this.#request))?.port;
    if (!page) {
      try {
        const tabs = port ? (await (await this.#request(`http://127.0.0.1:${port}/json/list`)).json()).filter((tab) => tab.type === 'page') : [];
        page = webUrl(tabs[0]?.url);
      } catch { /* no page to go back to */ }
    }
    // Google's own pages after a refusal only say "try again": start its sign-in afresh instead.
    if (!page || /(^|\.)accounts\.google\.com$/.test(new URL(page).hostname)) page = SIGN_IN_PAGE;
    this.close();
    this.#port = 0;
    if (this.#viaLink) {
      // A window started from here belongs to the employee's client and goes when the client does (Codex ends
      // everything it started with the task), so the person saw it open and close at once. Link opens it instead,
      // when this task ends: free the profile now and leave the page for Link.
      if (port) {
        await closeBrowser(port, this.#request);
        for (let waited = 0; waited < 10_000 && await runningBrowser(this.#profile, this.#request); waited += 250) await sleep(250);
      }
      requestSignIn(this.#profile, page);
      return { opened: true, url: page, note: 'A normal browser window opens on this computer at that page as soon as this task ends. Nothing drives it, so the sign-in works there. '
        + 'Do not use the browser tools again in this task: end it now, and tell the person to sign in in that window, close it when done, and then ask you to retry.' };
    }
    const result = await open({ executable: this.#executable, profile: this.#profile, url: page, request: this.#request });
    if (result === 'opened') {
      return { opened: true, url: page, note: 'A normal browser window is now open on this computer at that page. Nothing drives it, so the sign-in works there. '
        + 'Do not use the browser tools again in this task: tell the person to sign in in that window, close it when done, and then ask you to retry.' };
    }
    return { opened: false, note: result === 'missing' ? 'No Chrome or Edge was found on this computer.' : 'Another task is using the employees\' browser right now; ask the person to try again later.' };
  }

  /** The person asked: close the employees' browser itself. */
  async quit() {
    const port = this.#port || (await runningBrowser(this.#profile, this.#request))?.port;
    this.close();
    this.#port = 0;
    if (!port) return { closed: false, note: 'The employees\' browser was not open.' };
    await closeBrowser(port, this.#request);
    return { closed: true };
  }
}

/** Where the employees' browser keeps its logins on this computer (Link and the tray use the same folder). */
export function browserProfile(env = process.env) {
  return env.SUPERAGENT_BROWSER_PROFILE || join(env.LOCALAPPDATA || env.SUPERAGENT_LINK_DATA_DIR || tmpdir(), 'SuperAgentLink', 'browser-profile');
}

/** Chrome holds this file open while it runs with the profile: a running task's background browser, for one. */
export function profileInUse(profile) {
  const lock = join(profile, 'lockfile');
  if (!existsSync(lock)) return false;
  try { rmSync(lock); return false; } catch { return true; }
}

/**
 * The employees' browser already running on this profile and answering on loopback: a window kept from the last
 * task, or the one the person opened to sign in. Returns its port and whether it shows a window, or null.
 */
export async function runningBrowser(profile, request = fetch) {
  let port = 0;
  try { port = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || 0; } catch { return null; }
  if (!port) return null;
  try {
    const version = await (await request(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2_000) })).json();
    return { port, headless: /Headless/i.test(String(version['User-Agent'] ?? version.Browser ?? '')) };
  } catch {
    return null;
  }
}

/** Says who drives the browser now: the MCP process of the task that is working (removed when it ends). */
const TASK_FILE = 'SuperAgentTask';

export function claimProfile(profile, pid = process.pid) {
  try { writeFileSync(join(profile, TASK_FILE), String(pid)); } catch { /* best effort */ }
}

export function releaseProfile(profile, pid = process.pid) {
  try { if (readFileSync(join(profile, TASK_FILE), 'utf8').trim() === String(pid)) rmSync(join(profile, TASK_FILE), { force: true }); } catch { /* gone */ }
}

const SIGN_IN_FILE = 'SuperAgentSignIn';

/** The employee asks for the person's sign-in window on this page: Link opens it when the task ends. */
export function requestSignIn(profile, url) {
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, SIGN_IN_FILE), String(url));
}

/** The page a task asked a sign-in window for, taken once (null when it asked for none). */
export function takeSignInRequest(profile = browserProfile()) {
  const file = join(profile, SIGN_IN_FILE);
  let url = null;
  try { url = webUrl(readFileSync(file, 'utf8')); } catch { return null; }
  rmSync(file, { force: true });
  return url;
}

/** Whether a task is driving the employees' browser right now (its process is still alive). */
export function taskUsing(profile, alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; } }) {
  let pid = 0;
  try { pid = Number(readFileSync(join(profile, TASK_FILE), 'utf8').trim()) || 0; } catch { return false; }
  return pid > 0 && pid !== process.pid && alive(pid);
}

/** Closes the browser on this loopback port (DevTools Browser.close). */
export async function closeBrowser(port, request = fetch) {
  try {
    const { webSocketDebuggerUrl } = await (await request(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2_000) })).json();
    if (!webSocketDebuggerUrl) return;
    const socket = new WebSocket(webSocketDebuggerUrl);
    await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
    socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await new Promise((ok) => { socket.onclose = ok; setTimeout(ok, 3_000).unref?.(); });
  } catch { /* already gone */ }
}

/**
 * A sealed credential the command room gave this task's employee, read through the Link that started the task (the
 * same loopback bridge as the room tools). Returns { value, username? }.
 */
export async function roomSecret(secretId, env = process.env, request = fetch) {
  let link = null;
  try {
    const { url, secret } = JSON.parse(readFileSync(env.SUPERAGENT_ROOM_DOCS_FILE ?? '', 'utf8'));
    if (typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/room-docs$/.test(url) && typeof secret === 'string' && secret) link = { url, secret };
  } catch { /* not started by Link for a room task */ }
  if (!link) throw new Error('Credentials from the command room are not available for this task.');
  const response = await request(`${link.url}/secret-value`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + link.secret }, body: JSON.stringify({ secretId }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || typeof data?.value !== 'string') {
    throw new Error({ secret_not_found: 'No such credential was given to you.', not_provided: 'Nobody has filled this credential in yet: call room_secret_wait.', secret_unavailable: 'This credential was taken back or has expired. Ask again with room_secret_request.' }[data?.error] ?? 'The credential could not be read.');
  }
  return data;
}

/** Link's loopback bridge for this task (the room's documents and credentials), or null when Link did not start it. */
function roomBridge(env) {
  try {
    const { url, secret } = JSON.parse(readFileSync(env.SUPERAGENT_ROOM_DOCS_FILE ?? '', 'utf8'));
    if (typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/room-docs$/.test(url) && typeof secret === 'string' && secret) return { url, secret };
  } catch { /* not started by Link for a room task */ }
  return null;
}

/** Said with what the person said meanwhile: the employee decides what it means for the work in hand. */
/** How long a page found open may take to answer before it is taken to be held by a dialog. */
const DIALOG_PROBE_MS = 3_000;
/** How long any one command to the page may take. */
const SEND_TIMEOUT_MS = 60_000;

/** The buttons of a page's dialog, as Chrome shows them. */
export function dialogButtons(dialog) {
  if (dialog?.type === 'beforeunload' || dialog?.type === 'unknown') return { accept: 'Leave', dismiss: 'Cancel' };
  if (dialog?.type === 'alert') return { accept: 'OK' };
  return { accept: 'OK', dismiss: 'Cancel' };
}

/** Whether the words the employee clicked accept the dialog (true), dismiss it (false), or are neither (null). */
export function dialogChoice(dialog, text) {
  const words = String(text ?? '').trim().toLowerCase();
  if (/^(leave|leave site|ok|okay|yes|reload|continue|确定|好|是|离开|重新加载|继续)$/u.test(words)) return true;
  if (/^(cancel|stay|no|取消|否|留下|留在此页)$/u.test(words)) return dialog?.type === 'alert' ? true : false;
  return null;
}

/** What the employee is told while the page waits on a dialog. */
export function dialogNote(dialog) {
  const buttons = dialogButtons(dialog);
  const what = dialog?.type === 'beforeunload'
    ? 'a "Leave site? Changes you made may not be saved." dialog: the page has changes that are not saved yet'
    : dialog?.type === 'unknown'
      ? 'a browser dialog left open since earlier (it does not answer; most often "Leave site? Changes you made may not be saved.", from leaving a page with unsaved changes)'
      : `a ${dialog?.type ?? 'browser'} dialog${dialog?.message ? ` saying "${dialog.message}"` : ''}`;
  return `The page is showing ${what}. Nothing else on the page works until it is answered. Decide what is right for the task: `
    + (dialog?.type === 'beforeunload' || dialog?.type === 'unknown'
      ? 'if your changes there still need saving, press "Cancel" to stay, save them (for example the page\'s Publish / Save button), then go on; if leaving is right, press "Leave". '
      : '')
    + `Answer with browser_click, text ${Object.values(buttons).map((label) => `"${label}"`).join(' or ')}${dialog?.type === 'prompt' ? ' (value: the text to enter)' : ''}.`;
}

export const PERSON_SAID_NOTE = 'personSaid is what the person you are working for has just said in the conversation, while you were working. Read it now and judge: '
  + 'if it adds to or changes what you are doing (for example "use the QR code", "it timed out, refresh"), do that at once; if it is a different matter, finish what you are doing first and then do it too. '
  + 'Say in your report what you did about it. It will not be sent to you again.';

/** What the person has said in this conversation while the task runs: Link hands over the messages queued behind it. */
export async function roomHeard(env = process.env, request = fetch) {
  const link = roomBridge(env);
  if (!link) return [];
  const response = await request(`${link.url}/person-said`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + link.secret }, body: '{}',
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) return [];
  const data = await response.json().catch(() => ({}));
  return Array.isArray(data?.messages) ? data.messages : [];
}

/**
 * Asks Link for `resource` ('browser' or 'screen') for this task: employees on one computer work at the same time,
 * but only one task drives the employees' browser, or the screen, at once. Waits up to `waitMs` for another
 * employee's task to finish with it, then says which task has it. Without Link's bridge (run by hand) it goes ahead.
 */
export async function roomClaim(resource, { env = process.env, request = fetch, waitMs = 90_000, sleep = delay } = {}) {
  const link = roomBridge(env);
  if (!link) return;
  const label = resource === 'screen' ? 'the screen (Windows programs, mouse and keyboard)' : "the employees' browser";
  for (const until = Date.now() + waitMs; ;) {
    let answer = { granted: true };
    try {
      const response = await request(`${link.url}/claim`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + link.secret }, body: JSON.stringify({ resource }),
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) answer = await response.json();
    } catch { /* an older Link, or none: go ahead */ }
    if (answer?.granted !== false) return;
    if (Date.now() >= until) {
      throw new Error(`Another employee on this computer is using ${label} for its task${answer.busyWith ? ` ("${answer.busyWith}")` : ''}, and it is still busy after ${Math.round(waitMs / 1000)} seconds. `
        + 'Do the parts that do not need it, then try again; if it is still busy, report: “这台电脑上另一位员工正在用' + (resource === 'screen' ? '屏幕' : '员工浏览器') + '，等它做完我再接着做。”');
    }
    await sleep(3_000);
  }
}

/** Puts a file (base64) into the command room's conversation as this task's employee. */
export async function roomUpload(name, base64, env = process.env, request = fetch) {
  const link = roomBridge(env);
  if (!link) throw new Error('The command room is not available for this task.');
  const response = await request(`${link.url}/upload`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + link.secret }, body: JSON.stringify({ name, base64 }),
  });
  if (!response.ok) throw new Error('The picture could not be sent to the command room.');
  return response.json().catch(() => ({}));
}

/** The first page shown when the person opens the employees' browser to sign in. */
export const SIGN_IN_PAGE = 'https://accounts.google.com/';

/**
 * Opens the employees' browser as an ordinary, visible window, so the person signs in to the websites the employees
 * need. Nothing is automated in it; the logins it keeps are what the background browser uses afterwards.
 * Returns 'opened', 'busy' (a task is using the browser now) or 'missing' (no Chrome or Edge here).
 * `again: false` leaves a sign-in window that is already open as it is, instead of opening one more.
 */
export async function openForSignIn({ executable = findBrowser(), profile = browserProfile(), url = SIGN_IN_PAGE, launch = launchOutsideTask, inUse = profileInUse, request = fetch, busy = taskUsing, sleep = delay, again = true } = {}) {
  if (!executable) return 'missing';
  mkdirSync(profile, { recursive: true });
  const page = webUrl(url) ?? SIGN_IN_PAGE;
  // The browser a task drives (headless or a window) has remote debugging on, and sign-in pages such as Google's refuse
  // a browser like that ("This browser or app may not be secure"). A task using it now keeps it; one a finished task
  // left open makes way for a plain window.
  const running = await runningBrowser(profile, request);
  if (running) {
    if (busy(profile)) return 'busy';
    await closeBrowser(running.port, request);
    for (let waited = 0; waited < 10_000 && (await runningBrowser(profile, request) || inUse(profile)); waited += 250) await sleep(250);
  }
  if (inUse(profile)) {
    if (busy(profile)) return 'busy';
    // The person's sign-in window is there already.
    if (!again && !running) return 'opened';
  }
  // A plain window on the employees' profile: no debugging, nothing automated, so the person signs in as anywhere else.
  // The sign-ins stay in the profile; the next task starts its own browser on it once this window is closed. (Already
  // open: the browser opens the page in a new window of that one.)
  rmSync(join(profile, 'DevToolsActivePort'), { force: true });
  const child = launch(executable, [`--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--new-window', page], {
    detached: true, stdio: 'ignore',
  });
  child.unref?.();
  return 'opened';
}

/** Answers one MCP request; `browser` does the work. */
export async function handle(message, browser, output, claim = roomClaim) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    return { id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'superagent-browser', version: '1.0.0' } } };
  }
  if (method === 'ping') return { id, result: {} };
  if (method === 'tools/list') return { id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    const args = params?.arguments ?? {};
    try {
      // One task at a time drives the employees' browser; another employee's waits for it (the person's own sign-in
      // window is not the employees' browser in use, so asking for it needs nothing).
      if (TOOLS.some((tool) => tool.name === params?.name) && params.name !== 'browser_sign_in_window') await claim('browser');
      let value;
      if (params?.name === 'browser_open') value = await browser.open(args.url);
      else if (params?.name === 'browser_read') value = await browser.read();
      else if (params?.name === 'browser_click') value = await browser.click(args);
      else if (params?.name === 'browser_type') value = await browser.type(args);
      else if (params?.name === 'browser_upload') value = await browser.upload(output, args);
      else if (params?.name === 'browser_screenshot') value = { saved: await browser.screenshot(output, args.name) };
      else if (params?.name === 'browser_close') value = await browser.quit();
      else if (params?.name === 'browser_sign_in_window') value = await browser.signInWindow(args.url);
      else if (params?.name === 'browser_wait_for_person') value = await browser.waitForPerson(args);
      else return { id, error: { code: -32602, message: 'Unknown tool' } };
      // What the person said while the employee was working reaches it with the next thing it does in the browser.
      if (value && typeof value === 'object' && !value.personSaid && typeof browser.heard === 'function') {
        const personSaid = await browser.heard();
        if (personSaid.length) value = { ...value, personSaid, note: value.note ? `${value.note} ${PERSON_SAID_NOTE}` : PERSON_SAID_NOTE };
      }
      return { id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } };
    } catch (error) {
      return { id, result: { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] } };
    }
  }
  if (id !== undefined) return { id, error: { code: -32601, message: 'Method not found' } };
  return null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === '--sign-in') {
  // The tray's "Employee browser" item: open it visibly, say how it went, and leave.
  void openForSignIn({ url: process.argv[3] || SIGN_IN_PAGE }).catch(() => 'missing').then((result) => {
    console.log('LINK_BROWSER_SIGN_IN:' + result);
    process.exitCode = result === 'opened' ? 0 : result === 'busy' ? 3 : 4;
  });
} else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const profile = browserProfile();
  const output = process.env.SUPERAGENT_BROWSER_OUT || process.cwd();
  const browser = new BackgroundBrowser({ profile, visible: process.env.SUPERAGENT_BROWSER_VISIBLE === '1', viaLink: process.env.SUPERAGENT_BROWSER_SIGN_IN === 'link' });
  const reader = createInterface({ input: process.stdin });
  reader.on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    void handle(message, browser, output).then((reply) => {
      if (reply) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...reply }) + '\n');
    });
  });
  reader.on('close', () => { void browser.release(); });
  process.on('exit', () => browser.close());
}
