#!/usr/bin/env node
/**
 * SuperAgent Link on Linux, from the command line (Windows has the tray instead).
 *
 *   superagent-link setup      pair this computer, pick the local client and its folder, start at boot
 *   superagent-link run        run Link in this terminal (the service runs this)
 *   superagent-link status     what is set up and whether it is running
 *   superagent-link view       how to watch or use the employees' screen (VNC)
 *   superagent-link doctor     what is missing on this computer
 *   superagent-link service install|uninstall|restart, superagent-link logs
 *
 * `run` starts the employees' own screen (desktop-linux.mjs) and then Link itself (start.mjs) on it.
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AGENT_SPECS } from './agents.mjs';
import { findBrowser } from './browser-mcp.mjs';
import { DESKTOP_COMMANDS, DISPLAY_COMMANDS, missingPackages, startDisplay, which } from './desktop-linux.mjs';
import { discoverUnixAgents } from './detect-agents.mjs';
import { clearToken, loadToken, saveToken, tokenDir } from './pair-store.mjs';
import { pollUntilToken, startPairing } from './pair-flow.mjs';

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SERVER = 'https://superagent4u.com';
export const SERVICE = 'superagent-link';

/**
 * How each client is installed and signed in to on Linux. npm packages go to ~/.local (no sudo), with the npm on this
 * computer or the one that came with Link's own Node.js.
 */
export const LINUX_CLIENTS = {
  'claude-code': { script: 'curl -fsSL https://claude.ai/install.sh | bash', login: 'claude auth login' },
  codex: { npm: '@openai/codex', login: 'codex login' },
  cursor: { script: 'curl https://cursor.com/install -fsS | bash', login: 'agent login' },
  copilot: { npm: '@github/copilot', login: 'copilot login' },
  gemini: { npm: '@google/gemini-cli', login: 'gemini' },
  qwen: { npm: '@qwen-code/qwen-code', login: 'qwen' },
};

/** The npm to install clients with: this computer's, or the one beside Link's own Node.js. */
export function npmCommand(env = process.env, find = which, node = process.execPath, exists = existsSync) {
  const own = join(dirname(node), 'npm');
  return find('npm', env) ?? (exists(own) ? own : null);
}

/** The command that installs a client, or null when it needs npm and there is none. */
export function installCommand(agent, npm) {
  const client = LINUX_CLIENTS[agent];
  if (!client) return null;
  if (client.script) return client.script;
  return npm ? `"${npm}" install -g --prefix "$HOME/.local" ${client.npm}` : null;
}

/** Said before a command run in a terminal: Link's Node.js and ~/.local/bin are on PATH, so npm clients start. */
export function shellPath(node = process.execPath) {
  return `export PATH="$HOME/.local/bin:${dirname(node)}:$PATH"`;
}

/** Every client, with what it needs next: install, sign in, or nothing (ready). */
export function clientRows(found, npm) {
  return AGENT_SPECS.map((spec) => {
    const item = found.find((entry) => entry.agent === spec.agent);
    return {
      agent: spec.agent, label: spec.label, state: item?.signedIn ? 'ready' : item ? 'signed-out' : 'missing',
      executable: item?.executable ?? null, install: installCommand(spec.agent, npm), login: LINUX_CLIENTS[spec.agent]?.login ?? null,
    };
  });
}

/** The runtime file without the project in this folder. */
export function withoutProject(config, directory) {
  const projects = Object.fromEntries(Object.entries(config?.projects ?? {}).filter(([, project]) => resolve(project.directory) !== resolve(directory)));
  return { ...(config ?? {}), projects };
}

/**
 * What the tray shows, from Link's own lines: { state, busy, auth, mcp, signIn, at }. state is starting, connected,
 * reconnecting, revoked or stopped; busy counts the tasks running; signIn is when a page last asked for a person.
 */
export function applyLine(status, line, now = Date.now()) {
  const [tag, ...rest] = String(line).split(':');
  const value = rest.join(':');
  const next = { ...status };
  if (tag === 'LINK_STATE') {
    next.state = value;
    if (value === 'connected') next.auth = null;
  } else if (tag === 'LINK_TASK') next.busy = Math.max(0, (next.busy ?? 0) + (value === 'start' ? 1 : -1));
  else if (tag === 'LINK_AUTH') next.auth = value;
  else if (tag === 'LINK_MCP_LOGIN') next.mcp = value;
  else if (tag === 'LINK_BROWSER_SIGN_IN' && value === 'opened') next.signIn = now;
  else return status;
  next.at = now;
  return next;
}

