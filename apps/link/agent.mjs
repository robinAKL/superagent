import { spawn, spawnSync } from 'node:child_process';
import { realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { runCodexTurn } from './codex-app-server.mjs';
import { agentSpec, approvalArgs, commandLine, headlessArgs, modelArgs } from './agents.mjs';
import { browserProfile, findBrowser } from './browser-mcp.mjs';

import { AUTH_ERROR, failureReason } from './agent-errors.mjs';
import { CONTROL_MODES, desktopControl } from './desktop-control.mjs';
const RESULT_LIMIT = 60_000;
/** After the client exits, how long Link waits for its output pipes to close before it reports anyway. */
export const EXIT_GRACE_MS = 5_000;
/** After the client printed its final answer, how long it may take to exit before Link stops it. */
export const AFTER_ANSWER_MS = Number(process.env.SUPERAGENT_AFTER_ANSWER_MS) > 0 ? Number(process.env.SUPERAGENT_AFTER_ANSWER_MS) : 60_000;

export function projectDirectory(projects, projectId) {
  const project = projects.get(projectId);
  if (!project || !isAbsolute(project.directory)) throw new Error('Project directory is not allowlisted.');
  const directory = realpathSync(project.directory);
  if (!statSync(directory).isDirectory()) throw new Error('Configured project path is not a directory.');
  return { ...project, directory };
}

function spawnAgent(project, args) {
  const { command, argv, verbatim } = commandLine(project.executable, args);
  const env = { ...process.env };
  delete env.SUPERAGENT_WORKER_TOKEN;
  return spawn(command, argv, {
    cwd: project.directory, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsVerbatimArguments: verbatim,
    detached: process.platform !== 'win32', windowsHide: true,
  });
}

/** Claude Code takes these aliases for every account; each points at the newest model of its family. */
const CLAUDE_MODELS = [
  { id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'haiku', label: 'Haiku' },
];
const LISTED_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,79}$/;

/**
 * The models this computer's client offers its signed-in account: [{ id, label, isDefault? }], or null when it cannot
 * say. Codex lists them itself (App Server model/list), so the console offers only names the account can run.
 */
export function listModels(project, { timeoutMs = 20_000 } = {}) {
  if (project.agent === 'claude-code') return Promise.resolve(CLAUDE_MODELS);
  if (project.agent !== 'codex') return Promise.resolve(null);
  return new Promise((resolve) => {
    let child;
    try { child = spawnAgent(project, ['app-server']); } catch { resolve(null); return; }
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      terminateAgent(child);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    const write = (message) => { if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(message) + '\n'); };
    const models = [];
    child.stdin.on('error', () => {});
    child.stderr.resume();
    child.once('error', () => finish(null));
    child.once('exit', () => finish(models.length ? models : null));
    createInterface({ input: child.stdout }).on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message?.id === 1) {
        if (message.error) return finish(null);
        write({ method: 'initialized' });
        write({ id: 2, method: 'model/list', params: {} });
      } else if (message?.id === 2) {
        if (message.error) return finish(null);
        for (const entry of Array.isArray(message.result?.data) ? message.result.data : []) {
          const id = String(entry?.model ?? entry?.id ?? '');
          if (!LISTED_MODEL.test(id) || models.some((model) => model.id === id)) continue;
          const label = String(entry?.displayName ?? id).slice(0, 80);
          models.push({ id, label, ...(entry?.isDefault ? { isDefault: true } : {}) });
        }
        finish(models.length ? models.slice(0, 40) : null);
      } else if (message?.id !== undefined && typeof message.method === 'string') {
        write({ id: message.id, error: { code: -32601, message: 'Unsupported server request' } });
      }
    });
    write({ id: 1, method: 'initialize', params: { clientInfo: { name: 'superagent_link', title: 'Super Agent Link', version: '0.1.0' } } });
  });
}

function terminateAgent(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'taskkill.exe');
    const terminated = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    if (terminated.status !== 0) child.kill();
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

/** The model Codex is configured to use on this computer (config.toml), or null when it does not say. */
async function configuredModel(request) {
  try {
    // An App Server that does not know the request may not answer it at all: the conversation opens without it.
    const model = (await Promise.race([request('config/read', {}), new Promise((resolve) => { setTimeout(resolve, 3_000, null).unref?.(); })]))?.config?.model;
    return typeof model === 'string' && LISTED_MODEL.test(model) ? model : null;
  } catch { return null; }
}

export function launchCodexWithApprovals(project, prompt, session, notify, approve, { model = null } = {}) {
  const child = spawnAgent(project, ['app-server']);
  const controller = new AbortController();
  child.stderr.resume();
  child.stdin.on('error', () => {}); // App Server can exit with writes queued.
  const closed = new Promise((resolve) => {
    child.once('error', () => resolve({ failure: 'Codex App Server could not be started.' }));
    child.once('close', () => resolve({ failure: 'Codex App Server disconnected.' }));
  });
  const turn = runCodexTurn({
    input: child.stdin, output: child.stdout, cwd: project.directory, prompt, session, notify, approve, model, signal: controller.signal,
  });
  const completed = Promise.race([turn, closed]).finally(() => {
    controller.abort();
    terminateAgent(child);
  });
  return { completed, cancel: () => controller.abort() };
}

const PERMISSION_TOOL = join(dirname(fileURLToPath(import.meta.url)), 'permission-mcp.mjs');

/**
 * Claude Code's permission hook: a one-off MCP config with Link's permission tool, pointed at this task's loopback
 * approver. The config file holds no token, only the local address and the task's secret, and is removed afterwards.
 */
const BROWSER_TOOL = join(dirname(fileURLToPath(import.meta.url)), 'browser-mcp.mjs');

/**
 * The background browser (browser-mcp.mjs) as an MCP server for one project, or null on a computer without Chrome or
 * Edge. Everything it needs is passed explicitly: a client may start MCP servers with a trimmed environment.
 */
export function browserServer(project, env = process.env, find = findBrowser, { visible = false } = {}) {
  if (env.SUPERAGENT_BROWSER_DISABLED === '1') return null;
  const executable = find(env);
  if (!executable) return null;
  return {
    command: process.execPath,
    args: [BROWSER_TOOL],
    env: {
      SUPERAGENT_BROWSER: executable,
      SUPERAGENT_BROWSER_PROFILE: browserProfile(env),
      SUPERAGENT_BROWSER_OUT: project.directory,
      SUPERAGENT_BROWSER_VISIBLE: visible ? '1' : '0',
      // The person's sign-in window is opened by Link when the task ends, not from inside the client (browser-mcp.mjs).
      SUPERAGENT_BROWSER_SIGN_IN: 'link',
    },
  };
}

