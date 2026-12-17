# Super Agent Link

On Windows, Link opens the workspace in the browser on first run. The person using the computer signs in with
their own account and chooses **Allow**; no administrator is needed at that computer. The computer then belongs
to that member: they see and can revoke only computers they paired, and can bind only digital employees they own.
Administrators see and manage every computer. Then open **Local clients / 本地客户端** in the tray menu. Each supported
client gets the same three steps: **安装并登录** (Link runs the official installer), **登录** (Link opens that client's
own sign-in and continues once it reports a signed-in account), and **选择项目文件夹**, which connects the client to
the command room. Several clients can be connected at once.

| Client | Install (Windows, run by Link) | Sign-in | Headless run | Approvals |
| --- | --- | --- | --- | --- |
| Claude Code (`claude-code`) | `irm https://claude.ai/install.ps1 \| iex` | `claude auth login` | `--print --output-format stream-json` | each request through the command room |
| Codex (`codex`) | `irm https://chatgpt.com/codex/install.ps1 \| iex` | `codex login` | `exec --json` (or App Server) | Codex config, or the room with `"approvals": "room"` |
| Cursor CLI (`cursor`) | `irm 'https://cursor.com/install?win32=true' \| iex` | `agent login` (`agent status`) | `--print --output-format stream-json --trust` | employee mode: `full` adds `--force` |
| GitHub Copilot CLI (`copilot`) | `npm install -g @github/copilot` | `copilot login` | `-p <prompt> -s --no-ask-user` (text) | `standard` `--allow-tool=write`, `full` `--allow-all-tools` |
| Gemini CLI (`gemini`) | `npm install -g @google/gemini-cli` | `gemini` → Sign in with Google | `--output-format stream-json` | `--approval-mode` default / auto_edit / yolo |
| Qwen Code (`qwen`) | `npm install -g @qwen-code/qwen-code` | `qwen` → `/auth` | `--output-format stream-json` | `--approval-mode` default / auto-edit / yolo |

The npm installs get Node.js LTS from winget first when npm is missing. Gemini CLI, Qwen Code and Copilot have no
sign-in status command; Link reads their own credential files (`~/.gemini/oauth_creds.json`, `~/.qwen/oauth_creds.json`,
`~/.copilot/config.json`) or a token in the environment. For Cursor, Copilot, Gemini and Qwen the employee's
authorisation mode (strict / standard / full) becomes the client's own approval setting; their requests are not
forwarded to the command room one by one. The executable stays on the computer. Link reports each project's folder
(its full path, from 0.1.21) and agent type to the workspace.

**The folder is chosen only on the computer.** In **Local clients / 本地客户端** each connected folder is listed with its
full path and two buttons: **更换** picks a new folder for that same project, so the employee bound to it keeps its
binding and works in the new folder from the next task; **移除** takes the folder off this computer (its files stay, and an
employee bound to it shows "Project unavailable" until bound again). **添加另一个文件夹** adds a separate project for another
employee. The web shows the full path read-only; its folder button only opens this window on the computer. Picking the
user folder itself (for example `C:\Users\name`) asks first: under the standard authorisation Codex's sandbox cannot
read that folder and tasks fail with "Access denied", so a dedicated folder is the recommended choice.

In **Admin settings → Linked computers**, bind the project to a digital employee. If there is one available
employee and one project, both are selected automatically. In the Command room, mention that employee to assign
work. The employee card shows whether the binding is ready, the device is offline, or sign-in is required.

### Linux (Ubuntu / Debian)

There is no tray on Linux: Link is installed and set up from a terminal, and runs as a systemd user service.

```sh
curl -fsSL https://github.com/robinAKL/superagent/releases/download/link-latest/install.sh | bash
superagent-link setup
```

The installer puts Link in `~/.local/share/superagent-link` (with its own Node.js 22 when the computer has none), the
`superagent-link` command in `~/.local/bin`, and installs the system packages for the employees' screen with `sudo apt`:
`xvfb xauth xdotool wmctrl imagemagick xclip openbox x11vnc`. Running it again updates Link.

`superagent-link setup` shows what is missing, prints the address to open in any browser to allow this computer,
lists the local clients (install and sign in to one first: `claude auth login`, `codex login`, …), asks for the folder
the employee works in, and starts Link at boot (`systemctl --user`, with lingering so it runs with nobody logged in).
Other commands: `status`, `view`, `doctor`, `logs`, `service install|restart|uninstall`, `run`.

**The tray icon.** On a computer with a desktop, the installer also adds a SuperAgent Link icon to the top bar
(`linux/tray.py`, GTK 3 with Ayatana AppIndicator), started at every desktop login and listed in the applications
menu. Its menu does what the Windows tray does: connect the computer (the allow page opens in the browser), choose
local clients and work folders, open the command room, look at the employees' screen (TigerVNC viewer, password
filled in), open the employees' browser to sign in to websites, re-sign in a client, restart Link, view logs, update,
switch account and sign out. It changes nothing itself: every action is a `superagent-link` command (`pair`,
`clients --json`, `folder add|remove`, `browser`, `signout`), and it reads `status.json`, which `superagent-link run`
keeps current. Link keeps running when the tray is closed.

**The employees' screen is Link's own.** On Linux the desktop tools (`superagent_desktop`) work on a virtual display
that Link starts (Xvfb with a window manager, readable only with its own X cookie). It exists whether or not anyone
is looking, so a closed remote desktop, a locked screen or a logged-out console do not stop an employee from seeing
and using programs. The employee browser's visible windows open on the same display. A person watches or takes over
(a QR-code sign-in, a captcha) through VNC, which listens on the computer's loopback address only, behind a password
kept in Link's data folder: `superagent-link view` prints the SSH tunnel and the password. `SUPERAGENT_DISPLAY=:0`
makes Link use an existing X display instead, and `SUPERAGENT_DISPLAY_SIZE=1600x900` changes the size.

