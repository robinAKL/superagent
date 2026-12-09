import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { SIGN_IN_OPENED, WorkerLink, signInWindowAsked, withMcpTools } from './link.mjs';
import { mentionsRepository } from './agent.mjs';
import { logLine } from './run-log.mjs';

const fakeAgent = `
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
appendFileSync('agent-arguments.log', JSON.stringify({ argv: process.argv.slice(2), prompt, leaked: !!process.env.SUPERAGENT_WORKER_TOKEN }) + '\\n');
const emit = (item) => console.log(JSON.stringify(item));
if (prompt === 'auth') { console.error('Please log in'); process.exitCode = 1; }
else {
  const codex = process.argv[2] === 'exec';
  emit(codex ? { type: 'thread.started', thread_id: 'session-1' } : { type: 'system', subtype: 'init', session_id: 'session-1', tools: ['Read', 'mcp__vera-crm__list_invoices', 'mcp__vera-crm__approve_order', 'mcp__superagent_link__approve'] });
  emit({ type: 'item.started' });
  if (prompt === 'hang') {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    appendFileSync('child-pid.log', String(child.pid));
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
  emit(codex ? { type: 'item.completed', item: { type: 'agent_message', text: 'Result: ' + prompt } }
    : { type: 'result', result: 'Result: ' + prompt });
}
`;

// These tests are about Link, not the background browser: keep their command lines the same on every machine.
process.env.SUPERAGENT_BROWSER_DISABLED = '1';
process.env.SUPERAGENT_DESKTOP_DISABLED = '1';
process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1';
// ... and they are about a client started once per message; one kept running for a conversation is in live.test.mjs.
process.env.SUPERAGENT_LIVE_DISABLED = '1';

