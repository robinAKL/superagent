/**
 * How much of this computer's screen the employees may use: the person's own switch, kept on this computer.
 *
 *   off    no desktop tools at all: the employees work in files, commands and the background browser only
 *   apps   the programs' windows (the default, as before): list, open, look at, click and type in a window
 *   full   the screen itself as well: every monitor or just the main one, the mouse moved anywhere without
 *          clicking, one part of the picture enlarged (desktop_screens, desktop_move, "primary", "screen:2")
 *
 * The choice is one small file beside the pairing token (pair-store.mjs), read again before every action: turning it
 * off stops the employee's next click, in the middle of a task, without restarting Link. The environment can only
 * narrow it (SUPERAGENT_DESKTOP_DISABLED=1, or SUPERAGENT_DESKTOP_CONTROL=off|apps), never widen it past the file.
 *
 *   node desktop-control.mjs            show the current setting
 *   node desktop-control.mjs full       turn full screen control on
 *   node desktop-control.mjs apps       back to programs' windows only
 *   node desktop-control.mjs off        no desktop control
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenDir } from './pair-store.mjs';

export const CONTROL_MODES = ['off', 'apps', 'full'];
export const DEFAULT_CONTROL = 'apps';

export function controlFile(env = process.env, platform = process.platform) {
  return env.SUPERAGENT_DESKTOP_CONTROL_FILE || join(tokenDir(env, platform), 'desktop-control.json');
}

/** What the person chose in the file; the default when there is no file or it cannot be read. */
export function savedControl(env = process.env, platform = process.platform, read = readFileSync) {
  try {
    const mode = JSON.parse(String(read(controlFile(env, platform), 'utf8')))?.mode;
    return CONTROL_MODES.includes(mode) ? mode : DEFAULT_CONTROL;
  } catch {
    return DEFAULT_CONTROL;
  }
}

/** The setting in force now: the file, narrowed by the environment when that asks for less. */
export function desktopControl(env = process.env, platform = process.platform, read = readFileSync) {
  if (env.SUPERAGENT_DESKTOP_DISABLED === '1') return 'off';
  const saved = savedControl(env, platform, read);
  const asked = env.SUPERAGENT_DESKTOP_CONTROL;
  if (!CONTROL_MODES.includes(asked)) return saved;
  return CONTROL_MODES.indexOf(asked) < CONTROL_MODES.indexOf(saved) ? asked : saved;
}

export function setDesktopControl(mode, env = process.env, platform = process.platform) {
  if (!CONTROL_MODES.includes(mode)) throw new Error(`Choose one of: ${CONTROL_MODES.join(', ')}.`);
  const file = controlFile(env, platform);
  mkdirSync(dirname(file), { recursive: true });
  const draft = `${file}.${process.pid}.tmp`;
  writeFileSync(draft, JSON.stringify({ mode, changedAt: new Date().toISOString() }) + '\n');
  renameSync(draft, file);
  return mode;
}

const SAYS = {
  off: '已关闭：员工不能看屏幕，也不能动鼠标和键盘。 Off: employees cannot see the screen or use the mouse and keyboard.',
  apps: '只操作软件窗口（默认）：员工可以打开、查看、点击和输入各个程序的窗口。 Programs only (default).',
  full: '完全控制主屏幕：员工可以看整块屏幕或指定显示器，自由移动鼠标、点击、输入。 Full screen control.',
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const asked = process.argv[2];
  try {
    if (asked && asked !== 'status') setDesktopControl(asked);
    const saved = savedControl();
    const now = desktopControl();
    console.log(`desktop control: ${now}\n${SAYS[now]}`);
    if (now !== saved) console.log(`(the file says "${saved}"; this process's environment narrows it to "${now}")`);
    console.log(`file: ${controlFile()}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