const DESKTOP_TOOL = join(dirname(fileURLToPath(import.meta.url)), 'desktop-mcp.mjs');

/**
 * Windows programs (desktop-mcp.mjs) as an MCP server for one project, or null off Windows. Its own UI Automation and
 * input, so it works without Codex's or Claude's desktop apps. The client may start it with a trimmed environment:
 * what it needs is passed explicitly.
 */
export function desktopServer(project, env = process.env, platform = process.platform) {
  // The person's switch on this computer (desktop-control.mjs): off means the employee is not given the tools at all.
  const control = desktopControl(env, platform);
  if (control === 'off') return null;
  const narrowed = CONTROL_MODES.includes(env.SUPERAGENT_DESKTOP_CONTROL) ? { SUPERAGENT_DESKTOP_CONTROL: env.SUPERAGENT_DESKTOP_CONTROL } : {};
  if (env.SUPERAGENT_DESKTOP_CONTROL_FILE) narrowed.SUPERAGENT_DESKTOP_CONTROL_FILE = env.SUPERAGENT_DESKTOP_CONTROL_FILE;
  if (platform === 'linux') {
    // Link's own virtual display (desktop-linux.mjs), or a display a person named: without one there is no screen.
    const display = env.SUPERAGENT_DISPLAY || env.DISPLAY;
    if (!display) return null;
    const passed = { DISPLAY: display };
    for (const key of ['XAUTHORITY', 'HOME', 'PATH', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'TMPDIR']) if (env[key]) passed[key] = env[key];
    return { command: process.execPath, args: [DESKTOP_TOOL], env: { ...passed, ...narrowed, SUPERAGENT_DESKTOP_OUT: project.directory } };
  }
  if (platform !== 'win32') return null;
  const passed = {};
  for (const key of ['SystemRoot', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'TEMP', 'TMP']) if (env[key]) passed[key] = env[key];
  return { command: process.execPath, args: [DESKTOP_TOOL], env: { ...passed, ...narrowed, SUPERAGENT_DESKTOP_OUT: project.directory } };
}

/** The same on Linux: no control names to read, so the employee works from pictures. */
const DESKTOP_HINT_LINUX = '（SuperAgent Link：这台电脑是 Linux。要操作电脑上的软件时（文件管理器、LibreOffice、终端、公司系统、安装程序等；网页仍用员工浏览器），用 superagent_desktop 桌面工具：'
  + 'desktop_windows 看开着哪些窗口，desktop_open 打开程序（用应用菜单里的名字，例如「Files」「LibreOffice Writer」，也可以是命令或路径），desktop_screenshot 看窗口画面（window 填 "screen" 看整个屏幕），'
  + 'desktop_click、desktop_type、desktop_key、desktop_scroll、desktop_drag 点击、打字、按键、滚动、拖动。这台电脑上读不到按钮和输入框的名字（desktop_read 没有内容），一律先截图，再用截图里的 x、y 去点；多用快捷键。'
  + '每做一步看返回的截图，确认结果对了再做下一步。这块屏幕是员工专用的虚拟屏幕，不受锁屏和远程桌面断开影响；交办人需要亲自操作时（例如扫码登录）会通过 VNC 连进同一块屏幕。'
  + '不要用 Codex 或其他客户端自带的 Computer Use / 屏幕控制。只操作任务需要的软件；付款、转账、删除、卸载这类改不回来的事，交办人没有在任务里明确要求就先回报问清楚。发消息、发邮件前核对对象和内容。）';

/** Said before the task when the employee has Windows programs to hand: how to use them, and what to ask first. */
const DESKTOP_HINT_WINDOWS = '（SuperAgent Link：要操作这台 Windows 电脑上的软件时（微信、Excel、Word、记事本、文件夹、公司系统、安装程序等；网页仍用员工浏览器），用 superagent_desktop 桌面工具：'
  + 'desktop_windows 看开着哪些窗口，desktop_open 打开程序（用开始菜单里的名字，例如「微信」「WeChat」「Excel」，也可以是程序路径），desktop_screenshot 看窗口画面，desktop_read 读窗口上的按钮、菜单和输入框，'
  + 'desktop_click、desktop_type、desktop_key、desktop_scroll、desktop_drag 点击、打字、按键、滚动、拖动；按钮有文字时按 name 点，没有就用截图里的 x、y。'
  + '读不到多少控件的软件（例如微信）就看截图操作，多用快捷键：例如微信里 ctrl+f 搜联系人，回车打开对话，再用 desktop_type 在输入框里打字，enter:true 发送。每做一步看返回的截图，确认结果对了再做下一步。'
  + '不要用 Codex 或其他客户端自带的 Computer Use / 屏幕控制，这台电脑上它可能连不上；桌面工具就是这台电脑上的屏幕控制。'
  + '只操作任务需要的软件；不要动 SuperAgent Link、Codex、Claude 自己的窗口，不要关掉别人没保存的内容。付款、转账、删除、卸载这类改不回来的事，交办人没有在任务里明确要求就先回报问清楚。发消息、发邮件前核对对象和内容。'
  + '屏幕锁定或远程桌面断开时桌面工具用不了，直接回报。）';

export const DESKTOP_HINT = process.platform === 'linux' ? DESKTOP_HINT_LINUX : DESKTOP_HINT_WINDOWS;

/** Added when the person turned full screen control on (desktop-control.mjs): the screen itself, not only windows. */
export const SCREEN_HINT = '（SuperAgent Link：这台电脑的主人打开了「完全控制主屏幕」。除了按窗口操作，你还可以直接操作整块屏幕：desktop_screens 看有几块屏幕和鼠标现在的位置；'
  + '各个桌面工具的 window 填 "primary" 是主屏幕，填 "screen:2" 是第二块屏幕，填 "screen" 是所有屏幕拼在一起；desktop_move 把鼠标移到某处但不点击（悬停出菜单、提示）；'
  + 'desktop_screenshot 的 zoom 可以放大画面的一部分看清小字（点击用的 x、y 仍以没放大的画面为准）；desktop_click 的 hold 可以按住 ctrl 或 shift 再点。截图里会画出鼠标指针。'
  + '任务点名某个程序时仍优先按窗口操作，更稳。这台电脑的主人可能正在用同一块屏幕：只做任务需要的操作，不要动与任务无关的窗口、文件和设置；'
  + '工具回报屏幕控制已关闭时，说明主人把它关了，立刻停手并如实回报，不要换别的办法操作屏幕。）';

