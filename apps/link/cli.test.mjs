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

test('what the tray shows follows Link\'s own lines', async () => {
  const { applyLine } = await import('./cli.mjs');
  let status = { state: 'starting', busy: 0, auth: null };
  status = applyLine(status, 'LINK_STATE:connected', 1);
  assert.deepEqual(status, { state: 'connected', busy: 0, auth: null, at: 1 });
  status = applyLine(applyLine(status, 'LINK_TASK:start', 2), 'LINK_TASK:start', 3);
  assert.equal(status.busy, 2);
  status = applyLine(applyLine(applyLine(status, 'LINK_TASK:end', 4), 'LINK_TASK:end', 5), 'LINK_TASK:end', 6);
  assert.equal(status.busy, 0);
  status = applyLine(status, 'LINK_AUTH:codex', 7);
  assert.equal(status.auth, 'codex');
  assert.equal(applyLine(status, 'LINK_STATE:connected', 8).auth, null, 'signed in again once Link connects');
  assert.equal(applyLine(status, 'LINK_BROWSER_SIGN_IN:opened', 9).signIn, 9);
  const same = applyLine(status, '{"run":"x"}');
  assert.equal(same, status, 'other lines change nothing');
});

test('clients are installed without sudo and listed with what each needs next', async () => {
  const { clientRows, installCommand, npmCommand, shellPath, withoutProject } = await import('./cli.mjs');
  assert.equal(installCommand('codex', '/opt/node/bin/npm'), '"/opt/node/bin/npm" install -g --prefix "$HOME/.local" @openai/codex');
  assert.equal(installCommand('codex', null), null);
  assert.equal(installCommand('claude-code', null), 'curl -fsSL https://claude.ai/install.sh | bash');
  assert.equal(npmCommand({}, () => null, '/opt/link/node/bin/node', (path) => path.replace(/\\/g, '/') === '/opt/link/node/bin/npm').replace(/\\/g, '/'), '/opt/link/node/bin/npm');
  assert.equal(npmCommand({}, () => '/usr/bin/npm'), '/usr/bin/npm');
  assert.match(shellPath('/opt/link/node/bin/node'), /^export PATH="\$HOME\/\.local\/bin:.*node.bin:\$PATH"$/);
  const rows = clientRows([{ agent: 'codex', executable: '/x/codex.js', signedIn: true }, { agent: 'qwen', executable: '/x/qwen', signedIn: false }], '/usr/bin/npm');
  const by = Object.fromEntries(rows.map((row) => [row.agent, row]));
  assert.deepEqual([by.codex.state, by.qwen.state, by['claude-code'].state], ['ready', 'signed-out', 'missing']);
  assert.equal(by.qwen.login, 'qwen');
  assert.equal(by.codex.executable, '/x/codex.js');
  const config = { endpoint: 'https://s', projects: { a: { directory: '/home/u/a' }, b: { directory: '/home/u/b' } } };
  assert.deepEqual(Object.keys(withoutProject(config, '/home/u/a/').projects), ['b']);
  assert.equal(withoutProject(config, '/home/u/a').endpoint, 'https://s');
});

test('after pairing, each signed-in client without a folder gets its own default workspace', async () => {
  const { defaultConnections, defaultFolder } = await import('./cli.mjs');
  const norm = (path) => path.replace(/\\/g, '/');
  assert.equal(norm(defaultFolder('codex', null, '/home/u')), '/home/u/SuperAgent/workspaces/codex');
  assert.equal(norm(defaultFolder('codex', { workspaceRoot: '/data/sa' }, '/home/u')), '/data/sa/workspaces/codex');
  const found = [
    { agent: 'claude-code', executable: '/home/u/.local/bin/claude', signedIn: true },
    { agent: 'codex', executable: '/x/codex.js', signedIn: true },
    { agent: 'qwen', executable: '/x/qwen', signedIn: false },
  ];
  assert.deepEqual(defaultConnections({}, found, '/home/u').map((item) => [item.agent, norm(item.directory)]), [
    ['claude-code', '/home/u/SuperAgent/workspaces/claude-code'], ['codex', '/home/u/SuperAgent/workspaces/codex'],
  ]);
  const one = { projects: { p: { agent: 'codex', directory: '/w' } } };
  assert.deepEqual(defaultConnections(one, found, '/home/u').map((item) => item.agent), ['claude-code']);
});

test('a client signed in later is connected by itself, unless the person removed its folder', async () => {
  const { autoConnections } = await import('./cli.mjs');
  const found = [
    { agent: 'claude-code', executable: '/home/u/.local/bin/claude', signedIn: true },
    { agent: 'codex', executable: '/x/codex.js', signedIn: true },
    { agent: 'gemini', executable: '/x/gemini', signedIn: false },
  ];
  assert.deepEqual(autoConnections({ endpoint: 'https://x' }, found, '/home/u').map((item) => item.agent), ['claude-code', 'codex']);
  // Codex's folder was removed on purpose: Link leaves it alone.
  assert.deepEqual(autoConnections({ endpoint: 'https://x', autoSkip: ['codex'] }, found, '/home/u').map((item) => item.agent), ['claude-code']);
  // Already working somewhere: nothing to connect.
  const both = { projects: { a: { agent: 'codex', directory: '/a' }, b: { agent: 'claude-code', directory: '/b' } } };
  assert.deepEqual(autoConnections(both, found, '/home/u'), []);
});
