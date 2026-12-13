#!/usr/bin/env python3
"""SuperAgent Link's tray icon on Linux desktops (GNOME, KDE, Xfce, ...).

Link itself runs as a systemd user service (`superagent-link run`), with or without anyone logged in; this icon only
shows how it is doing and gives a person the same menu as the Windows tray: connect the computer, choose clients and
folders, look at the employees' screen, sign in to websites in the employees' browser, logs, updates. Everything it
changes goes through the `superagent-link` command, so the tray and the terminal always agree.

It reads three files in Link's data folder: status.json (written by `superagent-link run`), link-runtime.json (the
folders) and display.json (the employees' screen). Needs python3-gi with GTK 3 and Ayatana AppIndicator.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(HERE)
ICONS = os.path.join(HERE, 'icons')
SERVICE = 'superagent-link'
DEFAULT_SERVER = 'https://superagent4u.com'
LATEST_URL = 'https://api.github.com/repos/robinAKL/superagent/releases/tags/link-latest'
INSTALL_URL = 'https://github.com/robinAKL/superagent/releases/download/link-latest/install.sh'
LABELS = {'claude-code': 'Claude Code', 'codex': 'Codex', 'cursor': 'Cursor', 'copilot': 'GitHub Copilot', 'gemini': 'Gemini CLI', 'qwen': 'Qwen Code'}


def data_dir(env=None):
    env = os.environ if env is None else env
    if env.get('SUPERAGENT_LINK_DATA_DIR'):
        return env['SUPERAGENT_LINK_DATA_DIR']
    return os.path.join(env.get('XDG_CONFIG_HOME') or os.path.join(os.path.expanduser('~'), '.config'), 'superagent')


def read_json(path):
    try:
        with open(path, encoding='utf-8') as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return None


def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except PermissionError:
        return True
    except (OSError, ValueError, TypeError):
        return False


def app_version():
    try:
        with open(os.path.join(APP, 'VERSION'), encoding='utf-8') as handle:
            return handle.read().strip()
    except OSError:
        return 'dev'


def version_tuple(text):
    found = re.search(r'(\d+)\.(\d+)\.(\d+)', text or '')
    return tuple(int(part) for part in found.groups()) if found else None


def newer_version(current, latest_name):
    """The newer release's version ("0.1.49"), or None when this one is current or either is unknown."""
    mine, theirs = version_tuple(current), version_tuple(latest_name)
    if not mine or not theirs or theirs <= mine:
        return None
    return '.'.join(str(part) for part in theirs)


def describe(status, config, paired, service, alive=pid_alive):
    """What the icon says: {'key', 'label', 'icon'}; icon is ok, busy, problem or off."""
    if not paired:
        return {'key': 'unpaired', 'label': '未连接到 Super Agent', 'icon': 'off'}
    status = status or {}
    running = service in ('active', 'activating', 'reloading') or (service == 'none' and alive(status.get('pid')))
    if status.get('state') == 'revoked':
        return {'key': 'revoked', 'label': '这台电脑已被取消授权', 'icon': 'problem'}
    # Link runs (and shows online) without a work folder since 0.1.50: whether it runs comes first.
    if not running:
        return {'key': 'stopped', 'label': 'Link 没在运行（点「启动 Link」）', 'icon': 'problem'}
    if not (config or {}).get('projects'):
        if status.get('state') == 'connected':
            return {'key': 'no-folder', 'label': '已连接 · 还没有工作文件夹', 'icon': 'off'}
        return {'key': 'no-folder', 'label': '正在连接… 还没有工作文件夹', 'icon': 'off'}
    if status.get('auth'):
        agent = status['auth']
        return {'key': 'auth', 'label': '%s 需要重新登录' % LABELS.get(agent, agent), 'icon': 'problem', 'agent': agent}
    state = status.get('state')
    if state == 'connected':
        busy = int(status.get('busy') or 0)
        if busy > 0:
            return {'key': 'busy', 'label': '正在工作（%d 个任务）' % busy if busy > 1 else '正在工作', 'icon': 'busy'}
        return {'key': 'connected', 'label': '已连接 · 空闲', 'icon': 'ok'}
    if state == 'reconnecting':
        return {'key': 'reconnecting', 'label': '连接断开，正在重连…', 'icon': 'problem'}
    return {'key': 'starting', 'label': '正在连接…', 'icon': 'off'}