/** What the employee is told about the desktop tools, for the setting in force on this computer. */
export function desktopHint(control = desktopControl(), platform = process.platform) {
  if (platform === 'linux') return DESKTOP_HINT_LINUX;
  return control === 'full' ? `${DESKTOP_HINT_WINDOWS}\n\n${SCREEN_HINT}` : DESKTOP_HINT_WINDOWS;
}

/** Said before the task, so the client reaches for the background browser rather than the screen. */
const BROWSER_USE = '（SuperAgent Link：要打开网页、查资料或填写网页表单时，请使用 superagent_browser 员工浏览器工具（browser_open、browser_read、browser_click、browser_type、browser_upload、browser_screenshot，以及确实需要本人登录时用的 browser_sign_in_window）。它不需要操作屏幕，电脑锁屏或远程桌面最小化时也能用。网页不要通过屏幕去点浏览器窗口，也不要控制用户自己打开的浏览器。'
  + '正文、评论这类富文本框在 browser_read 的 fields 里标为 type rich-text，用 browser_type 和它给的 selector 填（会替换框里原有内容，换行照写）；'
  + '只在鼠标移到图片或卡片上才出现的按钮（例如视频封面上的「编辑封面」「设置封面」）列在 hiddenControls 里，直接用 browser_click 按它的文字点；'
  + '做在网页组件内部、页面文字里看不到的按钮（例如小红书编辑页底部红色的「发布」）列在 widgetControls 里，同样按它的完整文字点（「发布」不会点到「发布笔记」）。'
  + '网页要上传本机文件时（发帖的视频、封面图片、表单附件）用 browser_upload，files 填项目文件夹里的路径（指挥室的文件先用 room_document_download 下载，例如 room-documents/video.mp4）：'
  + '不要去点开系统的文件选择窗口，也不要用 browser_type 往文件框里填路径，那样做不成。上传后读页面，等它显示上传完成再继续。'
  + '网页弹出浏览器对话框时（例如「Leave site? Changes you made may not be saved」「确定要离开此页吗」、提示框、确定/取消），工具会返回 dialog 并说明内容，这时页面上别的操作都做不了：先自己判断——还有没保存的修改就点「Cancel」留下，先保存（例如点页面的「Publish」「保存」）再继续；确实该离开就点「Leave」。用 browser_click 按按钮文字点。'
  + '每做完关键一步（保存、发布、上传）用 browser_read 或 browser_screenshot 确认页面显示成功了，再做下一步；拿不准时先截图看清楚。'
  + '浏览器工具超时、没有返回、或说页面没有响应时，不要干等，也不要让交办人去点：有 superagent_desktop 桌面工具时，员工浏览器就开在这台电脑的屏幕上，用 desktop_windows 找到它（标题里有 Chrome 或 Edge），desktop_screenshot 看清楚卡在什么上（例如「Leave site?」弹窗），自己判断后用 desktop_click 点掉（还有没保存的修改就点 Cancel），再接着用浏览器工具做。'
  + '做完后不要关闭浏览器：它会停在最后的页面，方便人查看，下一个任务也从这里接着做。只有交办人明确让你关闭时，才调用 browser_close。';

/**
 * The person works through the employee as if at the computer themselves, so the employee does every sign-in it can:
 * it clicks "Continue with Google", picks the account already signed in, types credentials it was given. Only a step
 * the page will not take from it goes to the person: Google, Microsoft and Apple may refuse a password typed in a
 * browser a program drives ("this browser may not be secure"), or want the person's phone. Then the plain sign-in
 * window opens for them; a refused page is not tried again and again (that locks the account).
 */
export const ACCOUNT_SIGN_IN = '网页要登录时你自己登录，就像交办人本人坐在这台电脑前操作一样，能点的、能填的都由你来做，不要先停下来问：'
  + '页面有「用 Google 登录 / Continue with Google」、微软或苹果账号登录这类按钮时直接点；如果跳到选择账号的页面，选任务要用的账号（没说明就选已经登录的那个），出现“继续”“允许”“授权”也照常点完，然后接着做任务。'
  + '页面要本人在手机上确认时（例如在 GitHub Mobile 里批准登录、在手机 App 里输入页面显示的数字、用手机扫码），这一页必须一直开着等对方：调用 browser_wait_for_person，message 写清楚要对方做什么，并带上页面显示的数字或代码；'
  + '返回 done:false 就用同样的 message 再调用，直到 done:true，然后接着做任务。等的时候绝对不要关浏览器、不要打开别的页面、不要调用 browser_sign_in_window，也不要结束任务：这一页一关，对方在手机上的确认就作废了。'
  + '浏览器工具的结果里出现 personSaid 时，那是交办人在你做事期间刚在对话里说的话：马上读，自己判断它和手头的事是什么关系——是补充、纠正或改主意（例如“用二维码登录”“超时了，刷新一下”），立刻照做；是另一件事，做完手头的再做。回报里说明你对这句话做了什么。'
  + '返回 changed:true 说明页面上的内容变了：读它返回的页面，登录成功了就接着做任务；页面写着请求超时、已过期或被拒绝（例如 Sign-in request timed out），就点页面上的重试按钮（例如「Retry GitHub Mobile」）重新发起，再调用 browser_wait_for_person，message 里说明已经重新发了一次请求、请对方再确认一次。'
  + '返回 gaveUp 时回报：“没有做成：<网站> 在等你用手机确认登录，我等了 10 分钟没有等到。页面还开着，方便时告诉我重试。”'
  + '只有下面这些你确实做不了的情况才交给人去窗口里做：页面明确拒绝（“此浏览器或应用可能不安全”“无法登录”），或要求通行密钥（passkey）、人机验证，而你完成不了。'
  + '遇到这种情况不要在同一个页面反复重试（会锁账号），也不要换别的浏览器：调用 browser_sign_in_window，url 填任务要登录的网站的登录页（例如 https://github.com/login），它会在这台电脑上弹出一个普通的浏览器窗口；之后本任务不要再用浏览器工具，直接回报：'
  + '“没有做成：<网站> 的登录卡在 <哪一步、页面怎么说>，这一步需要本人来做。我已在这台电脑上打开了登录窗口（<网址>），请在那个窗口里登录好（包括 <网站> 本身），然后关掉这个窗口，再告诉我重试。”'
  + '如果 browser_sign_in_window 没能打开窗口，就把“我已在这台电脑上打开了登录窗口”换成“请在这台电脑的 Link 托盘里点「员工浏览器（登录网站）」，或在网页「已连接的电脑」里点「打开员工浏览器」”。'
  + '被问到进展、而上次就是卡在这种登录上时，先再试一次登录（对方可能已经登录好了）；仍然卡住再调用 browser_sign_in_window 把窗口弹出来并回报，不要只让对方自己去点托盘。'
  + '如果工具说员工浏览器正开着人登录用的窗口，回报请对方登录好后关掉那个窗口再重试。';

