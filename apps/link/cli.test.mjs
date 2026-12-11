import assert from 'node:assert/strict';
import test from 'node:test';
import { doctorLines, explain, serverOrigin, serviceUnit, withProject } from './cli.mjs';

test('a typed server address becomes an origin Link accepts', () => {
  assert.equal(serverOrigin('superagent4u.com'), 'https://superagent4u.com');
  assert.equal(serverOrigin(' https://super.example.com/app#x '), 'https://super.example.com');
  assert.equal(serverOrigin('http://localhost:8080'), 'http://localhost:8080');
  assert.throws(() => serverOrigin('http://example.com'), /https/);
  assert.throws(() => serverOrigin('ht tp://x y'), /not a web address/);
});

test('a folder is added once: choosing it again changes its client and keeps its project', () => {
  const first = withProject(null, { endpoint: 'https://s', agent: 'codex', executable: '/usr/bin/codex', directory: '/home/u/work' }, () => 'p1');
  assert.equal(first.projectId, 'p1');
  assert.equal(first.config.endpoint, 'https://s');
  assert.equal(first.config.projects.p1.agent, 'codex');
  const again = withProject(first.config, { agent: 'claude-code', executable: '/home/u/.local/bin/claude', directory: '/home/u/work/' }, () => 'p2');
  assert.equal(again.projectId, 'p1');
  assert.deepEqual(Object.keys(again.config.projects), ['p1']);
  assert.equal(again.config.projects.p1.agent, 'claude-code');
  assert.equal(again.config.endpoint, 'https://s');
  const other = withProject(again.config, { agent: 'codex', executable: '/usr/bin/codex', directory: '/home/u/other' }, () => 'p2');
  assert.deepEqual(Object.keys(other.config.projects), ['p1', 'p2']);
});

test('the service runs Link from boot with the PATH it was set up with, and stays down once revoked', () => {
  const unit = serviceUnit({ node: '/opt/node/bin/node', cli: '/opt/link/app/cli.mjs', path: '/home/u/.local/bin:/usr/bin', home: '/home/u' });
  assert.match(unit, /^ExecStart=\/opt\/node\/bin\/node \/opt\/link\/app\/cli\.mjs run$/m);
  assert.match(unit, /^Environment=PATH=\/home\/u\/\.local\/bin:\/usr\/bin$/m);
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^RestartPreventExitStatus=2$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test('Link\'s own lines are said in words a person can act on', () => {
  assert.equal(explain('LINK_STATE:connected'), '已连接到 Super Agent。');
  assert.match(explain('LINK_AUTH:codex'), /codex login/);
  assert.match(explain('LINK_BROWSER_SIGN_IN:opened'), /superagent-link view/);
  assert.equal(explain('{"run":"x"}'), null);
});

test('doctor names what is missing and the one command that installs it', () => {
  const all = doctorLines({}, () => '/usr/bin/x', () => '/usr/bin/google-chrome');
  assert.ok(all.every((line) => line.startsWith('✓')));
  const none = doctorLines({}, () => null, () => null);
  assert.ok(none.some((line) => line.startsWith('✗ 没有虚拟屏幕')));
  assert.ok(none.some((line) => line.includes('Chrome')));
  assert.equal(none.at(-1), '一次装齐：sudo apt install -y xvfb xauth xdotool wmctrl imagemagick xclip openbox x11vnc');
});