TERMINALS = [
    ('gnome-terminal', ['--']),
    ('ptyxis', ['-x']),
    ('kgx', ['--']),
    ('konsole', ['-e']),
    ('xfce4-terminal', ['-x']),
    ('mate-terminal', ['-x']),
    ('tilix', ['-e']),
    ('x-terminal-emulator', ['-e']),
    ('xterm', ['-e']),
]


def terminal_argv(script_file, find=shutil.which):
    """The command that opens a terminal window running `bash <script_file>`, or None when there is no terminal."""
    for name, flags in TERMINALS:
        path = find(name)
        if not path:
            continue
        if name == 'ptyxis':
            return [path, '-x', 'bash %s' % script_file]
        return [path] + flags + ['bash', script_file]
    return None


def update_argv(install_url):
    """The upgrade, run without a terminal: download the installer and run it."""
    return ['/bin/bash', '-c', 'set -o pipefail; curl -fsSL "$0" | bash', install_url]


def terminal_script(commands, path_line='', keep_open=True):
    lines = ['#!/bin/bash', path_line] if path_line else ['#!/bin/bash']
    lines += commands
    if keep_open:
        lines += ['echo', "read -rp '按回车关闭这个窗口' _"]
    return '\n'.join(lines) + '\n'


def vnc_argv(display, find=shutil.which):
    """How to open the employees' screen: (argv, password to paste or None), or (None, reason)."""
    vnc = (display or {}).get('vnc')
    if not vnc:
        return None, '员工的屏幕没有开启 VNC：运行 sudo apt install -y x11vnc，然后在托盘菜单里点「重新启动 Link」。'
    port = int(vnc.get('port'))
    viewer = find('vncviewer') or find('xtigervncviewer')
    if viewer and vnc.get('secretFile') and os.path.exists(vnc['secretFile']):
        return [viewer, '-passwd', vnc['secretFile'], 'localhost::%d' % port], None
    remmina = find('remmina')
    if remmina:
        password = None
        try:
            with open(vnc.get('passwordFile', ''), encoding='utf-8') as handle:
                password = handle.read().strip()
        except OSError:
            pass
        return [remmina, '-c', 'vnc://localhost:%d' % port], password
    return None, '没有找到 VNC 查看器：运行 sudo apt install -y tigervnc-viewer。'


BROWSER_RESULTS = {
    'opened': None,
    'busy': '数字员工正在用浏览器做任务，等它做完再打开。',
    'missing': '没有找到 Chrome 或 Chromium：先安装 Google Chrome。',
}


def browser_result(output):
    found = re.search(r'LINK_BROWSER_SIGN_IN:(\S+)', output or '')
    result = found.group(1) if found else 'missing'
    return BROWSER_RESULTS.get(result, '员工浏览器没有打开（%s）。' % result)


# ------------------------------------------------------------------------------------------------------------------
# The icon and its menu. GTK is loaded only here, so the functions above are testable without a desktop.