/**
 * With the room's credential tools (room-docs-mcp.mjs): a sign-in is done with credentials a person seals for the
 * employee in the room, typed into the page by id so the value never passes through the model.
 */
export const BROWSER_SECRETS_HINT = BROWSER_USE + ACCOUNT_SIGN_IN
  + '登录要输入账号、密码、密钥或验证码时（Google、微软、苹果账号也一样；只指网页，git 代码仓库的登录见任务末尾的说明）：先用 room_secrets_list 看指挥室里有没有人已经发给你；没有就用 room_secret_request 向交办人要'
  + '（账号加密码用 kind login，验证码用 kind code，并在 note 里写明验证码发到了哪里），再反复调用 room_secret_wait 等对方在指挥室的密文框里填好。'
  + '拿到后用 browser_type 的 secretId 填进网页（账号用 field "username"）。交办人在对话里直接把账号密码告诉你的，也可以照着填。不要把密码、密钥或验证码写进对话、文件或回报。'
  + '等了很久仍没人填写时，回报：“没有做成：<网站> 需要登录，我已在指挥室请求<什么>，填写后告诉我重试。”）';

/** Without the room's credential tools: the employee signs in with what it has, and says what it lacks. */
export const BROWSER_HINT = BROWSER_USE + ACCOUNT_SIGN_IN
  + '登录要输入账号密码时（只指网页；git 代码仓库的登录见任务末尾的说明）：交办人在任务或对话里给了就照着填，不要把密码写进文件或回报；没有给就回报：“没有做成：<网站> 需要登录，我没有账号密码。请把账号密码发给我，或在这台电脑的 Link 托盘里点「员工浏览器（登录网站）」，或在网页「已连接的电脑」里点「打开员工浏览器」，登录好后关掉那个窗口，再告诉我重试。”）';

/**
 * Said with every task: signing in on a web page does nothing for git. A private repository needs Git itself signed in
 * on this computer, so the employee says how (GitHub CLI) instead of sending the person to the employee browser.
 */
export const GIT_HINT = '（SuperAgent Link：用 git 克隆、拉取或推送代码时，如果提示需要账号或没有权限（例如 could not read Username、Authentication failed、Repository not found、Permission denied），'
  + '先看这台电脑有没有 gh：有的话运行 gh auth status，已登录就运行 gh auth setup-git 后再试一次。指挥室里有人给过你 GitHub 令牌（token）时，用它登录：把令牌通过标准输入交给 gh auth login --with-token，再运行 gh auth setup-git 后重试。仍然不行时不要让人去员工浏览器登录（网页上的登录对 git 没有用），直接回报：'
  + '“没有做成：这台电脑的 Git 还没有登录 GitHub（或这个账号没有该仓库的权限）。请在这台电脑上打开 PowerShell 依次运行：winget install --id GitHub.cli，gh auth login（按提示在浏览器里授权），gh auth setup-git。'
  + '如果用的不是仓库主人的账号，先在 GitHub 上把这个账号加为仓库协作者。完成后告诉我重试。”）';

/** A task about a code repository: cloning, pulling, pushing, GitHub or GitLab. */
export function mentionsRepository(prompt) {
  return /\bgit\b|github|gitlab|bitbucket|\brepo(?:sitory)?\b|仓库|克隆|\bclone\b|\bpush\b|\bpull\b|拉取代码|推送代码/i.test(prompt);
}

/**
 * What the employee tells the person while a page waits for them (browser_wait_for_person's message), read from the
 * client's own account of its tool calls: Codex (an mcp_tool_call item) and Claude Code (a tool_use block). It goes
 * to the command room as the run's progress while the task is still running, so the person can act on their phone.
 */
export function personWaitMessage(item) {
  const calls = [];
  if (item?.item?.type === 'mcp_tool_call') calls.push({ name: item.item.tool, input: item.item.arguments });
  for (const block of Array.isArray(item?.message?.content) ? item.message.content : []) {
    if (block?.type === 'tool_use') calls.push({ name: block.name, input: block.input });
  }
  for (const call of calls) {
    if (typeof call.name !== 'string' || !call.name.endsWith('browser_wait_for_person')) continue;
    let input = call.input;
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = null; } }
    const said = typeof input?.message === 'string' ? input.message.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
    return said ? `${PERSON_WAIT_PREFIX}${said}` : PERSON_WAIT_DEFAULT;
  }
  return null;
}
export const PERSON_WAIT_PREFIX = '需要你本人操作：';
export const PERSON_WAIT_DEFAULT = '需要你本人操作：网页在等你用手机确认登录。页面开着，确认后我会接着做。';