export const dataDir = (env = process.env) => env.SUPERAGENT_LINK_DATA_DIR || tokenDir(env, 'linux');
export const configPath = (env = process.env) => join(dataDir(env), 'link-runtime.json');

export function readConfig(env = process.env) {
  try { return JSON.parse(readFileSync(configPath(env), 'utf8')); } catch { return null; }
}

/** A server address a person typed, as an origin Link accepts; throws with what is wrong. */
export function serverOrigin(text) {
  const typed = String(text ?? '').trim();
  let url;
  try { url = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`); } catch { throw new Error(`"${typed}" is not a web address.`); }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error('The server address must start with https://');
  return url.origin;
}

/** The runtime file with one more project folder (or the same folder's client changed). Returns { config, projectId }. */
export function withProject(config, { endpoint, agent, executable, directory }, newId = randomUUID) {
  const projects = { ...(config?.projects ?? {}) };
  const existing = Object.entries(projects).find(([, project]) => resolve(project.directory) === resolve(directory))?.[0];
  const projectId = existing ?? newId();
  projects[projectId] = { ...(projects[projectId] ?? {}), directory: resolve(directory), agent, executable };
  return { config: { ...(config ?? {}), endpoint: endpoint ?? config?.endpoint, projects }, projectId };
}

/** The systemd user unit that keeps Link running, from boot, without anyone logged in. */
export function serviceUnit({ node = process.execPath, cli = join(HERE, 'cli.mjs'), path = process.env.PATH ?? '', home = homedir() } = {}) {
  return [
    '[Unit]',
    'Description=SuperAgent Link (digital employees on this computer)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    `ExecStart=${node} ${cli} run`,
    `WorkingDirectory=${home}`,
    // The clients (claude, codex, …) and their tools are found the way they were when this was set up.
    `Environment=PATH=${path}`,
    'Restart=always',
    'RestartSec=5',
    // A revoked computer needs a person to pair it again: do not spin.
    'RestartPreventExitStatus=2',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

const unitPath = (env = process.env) => join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', `${SERVICE}.service`);

/** What Link's own lines (start.mjs) mean, for a person reading the log; null for lines to pass through as they are. */
export function explain(line, config = null) {
  const [tag, ...rest] = line.split(':');
  const value = rest.join(':');
  if (tag === 'LINK_STATE') return { connected: '已连接到 Super Agent。', reconnecting: '连接断开，正在重连…', revoked: '这台电脑已被取消授权，请重新运行 superagent-link setup。' }[value] ?? `状态：${value}`;
  if (tag === 'LINK_TASK') return value === 'start' ? '数字员工开始工作。' : '数字员工空闲。';
  if (tag === 'LINK_AUTH') return `客户端 ${value} 需要重新登录：请在这台电脑上运行 ${LINUX_CLIENTS[value]?.login ?? '它的登录命令'}。`;
  if (tag === 'LINK_MCP_LOGIN') return `Claude Code 的 MCP 服务器 ${value} 需要登录：请在这台电脑上运行 claude，然后输入 /mcp 完成登录。`;
  if (tag === 'LINK_CLIENT_SETUP') return `需要在这台电脑上处理客户端 ${value.split(':')[0]}（${value.split(':')[1] ?? ''}）：运行 superagent-link setup。`;
  if (tag === 'LINK_BROWSER_SIGN_IN') return value === 'opened' ? '员工浏览器打开了一个需要本人登录的窗口：运行 superagent-link view 看怎么连到员工的屏幕去登录。' : `登录窗口：${value}`;
  void config;
  return null;
}

function say(text = '') { process.stdout.write(text + '\n'); }

async function ask(question, fallback = '') {
  if (!process.stdin.isTTY) return fallback;
  const io = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await io.question(fallback ? `${question} [${fallback}] ` : `${question} `)).trim() || fallback; } finally { io.close(); }
}

function flag(args, name) {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] ?? '' : undefined;
}

function version() {
  try { return readFileSync(join(HERE, 'VERSION'), 'utf8').trim(); } catch { return process.env.SUPERAGENT_LINK_VERSION || 'dev'; }
}

/** What is missing here, as lines for a person, with the one command that fixes each. */
export function doctorLines(env = process.env, find = which, browser = findBrowser) {
  const lines = [];
  const display = missingPackages(DISPLAY_COMMANDS, env, find);
  const desktop = missingPackages(DESKTOP_COMMANDS, env, find);
  const manager = ['openbox', 'xfwm4', 'metacity', 'marco', 'fluxbox', 'icewm'].some((name) => find(name, env));
  const packages = [...display, ...desktop, ...(manager ? [] : ['openbox']), ...(find('x11vnc', env) ? [] : ['x11vnc'])];
  if (display.length) lines.push('✗ 没有虚拟屏幕（Xvfb）：数字员工不能操作桌面软件，只能用后台浏览器。');
  else lines.push('✓ 虚拟屏幕（Xvfb）');
  lines.push(desktop.length ? `✗ 缺少桌面工具：${desktop.join(' ')}` : '✓ 桌面工具（xdotool、wmctrl、ImageMagick、xclip）');
  lines.push(manager ? '✓ 窗口管理器' : '✗ 没有窗口管理器（openbox）：窗口没有标题栏，也不能正常切到前面。');
  lines.push(find('x11vnc', env) ? '✓ VNC（x11vnc）：可以远程查看和接管员工的屏幕' : '✗ 没有 x11vnc：不能远程查看员工的屏幕，需要本人登录的网站会做不了。');
  lines.push(browser(env) ? '✓ 浏览器（Chrome / Chromium）' : '✗ 没有找到 Chrome 或 Chromium：数字员工不能打开网页。安装 Google Chrome：https://www.google.com/chrome/');
  if (packages.length) lines.push('', `一次装齐：sudo apt install -y ${[...new Set(packages)].join(' ')}`);
  return lines;
}

async function pair(origin, { again = false, open = false } = {}) {
  if (again) await clearToken();
  const existing = await loadToken();
  if (existing) return existing;
  const started = await startPairing(origin, fetch, async () => (await discoverUnixAgents()).filter((item) => item.signedIn).map((item) => item.agent));
  say('');
  say('在任意一台电脑或手机的浏览器里打开下面的地址，用你的 Super Agent 账号登录并点「允许」：');
  say(`  ${started.verifyUrl}`);
  // The tray reads this line to show the address too, in case no browser opens.
  say(`LINK_PAIR_URL:${started.verifyUrl}`);
  if (open && which('xdg-open')) {
    const child = spawn('xdg-open', [started.verifyUrl], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  }
  say('等待授权中…');
  const result = await pollUntilToken(origin, started.deviceCode, fetch, undefined, started.expiresAt);
  if (result.status !== 'allowed' || !result.token) throw new Error(result.status === 'denied' ? '授权被拒绝了。' : '授权超时了，请重新运行 superagent-link setup。');
  await saveToken(result.token);
  say('✓ 这台电脑已连接到你的账号。');
  return result.token;
}

async function chooseClient(args) {
  const found = await discoverUnixAgents();
  const wanted = flag(args, 'agent');
  const label = (agent) => AGENT_SPECS.find((spec) => spec.agent === agent)?.label ?? agent;
  say('');
  say('这台电脑上的本地客户端：');
  for (const spec of AGENT_SPECS) {
    const item = found.find((entry) => entry.agent === spec.agent);
    say(`  ${item?.signedIn ? '✓' : item ? '!' : '·'} ${spec.label}（${spec.agent}）：${item?.signedIn ? '已登录' : item ? `已安装，未登录：运行 ${LINUX_CLIENTS[spec.agent].login}` : `未安装：${installCommand(spec.agent, npmCommand()) ?? '先安装 Node.js'}`}`);
  }
  const ready = found.filter((item) => item.signedIn);
  if (!ready.length) throw new Error('还没有已登录的本地客户端。按上面的命令安装并登录其中一个（推荐 Claude Code 或 Codex），再运行 superagent-link setup。');
  if (wanted) {
    const pick = ready.find((item) => item.agent === wanted);
    if (!pick) throw new Error(`${wanted} 没有安装或没有登录。`);
    return pick;
  }
  if (ready.length === 1) { say(`使用 ${label(ready[0].agent)}。`); return ready[0]; }
  const answer = await ask(`用哪个客户端？(${ready.map((item) => item.agent).join(' / ')})`, ready[0].agent);
  return ready.find((item) => item.agent === answer) ?? ready[0];
}

async function systemctl(...args) {
  return run('systemctl', ['--user', ...args], { timeout: 30_000 });
}

async function installService() {
  const file = unitPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, serviceUnit());
  await systemctl('daemon-reload');
  await systemctl('enable', SERVICE);
  await systemctl('restart', SERVICE);
  // Keep running after logout and start at boot without anyone signing in.
  let linger = true;
  try { await run('loginctl', ['enable-linger', userInfo().username], { timeout: 15_000 }); } catch { linger = false; }
  say('✓ 已设为开机自动运行，并已启动。');
  if (!linger) say(`! 没能设置“退出登录后继续运行”。请运行一次：sudo loginctl enable-linger ${userInfo().username}`);
}

/** Link runs with the folders as they are now: set up the service, or restart it so it reads them again. */
async function applyService() {
  if (!which('systemctl')) { say('运行 superagent-link run 启动。'); return; }
  try {
    if (existsSync(unitPath())) { await systemctl('restart', SERVICE); say('✓ Link 已重新启动。'); } else await installService();
  } catch (error) {
    say(`! 没能启动 Link 服务（${String(error.stderr || error.message).trim().split('\n').at(-1)}）。可以手动运行：superagent-link run`);
  }
}

function writeConfig(config) {
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const temporary = configPath() + '.tmp';
  writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, configPath());
}

async function folder(args) {
  const [action, typed] = args;
  const given = typed && !typed.startsWith('--') ? typed : null;
  if (!['add', 'remove'].includes(action) || (action === 'remove' && !given)) throw new Error('用法：superagent-link folder add [文件夹] [--agent codex] | folder remove <文件夹>');
  const previous = readConfig();
  if (action === 'add' && !given) {
    // No folder named: the client's own default workspace.
    const client = await chooseClient(args);
    return folder(['add', defaultFolder(client.agent, previous), '--agent', client.agent]);
  }
  const directory = resolve(given.replace(/^~(?=$|\/)/, homedir()));
  if (action === 'remove') {
    // Removed on purpose: Link does not connect this client's default workspace again by itself.
    const gone = Object.values(previous?.projects ?? {}).filter((project) => resolve(project.directory) === directory).map((project) => project.agent);
    const left = withoutProject(previous, directory);
    const stillUsed = new Set(Object.values(left.projects).map((project) => project.agent));
    const autoSkip = [...new Set([...(previous?.autoSkip ?? []), ...gone.filter((agent) => !stillUsed.has(agent))])];
    writeConfig({ ...left, ...(autoSkip.length ? { autoSkip } : {}) });
    say(`✓ 已移除文件夹：${directory}`);
    return applyService();
  }
  if (!previous?.endpoint) throw new Error('还没有连接到 Super Agent：先配对这台电脑。');
  const client = await chooseClient(args);
  mkdirSync(directory, { recursive: true });
  const { config, projectId } = withProject(previous, { endpoint: previous.endpoint, agent: client.agent, executable: client.executable, directory });
  const autoSkip = (previous.autoSkip ?? []).filter((agent) => agent !== client.agent);
  writeConfig({ ...config, autoSkip });
  say(`✓ 文件夹已连接：${directory}（${client.agent}，项目 ${projectId}）`);
  return applyService();
}

/**
 * Each client's own default workspace, as on Windows: "workspaces/<client>" under Link's workspace root (SuperAgent in
 * the home folder unless configured), so employees on different clients do not work in each other's files. Groups'
 * folders sit beside it, under "groups".
 */
export function defaultFolder(agent, config = null, home = homedir()) {
  const root = typeof config?.workspaceRoot === 'string' && isAbsolute(config.workspaceRoot) ? config.workspaceRoot : join(home, 'SuperAgent');
  return join(root, 'workspaces', agent);
}

/**
 * What Link connects by itself: every signed-in client without a folder gets its default workspace, except a client
 * whose folder the person removed (config.autoSkip) — Link does not put that one back.
 */
export function autoConnections(config, found, home = homedir()) {
  const skip = new Set(Array.isArray(config?.autoSkip) ? config.autoSkip : []);
  return defaultConnections(config, found, home).filter((item) => !skip.has(item.agent));
}

/** Connects the signed-in clients that have no folder yet (see autoConnections). Returns what it connected. */
async function connectSignedInClients(log = say) {
  let config = readConfig();
  if (!config?.endpoint) return [];
  const connected = autoConnections(config, await discoverUnixAgents());
  if (!connected.length) return [];
  for (const item of connected) {
    mkdirSync(item.directory, { recursive: true });
    config = withProject(config, { ...item, endpoint: config.endpoint }).config;
  }
  writeConfig(config);
  for (const item of connected) log(`✓ ${AGENT_SPECS.find((spec) => spec.agent === item.agent)?.label ?? item.agent} 已自动连接到默认工作区：${item.directory}`);
  return connected;
}

/** The signed-in clients that have no folder yet: each is connected to its default workspace, as the Windows tray does. */
export function defaultConnections(config, found, home = homedir()) {
  const used = new Set(Object.values(config?.projects ?? {}).map((project) => project.agent));
  return found.filter((item) => item.signedIn && !used.has(item.agent)).map((item) => ({ agent: item.agent, executable: item.executable, directory: defaultFolder(item.agent, config, home) }));
}

/**
 * After pairing: Link goes online at once (the computer shows as online and reports its clients, with no folder yet),
 * and a computer with no folders gets every signed-in client connected to its default workspace.
 */
async function connectAfterPairing(origin) {
  let config = readConfig() ?? {};
  config = { ...config, endpoint: origin, projects: config.projects ?? {} };
  const connected = [];
  if (!Object.keys(config.projects).length) {
    for (const item of defaultConnections(config, await discoverUnixAgents())) {
      mkdirSync(item.directory, { recursive: true });
      config = withProject(config, item).config;
      connected.push(item);
    }
  }
  writeConfig(config);
  for (const item of connected) say(`✓ ${AGENT_SPECS.find((spec) => spec.agent === item.agent)?.label ?? item.agent} 已连接到默认工作区：${item.directory}`);
  await applyService();
  return config;
}

async function setup(args) {
  say(`SuperAgent Link ${version()}（Linux）`);
  for (const line of doctorLines()) say(line);
  const previous = readConfig();
  const origin = serverOrigin(flag(args, 'server') ?? previous?.endpoint ?? await ask('Super Agent 的地址？', DEFAULT_SERVER));
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  await pair(origin);
  const config = await connectAfterPairing(origin);
  if (flag(args, 'folder') !== undefined) await folder(['add', flag(args, 'folder'), ...args]);
  say('');
  if (!Object.keys(readConfig()?.projects ?? {}).length) {
    say('这台电脑已经在线，但还没有已登录的本地客户端，数字员工暂时没法在这里干活：');
    for (const row of clientRows(await discoverUnixAgents(), npmCommand())) {
      say(`  · ${row.label}：${row.state === 'signed-out' ? `登录：${row.login}` : `安装：${row.install ?? '先安装 Node.js'}，再登录：${row.login}`}`);
    }
    say('装好并登录一个（推荐 Claude Code 或 Codex）后，再运行 superagent-link setup，或点托盘图标里的「本地客户端和工作文件夹」。');
    return;
  }
  say(`下一步：打开 ${config.endpoint}，在「我的控制台」里为这台电脑（${hostname()}）创建或绑定一位数字员工，然后在群里 @ 它派活。`);
  say('想看数字员工的屏幕：superagent-link view');
}

/** How often the running Link looks for a client that was just installed and signed in. */
const CLIENT_CHECK_MS = 30_000;

async function runLink() {
  if (!readConfig()?.endpoint) throw new Error('还没有设置。先运行：superagent-link setup');
  const early = (text) => say(`${new Date().toISOString()} ${text}`);
  // A client installed and signed in since the last start works in its default workspace right away.
  await connectSignedInClients(early).catch((error) => early(`没能检查本地客户端：${error.message}`));
  const config = readConfig();
  const env = { ...process.env, SUPERAGENT_LINK_DATA_DIR: dataDir(), SUPERAGENT_LINK_VERSION: version() };
  const log = (text) => say(`${new Date().toISOString()} ${text}`);
  let display = null;
  try {
    display = await startDisplay({ env, dataDir: dataDir(), log });
  } catch (error) {
    log(`虚拟屏幕没有启动：${error.message}`);
  }
  if (display) {
    env.DISPLAY = display.display;
    if (display.xauthority) env.XAUTHORITY = display.xauthority;
    writeFileSync(join(dataDir(), 'display.json'), JSON.stringify({ display: display.display, xauthority: display.xauthority, vnc: display.vnc, pid: process.pid }) + '\n', { mode: 0o600 });
    log(`员工的屏幕：${display.display}${display.vnc ? `，VNC 端口 ${display.vnc.port}（仅本机）` : ''}`);
  } else {
    log('没有虚拟屏幕（运行 superagent-link doctor 查看缺什么）：数字员工只用后台浏览器，不能操作桌面软件。');
  }
  // What the tray shows: kept in a file it reads, written as Link's own lines come in.
  const statusFile = join(dataDir(), 'status.json');
  let current = { state: 'starting', busy: 0, auth: null, mcp: null, signIn: null, at: Date.now(), pid: process.pid, version: version(), endpoint: config.endpoint };
  const save = () => {
    try { writeFileSync(statusFile + '.tmp', JSON.stringify(current) + '\n', { mode: 0o600 }); renameSync(statusFile + '.tmp', statusFile); } catch { /* the tray shows the service state instead */ }
  };
  save();
  let child = null;
  let stopping = false;
  let reload = false;
  const stop = () => { stopping = true; try { child?.kill('SIGTERM'); } catch { /* already gone */ } };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  // While Link runs, a client signed in from the tray or a terminal gets its default workspace within half a minute;
  // Link then starts again with it, so the new employee's computer is ready without anyone choosing a folder.
  let checking = false;
  const watch = setInterval(async () => {
    if (checking || stopping) return;
    checking = true;
    try {
      if ((await connectSignedInClients(log)).length && !stopping) { reload = true; try { child?.kill('SIGTERM'); } catch { /* gone */ } }
    } catch { /* checked again next time */ } finally { checking = false; }
  }, CLIENT_CHECK_MS);
  watch.unref?.();
  let code = 0;
  for (;;) {
    const settings = readConfig() ?? config;
    child = spawn(process.execPath, [join(HERE, 'start.mjs'), configPath()], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const lines = (stream) => createInterface({ input: stream }).on('line', (line) => {
      const next = applyLine(current, line);
      if (next !== current) { current = next; save(); }
      log(explain(line, settings) ?? line);
    });
    lines(child.stdout);
    lines(child.stderr);
    code = await new Promise((done) => child.once('close', (status) => done(status ?? 1)));
    if (!reload || stopping) break;
    reload = false;
    log('工作文件夹变了：Link 重新启动以使用它。');
  }
  clearInterval(watch);
  current = { ...current, state: current.state === 'revoked' ? 'revoked' : 'stopped', busy: 0, at: Date.now() };
  save();
  display?.stop();
  process.exitCode = code;
}

async function status() {
  const config = readConfig();
  say(`SuperAgent Link ${version()}`);
  if (!config) { say('还没有设置：运行 superagent-link setup'); return; }
  say(`服务器：${config.endpoint}`);
  say(`授权：${(await loadToken()) ? '已配对' : '未配对'}`);
  for (const [id, project] of Object.entries(config.projects ?? {})) say(`文件夹：${project.directory}（${project.agent}，项目 ${id}）`);
  let active = 'unknown';
  try { active = (await systemctl('is-active', SERVICE)).stdout.trim(); } catch (error) { active = String(error.stdout ?? '').trim() || '未安装'; }
  say(`服务：${active}`);
  await view(true);
}

async function view(brief = false) {
  let info = null;
  try { info = JSON.parse(readFileSync(join(dataDir(), 'display.json'), 'utf8')); } catch { /* not running yet */ }
  if (!info) { say('员工的屏幕还没有启动（Link 没在运行，或缺少 Xvfb）。'); return; }
  say(`员工的屏幕：${info.display}`);
  if (!info.vnc) { say('没有 VNC（sudo apt install -y x11vnc，然后 superagent-link service restart）。'); return; }
  let password = '';
  try { password = readFileSync(info.vnc.passwordFile, 'utf8').trim(); } catch { /* unreadable */ }
  say(`VNC：只在这台电脑本机的 ${info.vnc.port} 端口，密码 ${password || '（见 ' + info.vnc.passwordFile + '）'}`);
  if (brief) return;
  say('');
  say('从你自己的电脑看这块屏幕：');
  say(`  1. 在你的电脑上运行：ssh -L ${info.vnc.port}:localhost:${info.vnc.port} ${userInfo().username}@${hostname()}`);
  say(`  2. 用任意 VNC 客户端（RealVNC Viewer、TigerVNC、Remmina）连接 localhost:${info.vnc.port}，输入上面的密码。`);
  say('在这台 Ubuntu 上直接看：用 Remmina 连接 localhost:' + info.vnc.port + '。');
  say('关掉 VNC 窗口不影响数字员工：屏幕一直在。');
}

async function main(argv) {
  const [command = 'help', ...args] = argv;
  if (process.platform !== 'linux' && command !== 'help') throw new Error('superagent-link 命令行用于 Linux；Windows 请使用安装包。');
  if (command === 'setup') return setup(args);
  if (command === 'run') return runLink();
  if (command === 'status') return status();
  if (command === 'view') return view();
  if (command === 'doctor') { for (const line of doctorLines()) say(line); return undefined; }
  if (command === 'pair') {
    const previous = readConfig();
    const origin = serverOrigin(flag(args, 'server') ?? previous?.endpoint ?? DEFAULT_SERVER);
    await pair(origin, { again: args.includes('--again'), open: args.includes('--open') });
    await connectAfterPairing(origin);
    return undefined;
  }
  if (command === 'clients') {
    const rows = clientRows(await discoverUnixAgents(), npmCommand());
    if (args.includes('--json')) {
      const config = readConfig();
      const projects = Object.entries(config?.projects ?? {}).map(([id, project]) => ({ id, directory: project.directory, agent: project.agent }));
      for (const row of rows) row.defaultFolder = defaultFolder(row.agent, config);
      say(JSON.stringify({ clients: rows, folders: projects, path: shellPath() }));
    } else for (const row of rows) say(`${row.label}：${{ ready: '已登录', 'signed-out': `未登录（${row.login}）`, missing: `未安装（${row.install ?? '先安装 Node.js'}）` }[row.state]}`);
    return undefined;
  }
  if (command === 'folder') return folder(args);
  if (command === 'signout') {
    await systemctl('disable', '--now', SERVICE).catch(() => {});
    await clearToken();
    say('已注销：这台电脑不再连接你的账号，Link 已停止。');
    return undefined;
  }
  if (command === 'browser') {
    // The employees' browser, on this desktop, to sign in to websites with their profile.
    const child = spawn(process.execPath, [join(HERE, 'browser-mcp.mjs'), '--sign-in', ...(args[0] ? [args[0]] : [])], {
      env: { ...process.env, SUPERAGENT_LINK_DATA_DIR: dataDir() }, stdio: ['ignore', 'inherit', 'inherit'],
    });
    process.exitCode = await new Promise((done) => child.once('close', (status) => done(status ?? 1)));
    return undefined;
  }
  if (command === 'logs') { spawn('journalctl', ['--user', '-u', SERVICE, '-n', '100', '-f'], { stdio: 'inherit' }); return undefined; }
  if (command === 'service') {
    if (args[0] === 'install') return installService();
    if (args[0] === 'restart') return applyService();
    if (args[0] === 'uninstall') { await systemctl('disable', '--now', SERVICE).catch(() => {}); say('已停止，不再开机启动。'); return undefined; }
  }
  if (command === 'version' || command === '--version') { say(version()); return undefined; }
  say('用法：superagent-link setup | run | status | view | doctor | logs | service install|restart|uninstall');
  say('      superagent-link pair [--again] [--open] | clients [--json] | folder add [文件夹] | folder remove <文件夹> | browser | signout');
  return undefined;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