def run_tray(cli, smoke=False):
    import gi
    gi.require_version('Gtk', '3.0')
    try:
        gi.require_version('AyatanaAppIndicator3', '0.1')
        from gi.repository import AyatanaAppIndicator3 as Indicator
    except (ValueError, ImportError):
        gi.require_version('AppIndicator3', '0.1')
        from gi.repository import AppIndicator3 as Indicator
    from gi.repository import GLib, Gtk, Gdk

    folder = data_dir()

    class Tray:
        def __init__(self):
            self.indicator = Indicator.Indicator.new('superagent-link', 'superagent-link-off', Indicator.IndicatorCategory.APPLICATION_STATUS)
            self.indicator.set_icon_theme_path(ICONS)
            self.indicator.set_status(Indicator.IndicatorStatus.ACTIVE)
            self.indicator.set_title('SuperAgent Link')
            self.last = None
            self.last_sign_in = None
            self.newer = None
            self.pairing = None
            self.menu = Gtk.Menu()
            self.status_item = self.item('状态：…', None, sensitive=False)
            self.add(Gtk.SeparatorMenuItem())
            self.connect_item = self.item('连接到 Super Agent…', lambda *_: self.pair(False))
            self.room_item = self.item('打开指挥室', lambda *_: self.open_room())
            self.screen_item = self.item('看员工的屏幕', lambda *_: self.open_screen())
            self.browser_item = self.item('员工浏览器（登录网站）', lambda *_: self.open_browser())
            self.clients_item = self.item('本地客户端和工作文件夹…', lambda *_: self.clients())
            self.sign_in_item = self.item('重新登录', lambda *_: self.sign_in_again())
            self.add(Gtk.SeparatorMenuItem())
            self.restart_item = self.item('重新启动 Link', lambda *_: self.start_link())
            self.logs_item = self.item('查看日志', lambda *_: self.terminal(['journalctl --user -u %s -n 200 -f' % SERVICE], keep_open=False))
            self.update_item = self.item('升级', lambda *_: self.update())
            self.check_item = self.item('检查更新', lambda *_: self.check_update(True))
            self.add(Gtk.SeparatorMenuItem())
            self.repair_item = self.item('重新绑定（换账号）…', lambda *_: self.pair(True))
            self.signout_item = self.item('注销…', lambda *_: self.sign_out())
            self.item('版本 %s' % app_version(), None, sensitive=False)
            self.item('退出托盘（Link 继续在后台运行）', lambda *_: Gtk.main_quit())
            self.menu.show_all()
            self.indicator.set_menu(self.menu)
            self.refresh()
            GLib.timeout_add_seconds(3, self.refresh)
            GLib.timeout_add_seconds(5, lambda: self.check_update(False) and False)
            GLib.timeout_add_seconds(6 * 3600, lambda: self.check_update(False) or True)

        def add(self, widget):
            self.menu.append(widget)
            return widget

        def item(self, text, action, sensitive=True):
            widget = Gtk.MenuItem(label=text)
            widget.set_sensitive(sensitive)
            if action:
                widget.connect('activate', action)
            return self.add(widget)

        # -- state ---------------------------------------------------------------------------------------------
        def service_state(self):
            if not shutil.which('systemctl'):
                return 'none'
            unit = os.path.join(os.environ.get('XDG_CONFIG_HOME') or os.path.expanduser('~/.config'), 'systemd', 'user', SERVICE + '.service')
            if not os.path.exists(unit):
                return 'none'
            try:
                return subprocess.run(['systemctl', '--user', 'is-active', SERVICE], capture_output=True, text=True, timeout=5).stdout.strip() or 'unknown'
            except (OSError, subprocess.SubprocessError):
                return 'unknown'

        def refresh(self):
            status = read_json(os.path.join(folder, 'status.json'))
            config = read_json(os.path.join(folder, 'link-runtime.json'))
            paired = os.path.exists(os.path.join(folder, 'link.token'))
            now = describe(status, config, paired, self.service_state())
            self.status_item.set_label('状态：' + now['label'])
            self.indicator.set_icon_full('superagent-link-' + now['icon'], now['label'])
            ready = paired and bool((config or {}).get('projects'))
            self.connect_item.set_visible(not paired)
            self.room_item.set_visible(paired)
            self.screen_item.set_visible(ready)
            self.browser_item.set_visible(ready)
            # Paired is enough: Link runs without a folder, and a stopped one is started from here.
            self.restart_item.set_visible(paired)
            self.restart_item.set_label('启动 Link' if now['key'] == 'stopped' else '重新启动 Link')
            self.repair_item.set_visible(paired)
            self.signout_item.set_visible(paired)
            self.sign_in_item.set_visible(now['key'] == 'auth')
            if now['key'] == 'auth':
                self.sign_in_item.set_label('重新登录 %s' % LABELS.get(now['agent'], now['agent']))
            self.update_item.set_visible(bool(self.newer))
            if self.newer:
                self.update_item.set_label('升级到 v%s' % self.newer)
            if self.last and self.last['key'] != now['key']:
                if now['key'] in ('revoked', 'auth') or (now['key'] == 'stopped' and self.last['key'] in ('connected', 'busy')):
                    self.notify(now['label'], '点右上角的 SuperAgent Link 图标处理。')
            sign_in = (status or {}).get('signIn')
            if sign_in and self.last_sign_in is not None and sign_in != self.last_sign_in:
                self.notify('有网站需要你亲自登录', '点 SuperAgent Link 图标 →「看员工的屏幕」，在那里完成登录。')
            self.last_sign_in = sign_in or 0
            self.last = now
            return True

        def start_link(self):
            # "service install" writes the unit when it is missing (a computer paired by an older Link) and restarts it.
            installed = self.service_state() != 'none' or not shutil.which('systemctl')
            self.cli_then(['service', 'restart' if installed else 'install'], '启动 Link')

        def notify(self, title, body):
            sender = shutil.which('notify-send')
            if sender:
                subprocess.Popen([sender, '-a', 'SuperAgent Link', title, body], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def message(self, text, kind=Gtk.MessageType.INFO, secondary=None):
            dialog = Gtk.MessageDialog(message_type=kind, buttons=Gtk.ButtonsType.OK, text=text)
            dialog.set_title('SuperAgent Link')
            if secondary:
                dialog.format_secondary_text(secondary)
            dialog.run()
            dialog.destroy()

        def confirm(self, text, secondary=None):
            dialog = Gtk.MessageDialog(message_type=Gtk.MessageType.QUESTION, buttons=Gtk.ButtonsType.OK_CANCEL, text=text)
            dialog.set_title('SuperAgent Link')
            if secondary:
                dialog.format_secondary_text(secondary)
            answer = dialog.run()
            dialog.destroy()
            return answer == Gtk.ResponseType.OK

        # -- running the command line ----------------------------------------------------------------------------
        def cli_async(self, args, done, on_line=None):
            def work():
                try:
                    process = subprocess.Popen([cli] + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                    lines = []
                    for line in process.stdout:
                        lines.append(line)
                        if on_line:
                            GLib.idle_add(on_line, line.rstrip('\n'))
                    error = process.stderr.read()
                    code = process.wait()
                    GLib.idle_add(done, code, ''.join(lines), error)
                except OSError as failure:
                    GLib.idle_add(done, 127, '', str(failure))
            threading.Thread(target=work, daemon=True).start()

        def cli_then(self, args, what):
            def done(code, output, error):
                self.refresh()
                if code != 0:
                    self.message('%s没有成功' % what, Gtk.MessageType.ERROR, (error or output).strip()[-600:])
            self.cli_async(args, done)

        def terminal(self, commands, keep_open=True, path_line=''):
            handle, script = tempfile.mkstemp(prefix='superagent-link-', suffix='.sh')
            with os.fdopen(handle, 'w', encoding='utf-8') as out:
                out.write(terminal_script(commands, path_line, keep_open))
            argv = terminal_argv(script)
            if not argv:
                self.message('没有找到终端程序', Gtk.MessageType.ERROR, '请自己打开终端运行：\n' + '\n'.join(commands))
                return
            subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

        # -- actions ----------------------------------------------------------------------------------------------
        def open_room(self):
            config = read_json(os.path.join(folder, 'link-runtime.json')) or {}
            subprocess.Popen(['xdg-open', config.get('endpoint') or DEFAULT_SERVER], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def open_screen(self):
            display = read_json(os.path.join(folder, 'display.json'))
            if not display:
                self.message('员工的屏幕还没有启动', Gtk.MessageType.WARNING, 'Link 没在运行，或者缺少虚拟屏幕（Xvfb）。在终端运行 superagent-link doctor 查看缺什么。')
                return
            argv, extra = vnc_argv(display)
            if not argv:
                self.message('打不开员工的屏幕', Gtk.MessageType.WARNING, extra)
                return
            if extra:
                Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD).set_text(extra, -1)
                self.notify('VNC 密码已复制', '连接时粘贴这个密码。')
            subprocess.Popen(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

        def open_browser(self):
            def done(code, output, error):
                problem = browser_result(output)
                if problem:
                    self.message(problem, Gtk.MessageType.WARNING)
            self.cli_async(['browser'], done)

        def sign_in_again(self):
            agent = (self.last or {}).get('agent')
            self.load_clients(lambda data: self.login_in_terminal(data, agent))

        def login_in_terminal(self, data, agent):
            row = next((row for row in data.get('clients', []) if row['agent'] == agent), None)
            if row and row.get('login'):
                self.terminal([row['login'], '%s service restart' % cli], path_line=data.get('path', ''))

        def check_update(self, told):
            def work():
                try:
                    request = urllib.request.Request(LATEST_URL, headers={'Accept': 'application/vnd.github+json', 'User-Agent': 'SuperAgent-Link-Linux'})
                    with urllib.request.urlopen(request, timeout=15) as response:
                        name = json.load(response).get('name', '')
                    newer = newer_version(app_version(), name)
                except (OSError, ValueError):
                    newer, name = None, None

                def show():
                    self.newer = newer
                    self.refresh()
                    if told:
                        if newer:
                            self.message('有新版本 v%s' % newer, secondary='点菜单里的「升级到 v%s」。' % newer)
                        elif name is None:
                            self.message('没能检查更新', Gtk.MessageType.WARNING, '请检查网络后再试。')
                        else:
                            self.message('已经是最新版本（v%s）' % app_version())
                    return False
                GLib.idle_add(show)
            threading.Thread(target=work, daemon=True).start()
            return True

        def update(self):
            # Runs in the background: no terminal window is needed (one that fails to open looked like nothing
            # happened). The installer replaces this tray with the new one; if this tray is still here when it ends,
            # the upgrade did not finish and the log says why.
            log = os.path.join(folder, 'update.log')
            try:
                with open(log, 'w', encoding='utf-8') as out:
                    child = subprocess.Popen(update_argv(INSTALL_URL), stdout=out, stderr=subprocess.STDOUT,
                                             stdin=subprocess.DEVNULL, start_new_session=True)
            except OSError as error:
                self.message('没能开始升级', Gtk.MessageType.ERROR, '%s\n请在终端运行：\ncurl -fsSL %s | bash' % (error, INSTALL_URL))
                return
            self.notify('正在升级 SuperAgent Link…', '大约一分钟，完成后托盘图标会自己重新出现。')
            if self.update_item:
                self.update_item.set_label('正在升级…')
                self.update_item.set_sensitive(False)

            def wait():
                code = child.wait()
                try:
                    with open(log, encoding='utf-8') as handle:
                        tail = handle.read()[-600:]
                except OSError:
                    tail = ''

                def show():
                    if self.update_item:
                        self.update_item.set_sensitive(True)
                    self.refresh()
                    if code != 0:
                        self.message('升级没有成功', Gtk.MessageType.ERROR, tail or ('请在终端运行：curl -fsSL %s | bash' % INSTALL_URL))
                    return False
                GLib.idle_add(show)
            threading.Thread(target=wait, daemon=True).start()

        def sign_out(self):
            if self.confirm('注销这台电脑？', '数字员工将不能再用这台电脑干活，Link 会停止。之后可以重新连接。'):
                self.cli_then(['signout'], '注销')

        def pair(self, again):
            if again and not self.confirm('换一个账号连接这台电脑？', '会先断开现在的账号，再在浏览器里用新账号允许。'):
                return
            config = read_json(os.path.join(folder, 'link-runtime.json')) or {}
            dialog = Gtk.Dialog(title='连接到 Super Agent')
            dialog.add_buttons('取消', Gtk.ResponseType.CANCEL, '连接', Gtk.ResponseType.OK)
            box = dialog.get_content_area()
            box.set_spacing(8)
            box.set_border_width(12)
            box.add(Gtk.Label(label='Super Agent 的地址：', xalign=0))
            entry = Gtk.Entry()
            entry.set_text(config.get('endpoint') or DEFAULT_SERVER)
            entry.set_activates_default(True)
            dialog.set_default_response(Gtk.ResponseType.OK)
            box.add(entry)
            dialog.show_all()
            answer = dialog.run()
            server = entry.get_text().strip()
            dialog.destroy()
            if answer != Gtk.ResponseType.OK or not server:
                return
            waiting = Gtk.MessageDialog(message_type=Gtk.MessageType.INFO, buttons=Gtk.ButtonsType.CANCEL, text='请在浏览器里允许这台电脑')
            waiting.set_title('SuperAgent Link')
            waiting.format_secondary_text('浏览器已打开授权页，用你的 Super Agent 账号登录并点「允许」，这里会自动继续。')
            address = Gtk.Label(selectable=True, wrap=True, xalign=0)
            waiting.get_message_area().add(address)
            waiting.show_all()
            self.pairing = waiting

            def on_line(line):
                if line.startswith('LINK_PAIR_URL:'):
                    address.set_text('没有自动打开的话，在任意浏览器打开：\n' + line[len('LINK_PAIR_URL:'):])

            def done(code, output, error):
                if self.pairing is waiting:
                    waiting.destroy()
                    self.pairing = None
                self.refresh()
                if code != 0:
                    self.message('没有连接成功', Gtk.MessageType.ERROR, (error or output).strip()[-600:])
                    return
                self.notify('已连接到 Super Agent', '接下来选择本地客户端和工作文件夹。')
                if not (read_json(os.path.join(folder, 'link-runtime.json')) or {}).get('projects'):
                    self.clients()

            def cancelled(*_):
                if self.pairing is waiting:
                    self.pairing = None
                    waiting.destroy()
            waiting.connect('response', cancelled)
            self.cli_async(['pair', '--server', server, '--open'] + (['--again'] if again else []), done, on_line)

        # -- local clients and folders ------------------------------------------------------------------------------
        def load_clients(self, then):
            def done(code, output, error):
                try:
                    data = json.loads(output.strip().splitlines()[-1])
                except (ValueError, IndexError):
                    self.message('没能读取本地客户端', Gtk.MessageType.ERROR, (error or output).strip()[-600:])
                    return
                then(data)
            self.cli_async(['clients', '--json'], done)

        def clients(self):
            dialog = Gtk.Dialog(title='本地客户端和工作文件夹')
            dialog.set_default_size(560, 0)
            dialog.add_buttons('重新检查', 1, '完成', Gtk.ResponseType.CLOSE)
            area = dialog.get_content_area()
            area.set_border_width(12)
            area.set_spacing(10)
            holder = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
            area.add(holder)
            note = Gtk.Label(label='正在检查这台电脑上的客户端…', xalign=0, wrap=True)
            area.add(note)

            def show(data):
                for child in holder.get_children():
                    holder.remove(child)
                intro = Gtk.Label(xalign=0, wrap=True, label='数字员工通过这台电脑上的客户端干活。装好并登录一个客户端，点「连接默认工作区」（主文件夹/SuperAgent/workspaces/客户端名）。之后在网页「我的控制台」里为这台电脑创建或绑定数字员工。')
                holder.add(intro)
                grid = Gtk.Grid(column_spacing=12, row_spacing=6)
                for index, row in enumerate(data.get('clients', [])):
                    grid.attach(Gtk.Label(label=row['label'], xalign=0), 0, index, 1, 1)
                    state = {'ready': '已登录', 'signed-out': '已安装，未登录', 'missing': '未安装'}[row['state']]
                    grid.attach(Gtk.Label(label=state, xalign=0), 1, index, 1, 1)
                    if row['state'] == 'ready':
                        has_folder = any(item['agent'] == row['agent'] for item in data.get('folders', []))
                        if has_folder:
                            button = Gtk.Button(label='添加另一个文件夹…')
                            button.connect('clicked', lambda _b, agent=row['agent']: add_folder(agent))
                        else:
                            button = Gtk.Button(label='连接默认工作区')
                            button.set_tooltip_text(row.get('defaultFolder') or '')
                            button.connect('clicked', lambda _b, agent=row['agent']: connect_default(agent))
                    elif row['state'] == 'signed-out':
                        button = Gtk.Button(label='登录')
                        button.connect('clicked', lambda _b, r=row: self.terminal([r['login']], path_line=data.get('path', '')))
                    elif row.get('install'):
                        button = Gtk.Button(label='安装并登录')
                        button.connect('clicked', lambda _b, r=row: self.terminal([r['install'], r['login']], path_line=data.get('path', '')))
                    else:
                        button = Gtk.Label(label='需要先安装 Node.js', xalign=0)
                    grid.attach(button, 2, index, 1, 1)
                holder.add(grid)
                folders = data.get('folders', [])
                holder.add(Gtk.Label(xalign=0, label='工作文件夹：' if folders else '还没有工作文件夹。'))
                for item in folders:
                    line = Gtk.Box(spacing=8)
                    line.pack_start(Gtk.Label(label='%s（%s）' % (item['directory'], LABELS.get(item['agent'], item['agent'])), xalign=0, selectable=True), True, True, 0)
                    remove = Gtk.Button(label='移除')
                    remove.connect('clicked', lambda _b, path=item['directory']: remove_folder(path))
                    line.pack_end(remove, False, False, 0)
                    holder.add(line)
                note.set_text('在终端里安装或登录后，点「重新检查」。')
                holder.show_all()

            def reload():
                note.set_text('正在检查这台电脑上的客户端…')
                self.load_clients(show)

            def add_folder(agent):
                chooser = Gtk.FileChooserDialog(title='选择数字员工的工作文件夹', parent=dialog, action=Gtk.FileChooserAction.SELECT_FOLDER)
                chooser.add_buttons('取消', Gtk.ResponseType.CANCEL, '选择', Gtk.ResponseType.OK)
                chooser.set_create_folders(True)
                chooser.set_current_folder(os.path.expanduser('~'))
                answer = chooser.run()
                path = chooser.get_filename()
                chooser.destroy()
                if answer != Gtk.ResponseType.OK or not path:
                    return
                note.set_text('正在连接文件夹并启动 Link…')

                def done(code, output, error):
                    self.refresh()
                    if code != 0:
                        self.message('文件夹没有连接成功', Gtk.MessageType.ERROR, (error or output).strip()[-600:])
                    else:
                        self.notify('文件夹已连接', '在网页「我的控制台」里把数字员工绑定到这个文件夹。')
                    reload()
                self.cli_async(['folder', 'add', path, '--agent', agent], done)

            def connect_default(agent):
                note.set_text('正在连接默认工作区并启动 Link…')

                def done(code, output, error):
                    self.refresh()
                    if code != 0:
                        self.message('没有连接成功', Gtk.MessageType.ERROR, (error or output).strip()[-600:])
                    else:
                        self.notify('已连接默认工作区', '在网页「我的控制台」里为这台电脑创建或绑定数字员工。')
                    reload()
                self.cli_async(['folder', 'add', '--agent', agent], done)

            def remove_folder(path):
                if not self.confirm('移除这个工作文件夹？', '%s\n文件夹里的文件不会删除，绑定在这里的数字员工将不能再用它。' % path):
                    return

                def done(code, output, error):
                    if code != 0:
                        self.message('没有移除成功', Gtk.MessageType.ERROR, (error or output).strip()[-600:])
                    reload()
                self.cli_async(['folder', 'remove', path], done)

            def respond(_dialog, answer):
                if answer == 1:
                    reload()
                else:
                    dialog.destroy()
            dialog.connect('response', respond)
            dialog.show_all()
            reload()

    tray = Tray()
    if smoke:
        labels = [child.get_label() for child in tray.menu.get_children() if isinstance(child, Gtk.MenuItem) and child.get_label()]
        print(json.dumps({'status': tray.last, 'menu': labels}, ensure_ascii=False))
        return 0
    Gtk.main()
    return 0


def single_instance(folder):
    """Holds a lock for as long as this tray runs; False when another tray of this account already does."""
    import fcntl
    os.makedirs(folder, mode=0o700, exist_ok=True)
    handle = open(os.path.join(folder, 'tray.lock'), 'w')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    handle.write(str(os.getpid()))
    handle.flush()
    single_instance.handle = handle
    return True


def main(argv):
    cli = shutil.which('superagent-link') or os.path.join(os.path.expanduser('~'), '.local', 'bin', 'superagent-link')
    if '--cli' in argv:
        cli = argv[argv.index('--cli') + 1]
    smoke = '--smoke' in argv
    if not smoke and not single_instance(data_dir()):
        return 0
    try:
        return run_tray(cli, smoke)
    except (ImportError, ValueError) as missing:
        sys.stderr.write('The tray needs GTK 3 and AppIndicator: sudo apt install -y python3-gi gir1.2-gtk-3.0 gir1.2-ayatanaappindicator3-0.1 (%s)\n' % missing)
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