/** Codex takes MCP servers as -c overrides; JSON strings are valid TOML basic strings. */
export function codexMcpArgs(name, server) {
  if (!server) return [];
  const env = Object.entries(server.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ');
  return [
    '-c', `mcp_servers.${name}.command=${JSON.stringify(server.command)}`,
    '-c', `mcp_servers.${name}.args=[${server.args.map((arg) => JSON.stringify(arg)).join(', ')}]`,
    '-c', `mcp_servers.${name}.env={ ${env} }`,
  ];
}

export function codexBrowserArgs(server) {
  return codexMcpArgs('superagent_browser', server);
}

const ROOM_TOOL = join(dirname(fileURLToPath(import.meta.url)), 'room-docs-mcp.mjs');

/** Said before the task, so the client knows the room's shared documents are there for it. */
export const ROOM_DOCS_HINT = '（SuperAgent Link：指挥室里共享的文档可以用 superagent_room 工具访问：room_documents_list 列出文档，room_document_read 读取文本内容，'
  + 'room_document_download 下载到项目文件夹，room_document_upload 把项目文件夹里的文件上传到指挥室。任务提到附件、资料或文档时先列出并读取；'
  + '任务里列出的附件就是交办人发来的文件。交付文件（报告、表格等）请上传到指挥室，它会出现在指挥室对话里，并在回报里写明文件名。'
  + '需要背景资料时，用 knowledge_search 查你能看的知识库（你负责人的个人知识、本群知识、公司知识），用 knowledge_read 读全文。'
  + '需要账号密码、API 密钥或验证码时，用 room_secrets_list 查交办人加密发给你的，没有就用 room_secret_request 请求、room_secret_wait 等待；'
  + '命令行要用时才用 room_secret_read 读取，用完不要留在文件里，也不要写进回报。'
  + '如果上面说这是对话而不是任务，而对方明确要你动手做事，先用 room_task_open 登记任务（title、done_when）再做。）';

/**
 * The room-documents MCP server (room-docs-mcp.mjs) for one task, given the loopback bridge Link opened for it. The
 * address and secret go in a private temporary file, not the command line; `cleanup` removes it.
 */
export function roomDocsServer(project, bridge) {
  if (!bridge) return null;
  const file = join(tmpdir(), `superagent-link-room-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ url: bridge.url, secret: bridge.secret }), { mode: 0o600 });
  return {
    server: { command: process.execPath, args: [ROOM_TOOL], env: { SUPERAGENT_ROOM_DOCS_FILE: file, SUPERAGENT_ROOM_DOCS_DIR: project.directory } },
    cleanup: () => { try { rmSync(file, { force: true }); } catch { /* temp file */ } },
  };
}

/** Claude Code's MCP servers for one run: the background browser, the room's documents, and the permission tool when the room approves. */
function mcpArgs(approver, browser, room = null, desktop = null) {
  const servers = {};
  if (room) servers.superagent_room = room;
  if (desktop) servers.superagent_desktop = desktop;
  if (approver) {
    servers.superagent_link = {
      command: process.execPath, args: [PERMISSION_TOOL],
      env: { SUPERAGENT_APPROVER_URL: approver.url, SUPERAGENT_APPROVER_SECRET: approver.secret },
    };
  }
  if (browser) servers.superagent_browser = browser;
  if (!Object.keys(servers).length) return { args: [], cleanup: () => {} };
  const file = join(tmpdir(), `superagent-link-mcp-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
  return {
    args: ['--mcp-config', file, ...(approver ? ['--permission-prompt-tool', 'mcp__superagent_link__approve'] : [])],
    cleanup: () => { try { rmSync(file, { force: true }); } catch { /* temp file */ } },
  };
}

/**
 * One headless run of the project's client. Claude Code asks the room through `approver`; Codex and the other clients
 * (agents.mjs) get the employee's authorisation `mode` as their own sandbox or approval setting.
 */
export function launchAgent(project, prompt, session, notify, approver = null, { mode = 'standard', model = null, visible = false, browser = browserServer(project, process.env, findBrowser, { visible }), roomDocs = null, desktop = desktopServer(project) } = {}) {
  const codex = project.agent === 'codex';
  const claude = project.agent === 'claude-code';
  // Claude Code and Codex get the background browser; the hint makes them use it instead of the screen.
  const withBrowser = Boolean(browser) && (codex || claude);
  const aboutRepository = mentionsRepository(prompt); // the task as sent, before Link's own hints
  // ... and the command room's shared documents and sealed credentials, through Link's loopback bridge for this task.
  const room = codex || claude ? roomDocsServer(project, roomDocs) : null;
  // The browser types sealed credentials by id: it reads them through the same bridge.
  if (withBrowser && room) browser = { ...browser, env: { ...browser.env, SUPERAGENT_ROOM_DOCS_FILE: room.server.env.SUPERAGENT_ROOM_DOCS_FILE } };
  // ... and Windows programs, with Link's own desktop control (what the person says meanwhile comes the same way).
  const withDesktop = Boolean(desktop) && (codex || claude);
  if (withDesktop && room) desktop = { ...desktop, env: { ...desktop.env, SUPERAGENT_ROOM_DOCS_FILE: room.server.env.SUPERAGENT_ROOM_DOCS_FILE } };
  if (withDesktop) prompt = `${desktopHint()}\n\n${prompt}`;
  if (withBrowser) prompt = `${room ? BROWSER_SECRETS_HINT : BROWSER_HINT}\n\n${prompt}`;
  if (room) prompt = `${prompt}\n\n${ROOM_DOCS_HINT}`;
  // ... and, for work on code repositories, how to report one Git cannot reach, which no web sign-in fixes.
  if ((codex || claude) && aboutRepository) prompt = `${prompt}\n\n${GIT_HINT}`;
  const permissions = claude ? mcpArgs(approver, withBrowser ? browser : null, room?.server ?? null, withDesktop ? desktop : null) : { args: [], cleanup: () => {} };
  const spec = agentSpec(project.agent);
  // An employee's folder is often plain business files, not a git repository: Codex refuses to run there unless told
  // not to check ("Not inside a trusted directory and --skip-git-repo-check was not specified").
  const args = codex
    ? ['exec', '--json', '--skip-git-repo-check', ...approvalArgs('codex', mode), ...modelArgs('codex', model), ...codexBrowserArgs(withBrowser ? browser : null),
      ...codexMcpArgs('superagent_room', room?.server ?? null), ...codexMcpArgs('superagent_desktop', withDesktop ? desktop : null), ...(session ? ['resume', session] : []), '-']
    : claude
      ? ['--print', '--output-format', 'stream-json', '--verbose', ...modelArgs('claude-code', model), ...permissions.args, ...(session ? ['--resume', session] : [])]
      : headlessArgs(project.agent, { session, mode, prompt, model });
  if (!args) { room?.cleanup(); throw new Error('Unknown local agent.'); }
  const promptOnStdin = !spec?.promptArg;
  const child = spawnAgent(project, args);
  if (room) { child.once('close', room.cleanup); child.once('error', room.cleanup); }
  let result = '';
  let streamed = '';
  let plain = '';
  let errorText = '';
  let cancelled = false;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    let item;
    try { item = JSON.parse(line); } catch { item = null; }
    if (!item || typeof item !== 'object') {
      // A client without JSON output (GitHub Copilot CLI with -s) prints only its answer.
      if (!promptOnStdin) plain = (plain + line + '\n').slice(-RESULT_LIMIT);
      return;
    }
    if (item.type === 'thread.started' || item.type === 'init'
      || (item.type === 'system' && (item.subtype === 'init' || item.subtype === 'session_start'))) {
      const id = item.thread_id ?? item.session_id;
      if (typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id)) notify({ session: id });
      // The tools this agent has here, MCP tools included ("mcp__vera-crm__approve_order"): reported to the room.
      if (Array.isArray(item.tools)) notify({ tools: item.tools.filter((tool) => typeof tool === 'string') });
    }
    if (item.type === 'item.completed' && item.item?.type === 'agent_message' && typeof item.item.text === 'string') {
      result = item.item.text.slice(0, RESULT_LIMIT);
      notify({ progress: 'Agent returned a response.' });
    }
    // Gemini CLI streams the answer as assistant messages (whole or in deltas) and ends with a result without text.
    if (item.type === 'message' && item.role === 'assistant' && typeof item.content === 'string') {
      streamed = (item.delta ? streamed + item.content : item.content).slice(-RESULT_LIMIT);
      notify({ progress: 'Agent is processing the task.' });
    }
    if (item.type === 'tool_use' || item.type === 'tool_call') notify({ progress: 'Agent is processing the task.' });
    if (item.type === 'result') {
      const failed = item.is_error || item.status === 'error' || (item.error && typeof item.result !== 'string');
      if (failed) errorText = String(item.error?.message ?? item.error ?? item.result ?? item.subtype ?? '').slice(0, 8_000);
      else if (typeof item.result === 'string' && item.result) result = item.result.slice(0, RESULT_LIMIT);
      else if (typeof item.response === 'string' && item.response) result = item.response.slice(0, RESULT_LIMIT);
      else if (streamed) result = streamed;
    }
    if (item.type === 'error' || item.type === 'turn.failed') {
      errorText = String(item.message ?? item.error?.message ?? '').slice(0, 8_000);
    }
    // The client's own "done" (Codex ends a turn, Claude Code / Gemini print the result): from here the run is over
    // even if the process is slow to go away.
    if (item.type === 'turn.completed' || item.type === 'turn.failed' || item.type === 'result') answered();
    if (item.type === 'item.started' || item.type === 'assistant') notify({ progress: 'Agent is processing the task.' });
    // The page is waiting for the person: say so in the room now, not in a report after the task.
    const waiting = personWaitMessage(item);
    if (waiting) notify({ progress: waiting });
  });
  child.stderr.on('data', (chunk) => { errorText = (errorText + String(chunk)).slice(-8_000); });
  child.stdin.on('error', () => {}); // Early CLI exit can close the pipe before the prompt is written.
  child.stdin.end(promptOnStdin ? prompt : '');
  let settle = () => {};
  const completed = new Promise((resolve) => {
    let settled = false;
    settle = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(lingering);
      permissions.cleanup();
      room?.cleanup();
      if (!result && code === 0) result = (streamed || plain.trim()).slice(0, RESULT_LIMIT);
      // The CLI's exit code goes into Link's run log (null when it was stopped by a signal).
      const exitCode = Number.isInteger(code) ? code : null;
      if (cancelled) resolve({ cancelled: true, exitCode });
      // Stopped by Link after its final answer (see answered()): the answer stands.
      else if ((code === 0 || stoppedAfterAnswer) && result) resolve({ result, exitCode, ...(stoppedAfterAnswer ? { stoppedAfterAnswer: true } : {}) });
      else if (AUTH_ERROR.test(errorText)) resolve({ authentication: project.agent + ' requires sign-in.', exitCode });
      else {
        const reason = failureReason(errorText);
        resolve({ failure: 'Agent CLI did not return a completed result.' + (reason ? ' ' + reason : ''), exitCode, ...(SESSION_GONE.test(errorText) ? { sessionGone: true } : {}) });
      }
    };
    child.once('error', () => { if (!settled) { settled = true; clearTimeout(lingering); permissions.cleanup(); resolve({ failure: 'Agent CLI could not be started.' }); } });
    child.once('close', (code) => settle(code));
    // 'close' waits until every process holding the client's output has let go. A helper it started (an MCP server,
    // a browser kept open) can hold it long after the client itself ended: the run ends when the client does.
    child.once('exit', (code) => {
      const grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(code);
      }, EXIT_GRACE_MS);
      grace.unref?.();
    });
  });
  // The client printed its final answer but does not exit: after a while Link stops it and reports the answer.
  let lingering;
  let stoppedAfterAnswer = false;
  function answered() {
    if (lingering || cancelled) return;
    lingering = setTimeout(() => {
      if (child.exitCode !== null || cancelled) return;
      stoppedAfterAnswer = true;
      terminateAgent(child);
    }, AFTER_ANSWER_MS);
    lingering.unref?.();
  }
  function cancel() {
    if (cancelled || !child.pid || child.exitCode !== null) return;
    cancelled = true;
    terminateAgent(child);
  }
  return { cancel, completed };
}