Windows on Linux do not list their controls, so `desktop_read` returns none: the employee works from
`desktop_screenshot` and clicks by coordinates. Link's files are in `~/.config/superagent` (the pairing token,
`link-runtime.json`, the display's cookie and the VNC password).

### Sealed credentials and the employee browser

When a website asks an employee to sign in, the employee says so in the command room chat (`room_secret_request`),
and its message carries an input card with the fields it needs: account and password, API key or token, or a
verification code. The person who gave the work fills them in right there and confirms. The value goes to
the secret store (Key Vault in production) and is never shown in the conversation, the API or the logs. The card
only shows `••••••••`. Only the employee it was given to can use it, from the Link computer working one of its tasks:
`browser_type` with a `secretId` types it into the page without the value passing through the model, and
`room_secret_read` returns it for a command line. If a report repeats a value, the server hides it. Codes expire after
30 minutes. Other credentials stay usable for 30 days, unless the person takes them back from the card.

The employee browser stays open after a task, on its last page, and the next task carries on in the same tab. It is
closed only when someone asks the employee to close it (`browser_close`). Opening the browser to sign in replaces a
background browser that no task is using.

### Manual setup

Run from a machine with Node.js 22+ and an authenticated Codex or Claude Code CLI. Link opens the sign-in and pairing page on first run, then stores its worker credential locally. For an existing manually registered worker, set `SUPERAGENT_WORKER_TOKEN` in the Link process environment instead.

An administrator authorizes room dispatch by setting the worker's `roomAssignments` capability to pairs of `projectId` and `employeeId`. Supply it in `capabilities` when registering a worker or as the `roomAssignments` field on `PATCH /api/v1/workers/:id` after pairing. Configure the same project IDs on the local machine. Dispatch uses the single worker bound to a pair and observes employee and project restrictions.

Create a private configuration file with absolute paths and a separate state file per worker.

```json
{
  "endpoint": "https://superagent.example.com",
  "stateFile": "C:/SuperAgent/private/worker-state.json",
  "projects": {
    "project-id": {
      "directory": "C:/Work/project",
      "agent": "codex",
      "executable": "C:/Tools/codex.exe"
    }
  }
}
```

Use `claude-code`, `cursor`, `copilot`, `gemini` or `qwen` for the other adapters. Set `executable` to the installed native executable or the absolute JavaScript CLI entry point. Link starts the executable without a shell and feeds the prompt on stdin. The agent uses the CLI configuration and permissions of the operating-system account that starts Link, including its configured tools and MCP servers. Configure the agent under that account before running Link. Headless execution follows the CLI's own approval behavior.

For Codex projects using a server with worker approvals, set `"approvals": "room"` inside the project configuration. Link starts Codex App Server over stdio, forwarding command and file-change approvals to the command room, including network approvals reported by App Server. The approval is applied to that request only. Review still depends on Codex being configured to request approval for the operation.

```sh
node apps/link/start.mjs path/to/config.json
node --test apps/link/link.test.mjs
```

The Windows desktop wrapper reads `link-runtime.json` from its per-user data directory (`%LOCALAPPDATA%\SuperAgentLink`). Without that file it maintains presence only. Keep the state file in an account-private directory. By default Link puts `worker-state.json` next to the configuration. It stores the last event cursor, pending jobs, and CLI session IDs. Only run one Link process for a worker. When a task fails because the agent CLI is signed out (for example an expired Claude Code session), the Windows tray shows a notification and opens that CLI's own sign-in (`claude auth login` or `codex login`). After the sign-in succeeds, the tray restarts Link and the waiting task runs again. If the sign-in is closed, choose **Sign in again** in the tray menu. Without the tray, sign in to the CLI and restart Link to retry the task. Ctrl+C stops Link and attempts to cancel the running process tree.

CLI protocol references [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive) and [Claude Code programmatic usage](https://code.claude.com/docs/en/headless).

### Screen control / 屏幕控制

How much of the computer's screen the employees may use is the switch of the person at that computer. It is one file,
`%APPDATA%\SuperAgent\desktop-control.json` (Linux: `~/.config/superagent/desktop-control.json`), set from the tray
menu **Screen control / 屏幕控制** or from the command line:

```sh
node apps/link/desktop-control.mjs          # show the setting
node apps/link/desktop-control.mjs full     # off | apps | full
```

| Setting | The employee can |
| --- | --- |
| `off` | not see the screen or use the mouse and keyboard; no desktop tools are given to the client |
| `apps` (default) | list, open, look at, click and type in programs' windows (`desktop_windows` … `desktop_drag`) |
| `full` (Windows) | also use the screen itself: `desktop_screens` lists the monitors, `window: "primary"` or `"screen:2"` targets one, `desktop_move` moves the mouse without clicking, `desktop_screenshot` `zoom` enlarges a part, `desktop_click` `hold` keeps ctrl/shift down; pictures of the screen show the mouse pointer |

Link reads the file before every desktop action, so a change takes effect at the employee's next step, in the middle
of a task, without restarting anything; a client that is already running keeps the tool list it started with and is
refused by the tools themselves. `SUPERAGENT_DESKTOP_DISABLED=1` and `SUPERAGENT_DESKTOP_CONTROL=off|apps` in Link's
environment can narrow the setting, never widen it. Turning `full` on in the tray asks first. The employee's
authorisation mode (strict / standard / full) still decides whether each desktop action waits for approval in the
command room. A locked or disconnected screen cannot be used in any setting.
