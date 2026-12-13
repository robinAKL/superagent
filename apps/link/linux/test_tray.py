"""Tests for the parts of the Linux tray that need no desktop: python3 -m unittest discover -s apps/link/linux"""
import os
import tempfile
import unittest

import tray


def finds(*names):
    return lambda name: '/usr/bin/' + name if name in names else None


class Describe(unittest.TestCase):
    config = {'projects': {'p1': {'directory': '/home/u/work', 'agent': 'codex'}}}

    def test_steps_before_link_can_run(self):
        self.assertEqual(tray.describe(None, None, False, 'none')['key'], 'unpaired')
        # No folder yet: Link still runs and is online; a stopped one says so first.
        self.assertEqual(tray.describe(None, {'projects': {}}, True, 'none')['key'], 'stopped')
        self.assertEqual(tray.describe({'state': 'connected'}, {'projects': {}}, True, 'active')['label'], '已连接 · 还没有工作文件夹')

    def test_what_link_says_while_it_runs(self):
        alive = lambda pid: True
        self.assertEqual(tray.describe({'state': 'connected', 'busy': 0}, self.config, True, 'active'), {'key': 'connected', 'label': '已连接 · 空闲', 'icon': 'ok'})
        self.assertEqual(tray.describe({'state': 'connected', 'busy': 2}, self.config, True, 'active')['label'], '正在工作（2 个任务）')
        self.assertEqual(tray.describe({'state': 'reconnecting'}, self.config, True, 'active')['icon'], 'problem')
        self.assertEqual(tray.describe({'state': 'starting'}, self.config, True, 'activating')['key'], 'starting')
        auth = tray.describe({'state': 'connected', 'auth': 'codex'}, self.config, True, 'active')
        self.assertEqual((auth['key'], auth['label'], auth['agent']), ('auth', 'Codex 需要重新登录', 'codex'))
        # Without the service, a `superagent-link run` in a terminal counts while its process lives.
        self.assertEqual(tray.describe({'state': 'connected', 'pid': 42}, self.config, True, 'none', alive)['key'], 'connected')
        self.assertEqual(tray.describe({'state': 'connected', 'pid': 42}, self.config, True, 'none', lambda pid: False)['key'], 'stopped')
        self.assertEqual(tray.describe({'state': 'connected'}, self.config, True, 'inactive')['key'], 'stopped')
        self.assertEqual(tray.describe({'state': 'revoked'}, self.config, True, 'inactive')['key'], 'revoked')


class Versions(unittest.TestCase):
    def test_only_a_newer_release_is_offered(self):
        self.assertEqual(tray.newer_version('0.1.48', 'SuperAgent Link v0.1.49'), '0.1.49')
        self.assertEqual(tray.newer_version('0.1.48', 'SuperAgent Link v0.1.48'), None)
        self.assertEqual(tray.newer_version('0.2.0', 'SuperAgent Link v0.1.99'), None)
        self.assertEqual(tray.newer_version('dev', 'SuperAgent Link v0.1.49'), None)


class Terminals(unittest.TestCase):
    def test_the_first_terminal_on_the_computer_runs_the_script(self):
        self.assertEqual(tray.terminal_argv('/tmp/a.sh', finds('gnome-terminal', 'xterm')), ['/usr/bin/gnome-terminal', '--', 'bash', '/tmp/a.sh'])
        self.assertEqual(tray.terminal_argv('/tmp/a.sh', finds('ptyxis')), ['/usr/bin/ptyxis', '-x', 'bash /tmp/a.sh'])
        self.assertEqual(tray.terminal_argv('/tmp/a.sh', finds('konsole')), ['/usr/bin/konsole', '-e', 'bash', '/tmp/a.sh'])
        self.assertIsNone(tray.terminal_argv('/tmp/a.sh', finds()))

    def test_the_script_waits_for_the_person_to_read_it(self):
        script = tray.terminal_script(['codex login'], 'export PATH="$HOME/.local/bin:$PATH"')
        self.assertEqual(script.splitlines()[:3], ['#!/bin/bash', 'export PATH="$HOME/.local/bin:$PATH"', 'codex login'])
        self.assertIn('read -rp', script)
        self.assertNotIn('read -rp', tray.terminal_script(['journalctl --user -f'], keep_open=False))


class Screen(unittest.TestCase):
    def test_the_viewer_gets_the_password_from_its_file_or_the_clipboard(self):
        folder = tempfile.mkdtemp()
        secret, plain = os.path.join(folder, 'vnc.pass'), os.path.join(folder, 'vnc-password.txt')
        for path, text in ((secret, 'x'), (plain, 'abcd1234\n')):
            with open(path, 'w') as handle:
                handle.write(text)
        display = {'display': ':99', 'vnc': {'port': 5999, 'passwordFile': plain, 'secretFile': secret}}
        self.assertEqual(tray.vnc_argv(display, finds('vncviewer', 'remmina')), (['/usr/bin/vncviewer', '-passwd', secret, 'localhost::5999'], None))
        self.assertEqual(tray.vnc_argv(display, finds('remmina')), (['/usr/bin/remmina', '-c', 'vnc://localhost:5999'], 'abcd1234'))
        argv, reason = tray.vnc_argv(display, finds())
        self.assertIsNone(argv)
        self.assertIn('tigervnc-viewer', reason)
        self.assertIn('x11vnc', tray.vnc_argv({'display': ':99', 'vnc': None})[1])

    def test_what_the_employee_browser_said(self):
        self.assertIsNone(tray.browser_result('noise\nLINK_BROWSER_SIGN_IN:opened\n'))
        self.assertIn('正在用浏览器', tray.browser_result('LINK_BROWSER_SIGN_IN:busy'))
        self.assertIn('Chrome', tray.browser_result(''))


class Folders(unittest.TestCase):
    def test_link_data_folder(self):
        self.assertEqual(tray.data_dir({'SUPERAGENT_LINK_DATA_DIR': '/x'}), '/x')
        self.assertEqual(tray.data_dir({'XDG_CONFIG_HOME': '/c'}), os.path.join('/c', 'superagent'))


if __name__ == '__main__':
    unittest.main()


class UpdateArgvTest(unittest.TestCase):
    def test_upgrade_runs_the_installer_without_a_terminal(self):
        argv = tray.update_argv('https://example.test/install.sh')
        self.assertEqual(argv[:2], ['/bin/bash', '-c'])
        self.assertIn('curl -fsSL "$0" | bash', argv[2])
        self.assertEqual(argv[3], 'https://example.test/install.sh')