/** The client said the conversation it was told to go on with is not on this computer (its folder or history changed). */
// 'already has an active writer': another Codex process still holds the conversation (one left running by an earlier
// Link, or the desktop app). It cannot be resumed here, so like a lost one it starts again in a new session.
export const SESSION_GONE = /no conversation found|session[^\n]{0,60}not found|thread[^\n]{0,60}not found|no rollout found|already has an active writer/i;
const THREAD_BUSY = /already has an active writer/i;

/**
 * Claude Code kept running for one conversation (a group, or a one-to-one chat): what is said there next is written
 * to the same process, which already has its tools loaded and the conversation in mind, instead of starting the
 * client again for every message. `send` gives it one message and resolves with that turn's outcome, in the shape
 * launchAgent's `completed` has; one turn at a time. `cancel` on a turn, and `close`, end the process: the
 * conversation is on disk under its session id, and the next launch resumes it.
 * Returns null for a client that has no such mode (they are started once per message, see launchAgent).
 */
export function launchLiveAgent(project, session, approver = null, { mode = 'standard', model = null, visible = false, browser = browserServer(project, process.env, findBrowser, { visible }), roomDocs = null, desktop = desktopServer(project) } = {}) {
  if (project.agent === 'codex') return launchLiveCodex(project, session, { mode, model, browser, roomDocs, desktop });
  if (project.agent !== 'claude-code') return null;
  const room = roomDocsServer(project, roomDocs);
  if (browser && room) browser = { ...browser, env: { ...browser.env, SUPERAGENT_ROOM_DOCS_FILE: room.server.env.SUPERAGENT_ROOM_DOCS_FILE } };
  if (desktop && room) desktop = { ...desktop, env: { ...desktop.env, SUPERAGENT_ROOM_DOCS_FILE: room.server.env.SUPERAGENT_ROOM_DOCS_FILE } };
  const permissions = mcpArgs(approver, browser || null, room?.server ?? null, desktop || null);
  const child = spawnAgent(project, ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    ...modelArgs('claude-code', model), ...permissions.args, ...(session ? ['--resume', session] : [])]);
  let alive = true;
  let exited = false;
  let turn = null;
  let errorText = '';
  const end = (outcome) => {
    const ended = turn;
    turn = null;
    ended?.resolve(outcome);
  };
  const gone = (code) => {
    if (exited) return;
    exited = true;
    alive = false;
    permissions.cleanup();
    room?.cleanup();
    const exitCode = Number.isInteger(code) ? code : null;
    if (turn?.cancelled) end({ cancelled: true, exitCode });
    else if (AUTH_ERROR.test(errorText)) end({ authentication: project.agent + ' requires sign-in.', exitCode });
    else {
      const reason = failureReason(errorText);
      end({ failure: 'Agent CLI did not return a completed result.' + (reason ? ' ' + reason : ''), exitCode, ...(SESSION_GONE.test(errorText) ? { sessionGone: true } : {}) });
    }
  };
  createInterface({ input: child.stdout }).on('line', (line) => {
    let item;
    try { item = JSON.parse(line); } catch { return; }
    if (!item || typeof item !== 'object' || !turn) return;
    if (item.type === 'system' && (item.subtype === 'init' || item.subtype === 'session_start')) {
      if (typeof item.session_id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(item.session_id)) turn.notify({ session: item.session_id });
      if (Array.isArray(item.tools)) turn.notify({ tools: item.tools.filter((tool) => typeof tool === 'string') });
    }
    if (item.type === 'assistant') turn.notify({ progress: 'Agent is processing the task.' });
    const waiting = personWaitMessage(item);
    if (waiting) turn.notify({ progress: waiting });
    if (item.type !== 'result') return;
    // The turn is over and the process stays: the next message in this conversation goes to it.
    const failed = item.is_error || (item.error && typeof item.result !== 'string');
    const text = failed ? String(item.error?.message ?? item.error ?? item.result ?? item.subtype ?? '').slice(0, 8_000) : '';
    if (!failed && typeof item.result === 'string' && item.result) end({ result: item.result.slice(0, RESULT_LIMIT), exitCode: null });
    else if (AUTH_ERROR.test(text)) end({ authentication: project.agent + ' requires sign-in.', exitCode: null });
    else {
      const reason = failureReason(text);
      end({ failure: 'Agent CLI did not return a completed result.' + (reason ? ' ' + reason : ''), exitCode: null });
    }
  });
  child.stderr.on('data', (chunk) => { errorText = (errorText + String(chunk)).slice(-8_000); });
  child.stdin.on('error', () => {}); // The client can exit with a message still being written.
  child.once('error', () => gone(null));
  child.once('exit', (code) => gone(code));
  return {
    get alive() { return alive; },
    send(prompt, notify) {
      if (!alive || turn) return { completed: Promise.resolve({ failure: 'Agent CLI could not be started.' }), cancel() {} };
      const aboutRepository = mentionsRepository(prompt); // the message as sent, before Link's own hints
      if (desktop) prompt = `${desktopHint()}\n\n${prompt}`;
      if (browser) prompt = `${room ? BROWSER_SECRETS_HINT : BROWSER_HINT}\n\n${prompt}`;
      if (room) prompt = `${prompt}\n\n${ROOM_DOCS_HINT}`;
      if (aboutRepository) prompt = `${prompt}\n\n${GIT_HINT}`;
      const mine = { notify, cancelled: false, resolve: null };
      const completed = new Promise((resolve) => { mine.resolve = resolve; });
      turn = mine;
      child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n');
      return {
        completed,
        // Stopping a turn stops the client: the conversation resumes from disk with the next message.
        cancel() {
          if (turn !== mine) return;
          mine.cancelled = true;
          alive = false;
          terminateAgent(child);
        },
      };
    },
    close() {
      if (child.exitCode !== null) return;
      alive = false;
      terminateAgent(child);
    },
  };
}