async function fixture(t, agent = 'codex', options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'superagent-link-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const executable = join(directory, 'fake.mjs');
  await writeFile(executable, fakeAgent);
  const stateFile = join(directory, 'state.json');
  const log = join(directory, 'agent-arguments.log');
  const config = { endpoint: 'http://127.0.0.1', stateFile, projects: { p1: { directory, executable, agent } } };
  if (options.launchWithApprovals) config.projects.p1.approvals = 'room';
  if (options.workspaceRoot) config.workspaceRoot = options.workspaceRoot;
  const events = [];
  const requests = [];
  const control = { refuseDispatch: false, pollFailures: 0, pollTimeouts: 0, browserOpened: [], browserSignIns: [], authAgents: [], mcpLogins: [], clientSetups: [], runEvents: [], logged: [] };
  const fetcher = async (url, init) => {
    const path = url.pathname;
    const body = JSON.parse(init.body);
    requests.push({ path, body });
    if (path.endsWith('/poll')) {
      if (control.pollTimeouts > 0) {
        control.pollTimeouts -= 1;
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      if (control.pollFailures > 0) {
        control.pollFailures -= 1;
        throw new Error('synthetic disconnect');
      }
      if (await control.stopAfterPoll?.()) return Response.json({ events: [] });
      return Response.json({ events: events.filter((event) => event.seq > body.since) });
    }
    if (path.endsWith('/permissions')) return Response.json({ policies: options.policies ?? {}, ...(options.browserMode ? { browser: options.browserMode } : {}) });
    if (path.endsWith('/approvals')) return Response.json({ approval: { id: 'approval-1', expiresAt: Date.now() + 60_000 } }, { status: 201 });
    if (path.endsWith('/approvals/approval-1/wait')) {
      return Response.json({ approval: { status: options.approvalStatus } });
    }
    if (path.endsWith('/room-documents/list')) return Response.json({ documents: [{ id: 'doc_1', name: 'brief.md' }] });
    if (path.endsWith('/room-documents/read')) return Response.json({ error: 'document_not_found' }, { status: 404 });
    if (control.refuseDispatch && path.endsWith('/progress')) return Response.json({}, { status: 404 });
    if (control.rejectReport && path.endsWith('/report')) return Response.json({ error: control.rejectReport.error }, { status: control.rejectReport.status });
    if (path.endsWith('/run-events')) {
      if (control.runEventsStatus) return Response.json({}, { status: control.runEventsStatus });
      control.runEvents.push(...body.events);
      return Response.json({ accepted: body.events.length });
    }
    // A slow server for one update: what reaches it first is what lands first.
    if (control.slowBody && body.body === control.slowBody) await delay(80);
    if (path.includes('/room-tasks/')) control.landed?.push(body.body);
    return Response.json({});
  };
  return {
    make: () => new WorkerLink(config, 'test-token', {
      fetcher, launch: options.launch, launchWithApprovals: options.launchWithApprovals,
      sleep: options.sleep, renameState: options.renameState, onAuth: (agent) => control.authAgents.push(agent),
      ...(options.onStatus ? { onStatus: options.onStatus } : {}),
      desktop: options.desktop ?? (async () => 'available'),
      openBrowser: (request) => { control.browserOpened.push(request); return control.browserResult ?? 'opened'; },
      signInRequest: () => { const url = control.signInRequest ?? null; control.signInRequest = null; return url; },
      onBrowserSignIn: (result) => control.browserSignIns.push(result),
      onMcpLogin: (server) => control.mcpLogins.push(server),
      onClientSetup: (agent, action) => control.clientSetups.push([agent, action]),
      ...(options.discover ? { discover: options.discover } : {}),
      onRun: (event) => control.logged.push(event),
      version: options.version,
    }),
    args: async () => (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse),
    state: async () => JSON.parse(await readFile(stateFile, 'utf8')),
    save: async (state) => writeFile(stateFile, JSON.stringify(state)),
    childPid: async () => Number(await readFile(join(directory, 'child-pid.log'), 'utf8')),
    requests, control,
    wake: (seq, prompt, projectId = 'p1', attempt, room) => events.push({ seq, kind: 'wake', payload: { roomTaskId: 'task1', projectId, prompt, ...(attempt ? { attempt } : {}), ...(room ? { room } : {}) } }),
    // A wake as the server sends it now: with who said it, in which conversation, in what words.
    said: (seq, roomTaskId, text, { roomId = 'room-10', userId = 'user-me', projectId = 'p1' } = {}) => events.push({ seq, kind: 'wake', payload: { roomTaskId, projectId, prompt: text + '\n\n(context)', said: { roomId, userId, text } } }),
    directory,
    cancel: (seq) => events.push({ seq, kind: 'cancel', payload: { roomTaskId: 'task1' } }),
    mcpLogin: (seq, server) => events.push({ seq, kind: 'mcp_login', payload: { server } }),
    clientSetup: (seq, agent, action) => events.push({ seq, kind: 'client_setup', payload: { agent, action } }),
    browserSignIn: (seq, payload = {}) => events.push({ seq, kind: 'browser_sign_in', payload }),
  };
}

test('Codex gets the background browser and is told to use it instead of the screen', async (t) => {
  // Any existing file stands in for Chrome here: what matters is what Link hands Codex.
  const saved = { disabled: process.env.SUPERAGENT_BROWSER_DISABLED, browser: process.env.SUPERAGENT_BROWSER };
  process.env.SUPERAGENT_BROWSER_DISABLED = '';
  process.env.SUPERAGENT_BROWSER = process.execPath;
  t.after(() => { process.env.SUPERAGENT_BROWSER_DISABLED = saved.disabled; process.env.SUPERAGENT_BROWSER = saved.browser ?? ''; });
  const f = await fixture(t, 'codex');
  f.wake(1, 'Open the supplier site');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  const [agent] = await f.args();
  const overrides = agent.argv.filter((arg, i) => agent.argv[i - 1] === '-c');
  assert.equal(overrides.length, 3);
  assert.match(overrides[0], /^mcp_servers\.superagent_browser\.command=".+"$/);
  assert.match(overrides[1], /^mcp_servers\.superagent_browser\.args=\[".+browser-mcp\.mjs"\]$/);
  assert.match(overrides[2], /SUPERAGENT_BROWSER = ".+", SUPERAGENT_BROWSER_PROFILE = ".+browser-profile", SUPERAGENT_BROWSER_OUT = ".+"/);
  assert.ok(agent.prompt.startsWith('（SuperAgent Link：'));
  assert.ok(agent.prompt.endsWith('Open the supplier site'));
});

test('a task on a code repository is told that Git needs its own GitHub sign-in, not the employee browser', async (t) => {
  const f = await fixture(t, 'codex');
  f.wake(1, '把 GitHub 项目 https://github.com/robinAKL/autogmail 克隆到自己的电脑本地');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  const [agent] = await f.args();
  assert.match(agent.prompt, /gh auth login/);
  assert.match(agent.prompt, /gh auth setup-git/);
  assert.match(agent.prompt, /网页上的登录对 git 没有用/);
  // Other work is sent without it.
  assert.equal(mentionsRepository('Open the supplier site'), false);
  assert.equal(mentionsRepository('整理本周客户跟进'), false);
  for (const work of ['git pull 一下', '推送代码到 main', 'clone the repo', '看下 GitLab 上的合并请求']) assert.equal(mentionsRepository(work), true, work);
});

test('a locked screen is said in the room before the task, and the client is told not to try it', async (t) => {
  const f = await fixture(t, 'codex', { desktop: async () => 'locked' });
  f.control.landed = [];
  f.wake(1, 'Open the accounting app');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.deepEqual(f.control.landed.slice(0, 2), ['Link received the task.', '这台电脑的屏幕现在不可用（已锁屏），需要操作屏幕上窗口的事这次做不了；网页会用后台浏览器处理。']);
  const [agent] = await f.args();
  assert.match(agent.prompt, /^（SuperAgent Link：这台电脑的屏幕现在不可用（已锁屏）/);
  assert.ok(agent.prompt.endsWith('Open the accounting app'));
});

test('a report that sends the person to the tray to sign in: Link opens the sign-in window itself and says so', async (t) => {
  // T-32: asked "how's going this task", the employee answered from its last record and opened nothing.
  const report = '我按你问的是 GitHub 登录任务 T-30 来回答。T-30 还没完成，GitHub 仍未登录。\n请在这台电脑的 Link 托盘点「员工浏览器（登录网站）」，完成 Google 登录并确认已进入 GitHub。';
  assert.deepEqual(signInWindowAsked(report), { url: 'https://github.com/login' });
  assert.deepEqual(signInWindowAsked('没有做成：Facebook 需要登录。请在网页「已连接的电脑」里点「打开员工浏览器」，登录好后告诉我重试。'), {});
  assert.deepEqual(signInWindowAsked('没有做成：供应商后台 https://portal.example.com/login 需要登录。请在这台电脑的 Link 托盘里点「员工浏览器（登录网站）」。'), { url: 'https://portal.example.com/login' });
  // The employee opened the window itself, the report asks for nothing, or it only repeats Link's instructions.
  assert.equal(signInWindowAsked('没有做成：GitHub 要用 Google 账号登录。我已在这台电脑上打开了登录窗口（https://github.com/login），请在那个窗口里登录好。'), null);
  assert.equal(signInWindowAsked('已打开 GitHub，仓库列表见下。'), null);
  assert.equal(signInWindowAsked('Result: （SuperAgent Link：…请在这台电脑的 Link 托盘里点「员工浏览器（登录网站）」…）'), null);

  const f = await fixture(t, 'codex', { launch: () => ({ completed: Promise.resolve({ result: report }), cancel() {} }) });
  f.wake(1, "how's going this task");
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.deepEqual(f.control.browserOpened, [{ url: 'https://github.com/login', again: false }]);
  assert.equal(f.requests.find(({ path }) => path.endsWith('/report')).body.body, `${report}\n\n${SIGN_IN_OPENED}`);
});

test('the employee asked for the sign-in window during the task: Link opens it when the task ends, once', async (t) => {
  // T-33: the window the employee opened itself went when its client (Codex) ended, seconds after it appeared.
  const report = 'T-33 没有做成：GitHub 要用 Google 账号登录，这一步只能由人来做。\n我已在这台电脑上打开了 GitHub 登录窗口。请在该窗口选择「Continue with Google」。';
  const f = await fixture(t, 'codex', { launch: () => ({ completed: Promise.resolve({ result: report }), cancel() {} }) });
  f.control.signInRequest = 'https://github.com/login';
  f.wake(1, '你登录github');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.deepEqual(f.control.browserOpened, [{ url: 'https://github.com/login' }]);
  assert.deepEqual(f.control.browserSignIns, ['opened']);
  assert.equal(f.requests.find(({ path }) => path.endsWith('/report')).body.body, report, 'the report already says the window is open');
});

test('the page opens the employees\' browser here for the person to sign in, and says when a task is using it', async (t) => {
  const f = await fixture(t, 'codex');
  const link = f.make();
  f.browserSignIn(1, { url: 'https://accounts.google.com/' });
  await link.poll(undefined, 0);
  assert.deepEqual(f.control.browserOpened, [{ url: 'https://accounts.google.com/' }]);
  assert.deepEqual(f.control.browserSignIns, ['opened']);
  f.control.browserResult = 'busy';
  f.browserSignIn(2);
  await link.poll(undefined, 0);
  assert.deepEqual(f.control.browserOpened.at(-1), {});
  assert.deepEqual(f.control.browserSignIns, ['opened', 'busy']);
});

test('the employees\' browser shows a window by default, and stays in the background when chosen or nobody can see', async (t) => {
  const saved = { disabled: process.env.SUPERAGENT_BROWSER_DISABLED, browser: process.env.SUPERAGENT_BROWSER };
  process.env.SUPERAGENT_BROWSER_DISABLED = '';
  process.env.SUPERAGENT_BROWSER = process.execPath;
  t.after(() => { process.env.SUPERAGENT_BROWSER_DISABLED = saved.disabled; process.env.SUPERAGENT_BROWSER = saved.browser ?? ''; });
  const visibleIn = async (options) => {
    const f = await fixture(t, 'codex', options);
    f.wake(1, 'Open the supplier site');
    const link = f.make();
    await link.poll(undefined, 0);
    await link.runNext();
    const [agent] = await f.args();
    return /SUPERAGENT_BROWSER_VISIBLE = "1"/.test(agent.argv.join(' '));
  };
  assert.equal(await visibleIn({}), true);
  assert.equal(await visibleIn({ browserMode: 'background' }), false);
  assert.equal(await visibleIn({ desktop: async () => 'locked' }), false);
  assert.equal(await visibleIn({ desktop: async () => 'disconnected' }), false);
});

test('Codex runs with the trust the employee was given on this computer', async (t) => {
  const f = await fixture(t, 'codex', { policies: { p1: { mode: 'full' } } });
  f.wake(1, 'Inspect the project');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  const [agent] = await f.args();
  assert.deepEqual(agent.argv, ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', '-']);
});

test('runs Codex and sends a result, then resumes the poll cursor without rerunning', async (t) => {
  const f = await fixture(t);
  f.wake(1, 'Inspect the project');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  const [agent] = await f.args();
  assert.deepEqual(agent.argv, ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-']);
  assert.equal(agent.leaked, false);
  assert.equal((await f.state()).jobs[0].session, 'session-1');
  assert.ok(f.requests.some(({ path, body }) => path.endsWith('/report') && body.body === 'Result: Inspect the project'));
  const restarted = f.make();
  await restarted.poll(undefined, 0);
  await restarted.runNext();
  assert.deepEqual(f.requests.filter(({ path }) => path.endsWith('/poll')).map(({ body }) => [body.since, body.eventsOnly]), [[0, true], [1, true]]);
  assert.equal((await f.args()).length, 1);
});

test('runs a finished task once more when Super Agent sends it again with a higher attempt, and only then', async (t) => {
  const f = await fixture(t);
  f.wake(1, 'Inspect the project');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  f.wake(2, 'Inspect the project'); // a copy of the same wake: nothing to do
  await link.poll(undefined, 0);
  await link.runNext();
  assert.equal((await f.args()).length, 1);
  f.wake(3, 'Inspect the project again', 'p1', 1); // resumed by Super Agent
  await link.poll(undefined, 0);
  await link.runNext();
  assert.equal((await f.args()).length, 2);
  assert.ok(f.requests.some(({ path, body }) => path.endsWith('/report') && body.body === 'Result: Inspect the project again'));
  assert.equal((await f.state()).jobs.length, 1);
  f.wake(4, 'Inspect the project again', 'p1', 1); // the same attempt twice runs once
  await link.poll(undefined, 0);
  await link.runNext();
  assert.equal((await f.args()).length, 2);
});

/** Claude Code's argv with Link's permission hook taken out; the hook itself is asserted separately. */
function withoutPermissionHook(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--mcp-config' || argv[i] === '--permission-prompt-tool') { i++; continue; }
    out.push(argv[i]);
  }
  return out;
}

test('runs Claude Code with a fixed headless adapter', async (t) => {
  const f = await fixture(t, 'claude-code');
  f.wake(1, 'Summarise');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  const argv = (await f.args())[0].argv;
  assert.deepEqual(withoutPermissionHook(argv), ['--print', '--output-format', 'stream-json', '--verbose']);
  // Permission prompts go to Link's own tool, never to a terminal nobody is watching.
  assert.equal(argv[argv.indexOf('--permission-prompt-tool') + 1], 'mcp__superagent_link__approve');
  assert.match(argv[argv.indexOf('--mcp-config') + 1], /superagent-link-mcp-.+.json$/);
  assert.ok(f.requests.some(({ path, body }) => path.endsWith('/report') && body.body === 'Result: Summarise'));
});

test('Claude Code’s tool list is kept: each MCP server’s tools go out with the computer’s capabilities', async (t) => {
  const f = await fixture(t, 'claude-code');
  f.wake(1, 'Summarise');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  // Link's own permission server is not one of the employee's tools.
  assert.deepEqual((await f.state()).mcpTools, { 'vera-crm': ['list_invoices', 'approve_order'] });
});

test('tool lists join the MCP health list; a server only seen in a run counts as connected', () => {
  assert.equal(withMcpTools(null, undefined), null);
  assert.deepEqual(withMcpTools([{ name: 'vera-crm', status: 'connected' }, { name: 'gmail', status: 'needs_auth' }], { 'vera-crm': ['list_invoices'], claude_ai_Docs: ['read'] }), [
    { name: 'vera-crm', status: 'connected', tools: ['list_invoices'] },
    { name: 'gmail', status: 'needs_auth' },
    { name: 'claude_ai_Docs', status: 'connected', tools: ['read'] },
  ]);
});

test('reconnects with backoff and delivers a queued task after a network interruption', { timeout: 8_000 }, async (t) => {
  const retryDelays = [];
  const f = await fixture(t, 'codex', { sleep: async (ms) => { retryDelays.push(ms); } });
  const shutdown = new AbortController();
  f.control.pollFailures = 2;
  f.wake(1, 'Review the sample');
  // Yield to the child process when the fake server would be holding the poll.
  f.control.stopAfterPoll = async () => {
    await delay(10);
    if (!f.requests.some(({ path }) => path.endsWith('/report'))) return false;
    shutdown.abort();
    return true;
  };
  await f.make().start(shutdown.signal);
  assert.deepEqual(retryDelays, [1_000, 2_000]);
  assert.equal((await f.state()).cursor, 1);
  assert.ok(f.requests.some(({ path, body }) => path.endsWith('/report') && body.body === 'Result: Review the sample'));
});

test('one poll that runs long is retried at once; two in a row are a reconnect', { timeout: 8_000 }, async (t) => {
  const retryDelays = [];
  const states = [];
  const f = await fixture(t, 'codex', { sleep: async (ms) => { retryDelays.push(ms); }, onStatus: (state) => states.push(state) });
  const shutdown = new AbortController();
  f.control.pollTimeouts = 1;
  let polls = 0;
  f.control.stopAfterPoll = async () => {
    polls += 1;
    if (polls === 1) return false;
    if (polls === 2) { f.control.pollTimeouts = 2; return false; }
    shutdown.abort();
    return true;
  };
  await f.make().start(shutdown.signal);
  // The lone timeout neither waited nor reported a reconnect; the pair did, once.
  assert.deepEqual(retryDelays, [1_000]);
  assert.deepEqual(states, ['connected', 'reconnecting', 'connected']);
});

test('Link waits long enough for the server to hold a poll and for a slow task update', async () => {
  const { POLL_WAIT_MS, POLL_TIMEOUT_MS, TASK_UPDATE_TIMEOUT_MS } = await import('./link.mjs');
  assert.ok(POLL_TIMEOUT_MS - POLL_WAIT_MS >= 10_000);
  assert.ok(TASK_UPDATE_TIMEOUT_MS >= 30_000);
});

test('a run that fails at once still says "started" before it says why it failed', { timeout: 8_000 }, async (t) => {
  const failed = { completed: Promise.resolve({ failure: 'Agent CLI could not be started.' }), cancel() {} };
  const f = await fixture(t, 'gemini', { launch: () => failed });
  f.control.slowBody = 'Agent started.';
  f.control.landed = [];
  const link = f.make();
  f.wake(1, 'Review the sample');
  await link.poll(undefined, 0);
  await link.runNext();
  assert.deepEqual(f.control.landed, ['Link received the task.', 'Agent started.', 'Agent CLI could not be started.']);
});

test('restarts an unfinished task through its explicit saved session', async (t) => {
  for (const [agent, args] of [
    ['codex', ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', 'resume', 'session-previous', '-']],
    ['claude-code', ['--print', '--output-format', 'stream-json', '--verbose', '--resume', 'session-previous']],
  ]) {
    const f = await fixture(t, agent);
    await f.save({ cursor: 8, jobs: [{ id: 'task1', projectId: 'p1', prompt: 'Continue', session: 'session-previous', status: 'queued' }] });
    const link = f.make();
    await link.runNext();
    assert.deepEqual(withoutPermissionHook((await f.args())[0].argv), args);
  }
});

test('retries a transient state-file lock while recording the running agent session', async (t) => {
  let retried = false;
  const f = await fixture(t, 'codex', {
    async renameState(from, to) {
      const saved = JSON.parse(await readFile(from, 'utf8'));
      if (saved.jobs[0]?.session && !retried) {
        retried = true;
        throw Object.assign(new Error('synthetic sharing violation'), { code: 'EPERM' });
      }
      return rename(from, to);
    },
  });
  f.wake(1, 'Record a session');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.equal(retried, true);
  assert.equal((await f.state()).jobs[0].session, 'session-1');
  assert.ok(f.requests.some(({ path }) => path.endsWith('/report')));
});

test('cancels running work and preserves the last durable cursor if the state-file lock persists', async (t) => {
  let cancelled = false;
  const f = await fixture(t, 'codex', {
    async renameState(from, to) {
      const saved = JSON.parse(await readFile(from, 'utf8'));
      if (saved.jobs[0]?.session) throw Object.assign(new Error('synthetic persistent lock'), { code: 'EPERM' });
      return rename(from, to);
    },
    launch(_project, _prompt, _session, notify) {
      let finish;
      const completed = new Promise(resolve => { finish = resolve; });
      queueMicrotask(() => notify({ session: 'session-locked' }));
      return {
        completed,
        cancel() {
          cancelled = true;
          finish({ cancelled: true });
        },
      };
    },
  });
  f.wake(1, 'Record a session');
  const link = f.make();
  await link.poll(undefined, 0);
  await assert.rejects(link.runNext(), { code: 'EPERM' });
  assert.equal(cancelled, true);
  assert.equal((await f.state()).cursor, 1);
  assert.ok(!f.requests.some(({ path }) => path.endsWith('/report')));
});

test('relays an App Server approval over the worker API and applies one decision', async (t) => {
  for (const [approvalStatus, expected] of [['allowed', 'allow'], ['denied', 'deny'], ['expired', 'deny']]) {
    const f = await fixture(t, 'codex', {
      approvalStatus,
      launchWithApprovals(_project, _prompt, _session, _notify, approve) {
        const controller = new AbortController();
        const completed = approve({
          kind: 'command', command: 'git status', requestId: 'native-1', threadId: 'thread-1', turnId: 'turn-1',
        }, controller.signal).then((decision) => ({ result: decision }));
        return { completed, cancel: () => controller.abort() };
      },
    });
    f.wake(1, 'Review code');
    const link = f.make();
    await link.poll(undefined, 0);
    await link.runNext();
    const request = f.requests.find(({ path }) => path.endsWith('/approvals'));
    assert.equal(request.body.roomTaskId, 'task1');
    assert.equal(request.body.tool, 'codex.command');
    assert.equal(request.body.input.requestId, 'native-1');
    assert.equal(f.requests.find(({ path }) => path.endsWith('/report'))?.body.body, expected);
  }
});

test('rejects unapproved projects and server-rejected dispatches before spawning', async (t) => {
  const f = await fixture(t);
  f.wake(1, 'Run this', 'other');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  await assert.rejects(f.args(), { code: 'ENOENT' });
  assert.ok(f.requests.some(({ body }) => body.body === 'Project directory or local agent is unavailable.'));

  const refused = await fixture(t);
  refused.control.refuseDispatch = true;
  refused.wake(1, 'Run this');
  const secondLink = refused.make();
  await secondLink.poll(undefined, 0);
  await secondLink.runNext();
  await assert.rejects(refused.args(), { code: 'ENOENT' });
});

test('reports waiting_auth and retries the task after restarting', async (t) => {
  const f = await fixture(t);
  f.wake(1, 'auth');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.ok(f.requests.some(({ body }) => body.waitingAuthReason === 'codex requires sign-in.'));
  // The tray is told which CLI needs signing in, so it can open that CLI's login for the user.
  assert.deepEqual(f.control.authAgents, ['codex']);
  assert.equal((await f.state()).jobs[0].status, 'waiting_auth');
  const restarted = f.make();
  await restarted.runNext();
  assert.equal((await f.args()).length, 2);
});

test('cancels a running child and persists cancellation without reporting a result', { timeout: 8_000 }, async (t) => {
  const f = await fixture(t);
  f.wake(1, 'hang');
  const link = f.make();
  await link.poll(undefined, 0);
  const work = link.runNext();
  for (let i = 0; i < 80 && !(await f.state()).jobs[0].session; i += 1) await delay(25);
  assert.equal((await f.state()).jobs[0].session, 'session-1');
  let grandchild;
  for (let i = 0; i < 80 && !grandchild; i += 1) {
    grandchild = await f.childPid().catch(() => undefined);
    if (!grandchild) await delay(25);
  }
  f.cancel(2);
  await link.poll(undefined, 0);
  await work;
  assert.ok(grandchild);
  assert.equal((await f.state()).jobs[0].status, 'cancelled');
  assert.ok(!f.requests.some(({ path }) => path.endsWith('/report')));
  if (process.platform === 'win32') assert.throws(() => process.kill(grandchild, 0), { code: 'ESRCH' });
});

test('Claude Code asks Link: the mode lets reads through, the room decides a CRM write, a wrong secret is refused', async (t) => {
  const asked = [];
  const launch = (project, prompt, session, notify, approver) => {
    const call = (toolName, input, secret = approver.secret) => fetch(approver.url, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + secret },
      body: JSON.stringify({ tool_name: toolName, input }),
    });
    const completed = (async () => {
      asked.push(await (await call('mcp__vera-crm__search_orders', { status: 'open' })).json());
      asked.push(await (await call('mcp__vera-crm__approve_order', { order: 'SS-1' })).json());
      asked.push((await call('Bash', { command: 'dir' }, 'wrong')).status);
      return { result: 'done' };
    })();
    return { completed, cancel() {} };
  };
  const f = await fixture(t, 'claude-code', { launch, approvalStatus: 'allowed', policies: { p1: { mode: 'standard' } } });
  f.wake(1, 'Look up orders');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.deepEqual(asked[0], { behavior: 'allow' }); // read-only MCP tool: no one is asked
  assert.deepEqual(asked[1], { behavior: 'allow' }); // a write: the room allowed it
  assert.equal(asked[2], 401);
  const filed = f.requests.filter(({ path }) => path.endsWith('/approvals'));
  assert.equal(filed.length, 1);
  assert.equal(filed[0].body.tool, 'mcp__vera-crm__approve_order');
  assert.match(filed[0].body.summary, /vera-crm/);
  assert.ok(f.requests.some(({ path, body }) => path.endsWith('/report') && body.body === 'done'));
});

test('Claude Code in strict mode: even a read-only MCP tool waits for the room, and a denial reaches the agent', async (t) => {
  let answer;
  const launch = (project, prompt, session, notify, approver) => ({
    completed: (async () => {
      answer = await (await fetch(approver.url, {
        method: 'POST', headers: { authorization: 'Bearer ' + approver.secret },
        body: JSON.stringify({ tool_name: 'mcp__vera-crm__search_orders', input: {} }),
      })).json();
      return { result: 'stopped' };
    })(),
    cancel() {},
  });
  const f = await fixture(t, 'claude-code', { launch, approvalStatus: 'denied', policies: { p1: { mode: 'strict' } } });
  f.wake(1, 'Look up orders');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.equal(answer.behavior, 'deny');
  assert.match(answer.message, /command room/);
  assert.equal(f.requests.filter(({ path }) => path.endsWith('/approvals')).length, 1);
});

test('an MCP sign-in asked from the command room reaches the tray once, by server name; a malformed name is ignored', async (t) => {
  const f = await fixture(t);
  f.mcpLogin(1, 'vera-crm');
  f.mcpLogin(2, 'bad name; rm -rf');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.poll(undefined, 0);
  assert.deepEqual(f.control.mcpLogins, ['vera-crm']);
});

test('the first heartbeat says where each local client stands; one with a project folder here counts as connected', async (t) => {
  const f = await fixture(t, 'codex', { discover: async () => [{ agent: 'claude-code', state: 'signed-out' }, { agent: 'codex', state: 'ready' }] });
  const shutdown = new AbortController();
  f.control.stopAfterPoll = async () => { shutdown.abort(); return true; };
  await f.make().start(shutdown.signal);
  const heartbeat = f.requests.find(({ path, body }) => path.endsWith('/heartbeat') && body.capabilities);
  assert.deepEqual(heartbeat.body.capabilities.clients, [
    { agent: 'claude-code', state: 'signed-out', connected: false },
    { agent: 'codex', state: 'ready', connected: true },
  ]);
});

test('install, sign-in and connect steps asked from the web page reach the tray; anything else is ignored', async (t) => {
  const f = await fixture(t);
  f.clientSetup(1, 'claude-code', 'install');
  f.clientSetup(2, 'codex', 'connect');
  f.clientSetup(3, 'aider', 'install');
  f.clientSetup(4, 'codex', 'uninstall');
  const link = f.make();
  await link.poll(undefined, 0);
  assert.deepEqual(f.control.clientSetups, [['claude-code', 'install'], ['codex', 'connect']]);
});

test("the employee's client reaches the room documents of its own task through a loopback bridge with a task secret", async (t) => {
  process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '';
  t.after(() => { process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1'; });
  const BOARD_CALLS = [
    ['board', { task: 'T-1' }], ['board-claim', { object: 'a.ts' }], ['progress', { text: '一半', next: '收尾' }], ['external', { text: '发布', state: 'started' }],
    ['topic-start', { question: '哪个？', participants: ['甲', '乙'], summarizer: '乙', minutes: 5, rounds: 2 }], ['topics', {}],
  ];
  const seen = {};
  const f = await fixture(t, 'codex', {
    launch: (project, prompt, session, notify, approver, options) => {
      seen.options = options;
      const completed = (async () => {
        const { url, secret } = options.roomDocs;
        const post = (op, auth, body = {}) => fetch(`${url}/${op}`, { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
        seen.wrongSecret = (await post('list', 'Bearer nope')).status;
        seen.unknown = (await post('delete', 'Bearer ' + secret)).status;
        seen.list = await (await post('list', 'Bearer ' + secret, { roomTaskId: 'someone-else' })).json();
        const missing = await post('read', 'Bearer ' + secret, { documentId: 'doc_9' });
        seen.missing = [missing.status, await missing.json()];
        // The shared board's calls go to Super Agent with only the fields they have; "claim" stays the computer's own.
        for (const [op, body] of BOARD_CALLS) await post(op, 'Bearer ' + secret, { ...body, roomTaskId: 'someone-else', extra: 'x' });
        return { result: 'done' };
      })();
      return { completed, cancel: () => {} };
    },
  });
  f.wake(1, 'Read the brief');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.match(seen.options.roomDocs.url, /^http:\/\/127\.0\.0\.1:\d+\/room-docs$/);
  assert.equal(seen.wrongSecret, 401);
  assert.equal(seen.unknown, 404);
  assert.deepEqual(seen.list, { documents: [{ id: 'doc_1', name: 'brief.md' }] });
  assert.deepEqual(seen.missing, [404, { error: 'document_not_found' }]);
  // Always as this task: the client cannot name another one.
  const forwarded = f.requests.filter(({ path }) => path.includes('/room-documents/'));
  assert.deepEqual([...new Set(forwarded.map(({ body }) => body.roomTaskId))], ['task1']);
  assert.deepEqual(forwarded.slice(2).map(({ path, body }) => [path.split('/').pop(), body]), BOARD_CALLS.map(([op, body]) => [op, { ...body, roomTaskId: 'task1' }]));
  // The bridge is closed once the task is over.
  await assert.rejects(fetch(`${seen.options.roomDocs.url}/list`, { method: 'POST' }));
});

test('each run ends with one log line and one event for the admins: ids, times, outcome and exit code, never the task', async (t) => {
  const f = await fixture(t, 'codex', { version: '0.1.19' });
  f.wake(1, 'Inspect the secret project plan');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  await link.flushRunEvents();
  assert.equal(f.control.logged.length, 1);
  const [event] = f.control.runEvents;
  assert.deepEqual(event, f.control.logged[0]);
  assert.equal(event.kind, 'run');
  assert.equal(event.runId, 'task1');
  assert.equal(event.projectId, 'p1');
  assert.equal(event.agent, 'codex');
  assert.equal(event.outcome, 'result');
  assert.equal(event.exitCode, 0);
  assert.equal(event.reported, true);
  assert.deepEqual(event.rejected, []);
  assert.equal(event.linkVersion, '0.1.19');
  assert.ok(event.startedAt <= event.endedAt);
  assert.ok(!JSON.stringify(event).includes('secret project'));
  // Sent once: the outbox on this computer is empty afterwards.
  assert.deepEqual((await f.state()).runEvents, []);
  assert.match(logLine(event), /^LINK_RUN:\{"kind":"run","runId":"task1"/);
});

test('a report Super Agent turns down is not sent again, but the run says which call was refused and why', async (t) => {
  const f = await fixture(t);
  f.control.rejectReport = { status: 409, error: 'run_replaced' };
  f.wake(1, 'Inspect the project');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  await link.flushRunEvents();
  assert.equal(f.requests.filter(({ path }) => path.endsWith('/report')).length, 1);
  assert.equal((await f.state()).jobs[0].status, 'done');
  const [event] = f.control.runEvents;
  assert.equal(event.outcome, 'result');
  assert.equal(event.reported, false);
  assert.deepEqual(event.rejected, [{ call: 'report', status: 409, code: 'run_replaced' }]);
  // The computer still says it is free again.
  assert.ok(f.requests.some(({ path, body }) => path.endsWith('/heartbeat') && body.busy === false));
});

test('a run Super Agent no longer has for this computer is not started, and that is logged', async (t) => {
  const f = await fixture(t);
  f.control.refuseDispatch = true;
  f.wake(1, 'Run this');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  await link.flushRunEvents();
  await assert.rejects(f.args(), { code: 'ENOENT' });
  const [event] = f.control.runEvents;
  assert.equal(event.outcome, 'refused');
  assert.equal(event.reported, false);
  assert.deepEqual(event.rejected, [{ call: 'progress', status: 404, code: 'http_404' }]);
});

test('a failed run says why in a short line, and a sign-in failure is told apart', async (t) => {
  const f = await fixture(t);
  f.wake(1, 'auth');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  await link.flushRunEvents();
  const [event] = f.control.runEvents;
  assert.equal(event.outcome, 'auth');
  assert.equal(event.reason, 'codex requires sign-in.');
  assert.equal(event.exitCode, 1);
});

test('events wait on this computer while Super Agent cannot take them, and an older server is not asked again', async (t) => {
  const f = await fixture(t);
  f.control.runEventsStatus = 503;
  f.wake(1, 'Inspect the project');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  await link.flushRunEvents();
  assert.equal((await f.state()).runEvents.length, 1);
  f.control.runEventsStatus = 0;
  await link.flushRunEvents();
  assert.equal(f.control.runEvents.length, 1);
  assert.deepEqual((await f.state()).runEvents, []);

  const old = await fixture(t);
  old.control.runEventsStatus = 404;
  old.wake(1, 'Inspect the project');
  const oldLink = old.make();
  await oldLink.poll(undefined, 0);
  await oldLink.runNext();
  await oldLink.flushRunEvents();
  assert.deepEqual((await old.state()).runEvents, []);
});

test('the heartbeat says which Link release runs here', async (t) => {
  const f = await fixture(t, 'codex', { version: '0.1.19', discover: async () => [] });
  const shutdown = new AbortController();
  f.control.stopAfterPoll = async () => { shutdown.abort(); return true; };
  await f.make().start(shutdown.signal);
  const heartbeat = f.requests.find(({ path, body }) => path.endsWith('/heartbeat') && body.capabilities);
  assert.equal(heartbeat.body.capabilities.linkVersion, '0.1.19');
});

test('the heartbeat gives each project folder by its full path, so the workspace shows where an employee works', async (t) => {
  const f = await fixture(t, 'codex', { discover: async () => [] });
  const shutdown = new AbortController();
  f.control.stopAfterPoll = async () => { shutdown.abort(); return true; };
  await f.make().start(shutdown.signal);
  const heartbeat = f.requests.find(({ path, body }) => path.endsWith('/heartbeat') && body.capabilities);
  const [project] = heartbeat.body.capabilities.projects;
  assert.equal(project.id, 'p1');
  assert.equal(project.agent, 'codex');
  assert.ok(isAbsolute(project.directory), project.directory);
  assert.ok(project.directory.startsWith(tmpdir()), project.directory);
  assert.equal(project.name, basename(project.directory));
});

test("a group's task runs in that group's own folder under the workspace root, made the first time and reported", async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'superagent-root-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const f = await fixture(t, 'codex', { workspaceRoot: root, discover: async () => [] });
  f.wake(1, 'Update the home page', 'p1', undefined, { id: 'room-2', name: '官网改版', folder: '官网改版' });
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  // The fake agent writes where it ran: in the group's folder, not in the employee's project folder.
  const folder = join(root, 'groups', '官网改版');
  const [run] = (await readFile(join(folder, 'agent-arguments.log'), 'utf8')).trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(run.prompt.endsWith('Update the home page'), true);
  await assert.rejects(readFile(join(f.directory, 'agent-arguments.log'), 'utf8'));
  assert.deepEqual((await f.state()).groupFolders, { 'room-2': folder });

  const shutdown = new AbortController();
  f.control.stopAfterPoll = async () => { shutdown.abort(); return true; };
  await f.make().start(shutdown.signal);
  const heartbeat = f.requests.find(({ path, body }) => path.endsWith('/heartbeat') && body.capabilities);
  assert.equal(heartbeat.body.capabilities.workspaceRoot, root);
  assert.deepEqual(heartbeat.body.capabilities.groupFolders, [{ roomId: 'room-2', directory: folder }]);
});

test('a group folder name cannot leave the workspace root, and a task with no group runs in the project folder', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'superagent-root-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const f = await fixture(t, 'codex', { workspaceRoot: root });
  f.wake(1, 'Sneaky', 'p1', undefined, { id: 'room-3', name: 'x', folder: '../../outside' });
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  // "../../outside" is cleaned to a plain name inside groups\.
  await readFile(join(root, 'groups', 'outside', 'agent-arguments.log'), 'utf8');

  const g = await fixture(t, 'codex', { workspaceRoot: root });
  g.wake(1, 'Company work');
  const other = g.make();
  await other.poll(undefined, 0);
  await other.runNext();
  assert.equal((await g.args())[0].prompt.endsWith('Company work'), true);
});

test('tells the employee to sign in with sealed credentials and to leave the browser open when the room is there', async () => {
  const { BROWSER_SECRETS_HINT, BROWSER_HINT } = await import('./agent.mjs');
  assert.match(BROWSER_SECRETS_HINT, /room_secret_request/);
  assert.match(BROWSER_SECRETS_HINT, /secretId/);
  assert.match(BROWSER_SECRETS_HINT, /不要关闭浏览器/);
  assert.match(BROWSER_HINT, /不要关闭浏览器/);
  assert.doesNotMatch(BROWSER_SECRETS_HINT, /不要尝试输入账号密码/);
});

test('the employee signs in itself, as the person would at the computer; the person is asked only when the page refuses', async () => {
  const { BROWSER_SECRETS_HINT, BROWSER_HINT, ACCOUNT_SIGN_IN } = await import('./agent.mjs');
  for (const hint of [BROWSER_SECRETS_HINT, BROWSER_HINT]) {
    assert.match(hint, /Continue with Google」、微软或苹果账号登录这类按钮时直接点/);
    assert.match(hint, /能点的、能填的都由你来做/);
    assert.doesNotMatch(hint, /不要输入账号密码|只能由人来做|不要尝试输入账号密码/);
  }
  // The fallback is still there, for a page that will not take the sign-in from a program, and it is not retried.
  assert.match(ACCOUNT_SIGN_IN, /此浏览器或应用可能不安全/);
  assert.match(ACCOUNT_SIGN_IN, /不要在同一个页面反复重试/);
  assert.match(ACCOUNT_SIGN_IN, /browser_sign_in_window/);
  assert.match(BROWSER_SECRETS_HINT, /交办人在对话里直接把账号密码告诉你的，也可以照着填/);
});

test('a page waiting for the person\'s phone is waited on, not closed; what to do is said in the room while the task runs', async () => {
  const { ACCOUNT_SIGN_IN, personWaitMessage, PERSON_WAIT_DEFAULT } = await import('./agent.mjs');
  // The employee used to be told to hand a phone confirmation to the sign-in window, which closes the waiting page.
  assert.match(ACCOUNT_SIGN_IN, /页面要本人在手机上确认时.*这一页必须一直开着等对方：调用 browser_wait_for_person/);
  assert.match(ACCOUNT_SIGN_IN, /等的时候绝对不要关浏览器、不要打开别的页面、不要调用 browser_sign_in_window，也不要结束任务/);
  assert.doesNotMatch(ACCOUNT_SIGN_IN, /要求在手机上确认、扫码、通行密钥/);
  // A request that timed out on the page is asked again, not waited on.
  assert.match(ACCOUNT_SIGN_IN, /返回 changed:true 说明页面上的内容变了.*点页面上的重试按钮（例如「Retry GitHub Mobile」）重新发起，再调用 browser_wait_for_person/);

  // Codex says its tool calls as mcp_tool_call items, Claude Code as tool_use blocks: either way the message goes out.
  const codex = { type: 'item.started', item: { type: 'mcp_tool_call', server: 'superagent_browser', tool: 'browser_wait_for_person', arguments: { message: '请在 GitHub Mobile 里输入数字 42' } } };
  assert.equal(personWaitMessage(codex), '需要你本人操作：请在 GitHub Mobile 里输入数字 42');
  const claude = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__superagent_browser__browser_wait_for_person', input: { message: '请在手机上批准登录' } }] } };
  assert.equal(personWaitMessage(claude), '需要你本人操作：请在手机上批准登录');
  // Arguments as a JSON string, or not given at all: still said.
  assert.equal(personWaitMessage({ item: { type: 'mcp_tool_call', tool: 'browser_wait_for_person', arguments: '{"message":"扫码"}' } }), '需要你本人操作：扫码');
  assert.equal(personWaitMessage({ item: { type: 'mcp_tool_call', tool: 'browser_wait_for_person' } }), PERSON_WAIT_DEFAULT);
  // Line breaks become spaces; the words themselves are left alone (the letter s was once eaten here).
  assert.equal(personWaitMessage({ item: { type: 'mcp_tool_call', tool: 'browser_wait_for_person', arguments: { message: 'Approve the sign-in request\n  in GitHub Mobile: enter 42' } } }),
    '需要你本人操作：Approve the sign-in request in GitHub Mobile: enter 42');
  // Any other tool call says nothing.
  assert.equal(personWaitMessage({ item: { type: 'mcp_tool_call', tool: 'browser_open', arguments: { url: 'https://github.com' } } }), null);
  assert.equal(personWaitMessage({ type: 'turn.completed' }), null);
});

test('what the person says while the employee is working is handed to it at once, not queued behind the task', async (t) => {
  // "用qr码" was said while the employee waited on a sign-in page. It became a task of its own behind the waiting
  // one, so the employee never heard it until the wait had run out.
  process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '';
  t.after(() => { process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1'; });
  const { HEARD_WHILE_WAITING } = await import('./link.mjs');
  const seen = {};
  let link;
  const f = await fixture(t, 'codex', {
    launch: (project, prompt, session, notify, approver, options) => {
      seen.prompts = [...(seen.prompts ?? []), prompt];
      const completed = (async () => {
        if (seen.heard) return { result: 'second run' };
        const { url, secret } = options.roomDocs;
        const heard = async () => (await (await fetch(url + '/person-said', { method: 'POST', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' }, body: '{}' })).json()).messages;
        seen.before = await heard();
        // While it works, the same person says two more things in the same conversation; someone else says one in
        // another conversation, and the same person says one in another group.
        f.said(2, 'task2', '用qr码');
        f.said(3, 'task3', '看看登录了吗');
        f.said(4, 'task4', '帮我查一下库存', { userId: 'user-other' });
        f.said(5, 'task5', '另一个群里的事', { roomId: 'room-6' });
        await link.poll(undefined, 0);
        seen.heard = await heard();
        seen.again = await heard();
        return { result: '已用二维码登录' };
      })();
      return { completed, cancel: () => {} };
    },
  });
  f.said(1, 'task1', '我要登录');
  link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.deepEqual(seen.before, []);
  assert.deepEqual(seen.heard, ['用qr码', '看看登录了吗']);
  assert.deepEqual(seen.again, [], 'each message is handed over once');
  // Each handed-over message is answered in the room, and does not run again as a task of its own.
  await new Promise((ok) => setTimeout(ok, 50));
  const reports = f.requests.filter(({ path }) => path.endsWith('/report')).map(({ path, body }) => [path.split('/').at(-2), body.body]);
  assert.deepEqual(reports.filter(([id]) => id === 'task2' || id === 'task3'), [['task2', HEARD_WHILE_WAITING], ['task3', HEARD_WHILE_WAITING]]);
  // The other person's task, and the one from another conversation, still run in their turn.
  await link.runNext();
  await link.runNext();
  await link.runNext();
  assert.deepEqual(seen.prompts.length, 3);
  assert.match(seen.prompts[1], /帮我查一下库存/);
  assert.match(seen.prompts[2], /另一个群里的事/);
});

test('a wake from a server that does not say who spoke is never handed over: it waits its turn as before', async (t) => {
  process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '';
  t.after(() => { process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1'; });
  const seen = {};
  let link;
  const f = await fixture(t, 'codex', {
    launch: (project, prompt, session, notify, approver, options) => {
      seen.runs = (seen.runs ?? 0) + 1;
      const completed = (async () => {
        if (seen.runs > 1) return { result: 'later' };
        f.wake(2, 'Another thing');
        await link.poll(undefined, 0);
        const { url, secret } = options.roomDocs;
        seen.heard = (await (await fetch(url + '/person-said', { method: 'POST', headers: { authorization: 'Bearer ' + secret }, body: '{}' })).json()).messages;
        return { result: 'done' };
      })();
      return { completed, cancel: () => {} };
    },
  });
  f.wake(1, 'First thing');
  link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  assert.deepEqual(seen.heard, []);
});

test('a result Super Agent does not know the task for (it was restarting for an update) is sent again until it is taken', async (t) => {
  const waits = [];
  let f;
  f = await fixture(t, 'codex', { sleep: async (ms) => { waits.push(ms); if (waits.length === 2) f.control.rejectReport = null; } });
  f.control.rejectReport = { status: 404, error: 'task_not_found' };
  f.wake(1, 'Inspect the project');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  await link.flushRunEvents();
  assert.equal(f.requests.filter(({ path }) => path.endsWith('/report')).length, 3);
  assert.deepEqual(waits, [5_000, 15_000]);
  assert.equal(f.control.runEvents[0].reported, true);
});

test('a result Super Agent never comes to know the task for is given up after a few minutes, and that is logged', async (t) => {
  const waits = [];
  const f = await fixture(t, 'codex', { sleep: async (ms) => { waits.push(ms); } });
  f.control.rejectReport = { status: 404, error: 'task_not_found' };
  f.wake(1, 'Inspect the project');
  const link = f.make();
  await link.poll(undefined, 0);
  await link.runNext();
  await link.flushRunEvents();
  assert.equal(f.requests.filter(({ path }) => path.endsWith('/report')).length, 6);
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) >= 3 * 60_000, 'longer than a deploy');
  assert.equal((await f.state()).jobs[0].status, 'done');
  assert.equal(f.control.runEvents[0].reported, false);
});