/** How long Codex App Server may take to start and open the conversation before Link starts Codex the usual way. */
export const LIVE_START_MS = Number(process.env.SUPERAGENT_LIVE_START_MS) > 0 ? Number(process.env.SUPERAGENT_LIVE_START_MS) : 45_000;

/**
 * Codex kept running for one conversation, through its App Server: one thread, and a turn for each message. The
 * employee's authorisation is the thread's sandbox, as it is for `codex exec`; nothing is asked (a request for
 * approval is declined). An App Server that does not start or does not know the protocol ends the first turn with
 * `liveUnavailable`, and Link starts Codex once per message as before.
 */
/** How long a conversation still held by a client that is closing is waited for; tests shorten it. */
const threadBusyWaitMs = () => (process.env.SUPERAGENT_THREAD_BUSY_WAIT_MS ? Number(process.env.SUPERAGENT_THREAD_BUSY_WAIT_MS) : 3_000);

function launchLiveCodex(project, session, { mode = 'standard', model = null, browser = null, roomDocs = null, desktop = null } = {}) {
  const room = roomDocsServer(project, roomDocs);
  if (browser && room) browser = { ...browser, env: { ...browser.env, SUPERAGENT_ROOM_DOCS_FILE: room.server.env.SUPERAGENT_ROOM_DOCS_FILE } };
  if (desktop && room) desktop = { ...desktop, env: { ...desktop.env, SUPERAGENT_ROOM_DOCS_FILE: room.server.env.SUPERAGENT_ROOM_DOCS_FILE } };
  const child = spawnAgent(project, ['app-server', ...modelArgs('codex', model), ...codexBrowserArgs(browser || null), ...codexMcpArgs('superagent_room', room?.server ?? null),
    ...codexMcpArgs('superagent_desktop', desktop || null)]);
  let alive = true;
  let exited = false;
  let opened = false;
  let turn = null;
  let threadId = null;
  let errorText = '';
  let sequence = 0;
  const requests = new Map();
  const write = (message) => {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(message) + '\n');
  };
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    requests.set(id, { resolve, reject });
    write({ id, method, params });
  });
  const end = (outcome) => {
    const ended = turn;
    turn = null;
    ended?.resolve(outcome);
  };
  const failed = (text) => {
    if (AUTH_ERROR.test(text)) return { authentication: 'codex requires sign-in.', exitCode: null };
    const reason = failureReason(text);
    return {
      failure: 'Agent CLI did not return a completed result.' + (reason ? ' ' + reason : ''), exitCode: null,
      ...(SESSION_GONE.test(text) ? { sessionGone: true } : !opened ? { liveUnavailable: true } : {}),
    };
  };
  const stop = () => {
    alive = false;
    terminateAgent(child);
  };
  const gone = () => {
    if (exited) return;
    exited = true;
    alive = false;
    room?.cleanup();
    for (const waiting of requests.values()) waiting.reject(new Error(errorText || 'Codex App Server ended.'));
    requests.clear();
    if (turn?.cancelled) end({ cancelled: true, exitCode: null });
    else end(failed(errorText));
  };
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined) {
      if (typeof message.method === 'string') {
        // The thread asks nobody (approvalPolicy never): anything that still asks is declined, not left waiting.
        if (/requestApproval$/.test(message.method)) write({ id: message.id, result: { decision: 'decline' } });
        else write({ id: message.id, error: { code: -32601, message: 'Unsupported server request' } });
        return;
      }
      const waiting = requests.get(message.id);
      requests.delete(message.id);
      if (message.error) waiting?.reject(new Error(String(message.error.message ?? 'Codex App Server refused the request.')));
      else waiting?.resolve(message.result);
      return;
    }
    const params = message.params ?? {};
    if (!turn || params.threadId !== threadId) return;
    const item = params.item;
    if (message.method === 'turn/started') turn.id ??= params.turn?.id;
    if (message.method === 'error') turn.error = String(params.error?.message ?? '');
    if (message.method === 'item/started') {
      turn.notify({ progress: 'Agent is processing the task.' });
      // The page is waiting for the person: said in the room now (see personWaitMessage).
      const waiting = item?.type === 'mcpToolCall' ? personWaitMessage({ item: { type: 'mcp_tool_call', tool: item.tool, arguments: item.arguments } }) : null;
      if (waiting) turn.notify({ progress: waiting });
    }
    if (message.method === 'item/completed' && item?.type === 'agentMessage' && typeof item.text === 'string') {
      turn.answer = item.text.slice(0, RESULT_LIMIT);
    }
    if (message.method === 'turn/completed' && (!turn.id || params.turn?.id === turn.id)) {
      // The turn is over and the App Server stays: the next message in this conversation is its next turn.
      if (params.turn?.status === 'completed' && turn.answer) end({ result: turn.answer, exitCode: null });
      else end(failed(String(params.turn?.error?.message ?? turn.error ?? '')));
    }
  });
  child.stderr.on('data', (chunk) => { errorText = (errorText + String(chunk)).slice(-8_000); });
  child.stdin.on('error', () => {}); // App Server can exit with writes queued.
  child.once('error', gone);
  child.once('exit', gone);
  const sandbox = mode === 'full' ? 'danger-full-access' : mode === 'strict' ? 'read-only' : 'workspace-write';
  const ready = (async () => {
    await request('initialize', { clientInfo: { name: 'superagent_link', title: 'Super Agent Link', version: '0.1.0' } });
    write({ method: 'initialized' });
    // A conversation keeps the model of its last turn whatever the client is started with, so the chosen model is
    // named on the thread itself; with none chosen, a resumed one goes back to the client's configured default.
    const chosen = model ?? (session ? await configuredModel(request) : null);
    const settings = { cwd: project.directory, approvalPolicy: 'never', sandbox, ...(chosen ? { model: chosen } : {}) };
    const resume = () => request('thread/resume', { threadId: session, excludeTurns: true, ...settings });
    // The client Link just closed for this conversation may need a moment to let go of it: asked once more.
    const thread = session
      ? await resume().catch(async (error) => {
        if (!THREAD_BUSY.test(String(error?.message ?? ''))) throw error;
        await new Promise((resolve) => { setTimeout(resolve, threadBusyWaitMs()); });
        return resume();
      })
      : await request('thread/start', settings);
    threadId = thread.thread.id;
    opened = true;
  })();
  ready.catch(() => {});
  const late = setTimeout(() => {
    if (opened || exited) return;
    errorText ||= 'Codex App Server did not start in time.';
    stop();
  }, LIVE_START_MS);
  late.unref?.();
  return {
    get alive() { return alive; },
    send(prompt, notify) {
      if (!alive || turn) return { completed: Promise.resolve({ failure: 'Agent CLI could not be started.' }), cancel() {} };
      const aboutRepository = mentionsRepository(prompt); // the message as sent, before Link's own hints
      if (desktop) prompt = `${desktopHint()}\n\n${prompt}`;
      if (browser) prompt = `${room ? BROWSER_SECRETS_HINT : BROWSER_HINT}\n\n${prompt}`;
      if (room) prompt = `${prompt}\n\n${ROOM_DOCS_HINT}`;
      if (aboutRepository) prompt = `${prompt}\n\n${GIT_HINT}`;
      const mine = { notify, cancelled: false, resolve: null, id: null, answer: '', error: '' };
      const completed = new Promise((resolve) => { mine.resolve = resolve; });
      turn = mine;
      ready.then(async () => {
        notify({ session: threadId });
        const started = await request('turn/start', { threadId, input: [{ type: 'text', text: prompt }] });
        mine.id ??= started?.turn?.id ?? null;
      }).catch((error) => {
        if (turn !== mine || mine.cancelled) return;
        // The conversation could not be opened, or the turn could not be started: this client is of no more use.
        end(failed(String(error?.message ?? '')));
        stop();
      });
      return {
        completed,
        cancel() {
          if (turn !== mine) return;
          mine.cancelled = true;
          stop();
        },
      };
    },
    close() {
      clearTimeout(late);
      if (child.exitCode !== null) return;
      stop();
    },
  };
}
