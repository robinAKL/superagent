import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { WorkerLink } from './link.mjs';

// Claude Code as Link keeps it for a conversation: it reads one message per line and answers each, without exiting.
const liveAgent = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2);
const resumed = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : null;
if (resumed === 'gone') { console.error('No conversation found with session ID: gone'); process.exit(1); }
const session = resumed ?? 'live-' + process.pid;
let turns = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content;
  turns += 1;
  appendFileSync('agent-arguments.log', JSON.stringify({ argv, text, pid: process.pid, turns }) + '\\n');
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, tools: ['Read'] }));
  if (text.includes('hang')) continue;
  console.log(JSON.stringify({ type: 'result', result: 'Result: ' + text + ' #' + turns, session_id: session }));
}
`;

// Codex through its App Server, as Link keeps it for a conversation: one thread, a turn for each message.
const codexServer = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2);
const send = (message) => console.log(JSON.stringify(message));
let thread = null;
let turns = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: {} });
  if (method === 'config/read') send({ id, result: { config: { model: 'gpt-configured' } } });
  if (method === 'thread/start') { thread = 'thread-' + process.pid; appendFileSync('agent-arguments.log', JSON.stringify({ argv, opened: params, pid: process.pid }) + '\\n'); send({ id, result: { thread: { id: thread } } }); }
  if (method === 'thread/resume') {
    if (params.threadId === 'gone') { send({ id, error: { code: -32600, message: 'thread not found: gone' } }); continue; }
    if (params.threadId === 'busy') { send({ id, error: { code: -32600, message: 'thread busy already has an active writer' } }); continue; }
    thread = params.threadId;
    appendFileSync('agent-arguments.log', JSON.stringify({ argv, resumed: params, pid: process.pid }) + '\\n');
    send({ id, result: { thread: { id: thread } } });
  }
  if (method === 'turn/start') {
    turns += 1;
    const text = params.input[0].text;
    appendFileSync('agent-arguments.log', JSON.stringify({ argv, text, pid: process.pid, turns }) + '\\n');
    const turn = 'turn-' + turns;
    send({ id, result: { turn: { id: turn } } });
    send({ method: 'turn/started', params: { threadId: thread, turn: { id: turn } } });
    if (text.includes('hang')) continue;
    send({ method: 'item/completed', params: { threadId: thread, turnId: turn, item: { type: 'agentMessage', text: 'Result: ' + text + ' #' + turns } } });
    send({ method: 'turn/completed', params: { threadId: thread, turn: { id: turn, status: 'completed' } } });
  }
}
`;

// A client started once per message: it reads the whole prompt, answers and exits. As Codex, it is an older one
// that has no App Server.
const oneShotAgent = `
if (process.argv[2] === 'app-server') { console.error('error: unrecognized subcommand app-server'); process.exit(2); }
import { appendFileSync } from 'node:fs';
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
appendFileSync('agent-arguments.log', JSON.stringify({ argv: process.argv.slice(2), text: prompt, pid: process.pid }) + '\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-' + process.pid }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Result: ' + prompt } }));
`;

process.env.SUPERAGENT_BROWSER_DISABLED = '1';
process.env.SUPERAGENT_DESKTOP_DISABLED = '1';
process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1';
process.env.SUPERAGENT_THREAD_BUSY_WAIT_MS = '10';

async function fixture(t, agent, script = agent === 'claude-code' ? liveAgent : agent === 'codex' ? codexServer : oneShotAgent) {
  const directory = await mkdtemp(join(tmpdir(), 'superagent-live-'));
  const executable = join(directory, 'fake.mjs');
  await writeFile(executable, script);
  const stateFile = join(directory, 'state.json');
  const events = [];
  const reports = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.pathname.endsWith('/poll')) return Response.json({ events: events.filter((event) => event.seq > body.since) });
    if (url.pathname.endsWith('/permissions')) return Response.json({ policies: control.policies });
    if (url.pathname.endsWith('/report')) reports.push(body.body);
    return Response.json({});
  };
  const control = { policies: {} };
  const link = new WorkerLink({ endpoint: 'http://127.0.0.1', stateFile, projects: { p1: { directory, executable, agent } } }, 'test-token', {
    fetcher, desktop: async () => 'available', discover: async () => null,
  });
  const shutdown = new AbortController();
  t.after(async () => {
    // Ends the client Link kept for the last conversation, as stopping Link does.
    shutdown.abort();
    await link.start(shutdown.signal).catch(() => {});
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  });
  let seq = 0;
  return {
    link, reports, events, control,
    say: async (id, text, chat) => {
      events.push({ seq: ++seq, kind: 'wake', payload: { roomTaskId: id, projectId: 'p1', prompt: text, ...(chat ? { chat } : {}) } });
      await link.poll(undefined, 0);
    },
    cancel: async (id) => {
      events.push({ seq: ++seq, kind: 'cancel', payload: { roomTaskId: id } });
      await link.poll(undefined, 0);
    },
    runs: async () => (await readFile(join(directory, 'agent-arguments.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line)),
    state: async () => JSON.parse(await readFile(stateFile, 'utf8')),
    save: (state) => writeFile(stateFile, JSON.stringify(state)),
  };
}

test('Claude Code stays running for a conversation: the next message there goes to the same client', async (t) => {
  const f = await fixture(t, 'claude-code');
  await f.say('task1', 'first', 'room-7');
  await f.link.runNext();
  await f.say('task2', 'second', 'room-7');
  await f.link.runNext();
  assert.deepEqual(f.reports, ['Result: first #1', 'Result: second #2']);
  const [one, two] = await f.runs();
  assert.equal(two.pid, one.pid, 'one client for the conversation, not one per message');
  assert.equal(two.turns, 2);
  assert.ok(one.argv.includes('--input-format'));
  assert.ok(!one.argv.includes('--resume'));
  assert.deepEqual(Object.keys((await f.state()).chats), ['p1|room-7']);
  assert.equal((await f.state()).chats['p1|room-7'].session, 'live-' + one.pid);
});

test('each conversation has its own session: another chat gets another client, and coming back resumes the first', async (t) => {
  const f = await fixture(t, 'claude-code');
  await f.say('task1', 'in the group', 'room-7');
  await f.link.runNext();
  await f.say('task2', 'in the private chat', 'room-9');
  await f.link.runNext();
  await f.say('task3', 'back in the group', 'room-7');
  await f.link.runNext();
  const [group, direct, again] = await f.runs();
  assert.notEqual(direct.pid, group.pid);
  assert.ok(!direct.argv.includes('--resume'), 'the private chat does not continue the group’s conversation');
  assert.notEqual(again.pid, group.pid);
  assert.equal(again.argv[again.argv.indexOf('--resume') + 1], 'live-' + group.pid, 'the group goes on where it was');
  assert.deepEqual(f.reports, ['Result: in the group #1', 'Result: in the private chat #1', 'Result: back in the group #1']);
});

test('stopping a task stops the client; the conversation resumes with the next message', async (t) => {
  const f = await fixture(t, 'claude-code');
  await f.say('task1', 'first', 'room-7');
  await f.link.runNext();
  await f.say('task2', 'hang', 'room-7');
  const running = f.link.runNext();
  for (let i = 0; i < 100 && (await f.runs()).length < 2; i += 1) await delay(50);
  await f.cancel('task2');
  await running;
  await f.say('task3', 'third', 'room-7');
  await f.link.runNext();
  const [one, , three] = await f.runs();
  assert.notEqual(three.pid, one.pid);
  assert.equal(three.argv[three.argv.indexOf('--resume') + 1], 'live-' + one.pid);
  assert.deepEqual(f.reports, ['Result: first #1', 'Result: third #1']);
});

test('a session that is no longer on this computer starts anew instead of failing the task', async (t) => {
  const f = await fixture(t, 'claude-code');
  await f.say('task1', 'first', 'room-7');
  await f.link.runNext();
  const [{ pid }] = await f.runs();
  // The folder's history was cleared since: the client does not know the session Link remembers.
  const state = await f.state();
  assert.equal(state.chats['p1|room-7'].session, 'live-' + pid);
  await f.say('task2', 'in another chat', 'room-9'); // lets the first client go
  await f.link.runNext();
  const kept = await f.state();
  kept.chats['p1|room-7'].session = 'gone';
  await f.save(kept);
  const g = await fixtureFrom(t, f, kept);
  await g.say('task3', 'again', 'room-7');
  await g.link.runNext(); // the session is gone: the task is queued once more
  await g.link.runNext();
  assert.deepEqual(g.reports, ['Result: again #1']);
  assert.notEqual((await g.state()).chats['p1|room-7'].session, 'gone');
});

/** A second Link on the same state file, as after a restart. */
async function fixtureFrom(t, f, state) {
  const directory = state.chats['p1|room-7'].directory;
  const stateFile = join(directory, 'state.json');
  const events = [];
  const reports = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.pathname.endsWith('/poll')) return Response.json({ events: events.filter((event) => event.seq > body.since) });
    if (url.pathname.endsWith('/permissions')) return Response.json({ policies: {} });
    if (url.pathname.endsWith('/report')) reports.push(body.body);
    return Response.json({});
  };
  const link = new WorkerLink({ endpoint: 'http://127.0.0.1', stateFile, projects: { p1: { directory, executable: join(directory, 'fake.mjs'), agent: 'claude-code' } } }, 'test-token', {
    fetcher, desktop: async () => 'available', discover: async () => null,
  });
  const shutdown = new AbortController();
  t.after(async () => { shutdown.abort(); await link.start(shutdown.signal).catch(() => {}); });
  let seq = state.cursor;
  return {
    link, reports,
    say: async (id, text, chat) => {
      events.push({ seq: ++seq, kind: 'wake', payload: { roomTaskId: id, projectId: 'p1', prompt: text, chat } });
      await link.poll(undefined, 0);
    },
    state: async () => JSON.parse(await readFile(stateFile, 'utf8')),
  };
}

test('Codex stays running for a conversation through its App Server, under the employee’s authorisation', async (t) => {
  const f = await fixture(t, 'codex');
  await f.say('task1', 'first', 'room-7');
  await f.link.runNext();
  await f.say('task2', 'second', 'room-7');
  await f.link.runNext();
  assert.deepEqual(f.reports, ['Result: first #1', 'Result: second #2']);
  const [opened, one, two] = await f.runs();
  assert.equal(opened.argv[0], 'app-server');
  assert.deepEqual({ approvalPolicy: opened.opened.approvalPolicy, sandbox: opened.opened.sandbox }, { approvalPolicy: 'never', sandbox: 'workspace-write' });
  assert.equal(two.pid, one.pid, 'one Codex for the conversation, not one per message');
  assert.equal((await f.state()).chats['p1|room-7'].session, 'thread-' + one.pid);

  // Another conversation is another thread; coming back resumes the first.
  await f.say('task3', 'elsewhere', 'room-9');
  await f.link.runNext();
  // The authorisation changed since: the client is started again under the new one.
  f.control.policies = { p1: { mode: 'full' } };
  await f.say('task4', 'back', 'room-7');
  await f.link.runNext();
  const runs = await f.runs();
  const resumed = runs.find((run) => run.resumed);
  assert.equal(resumed.resumed.threadId, 'thread-' + one.pid);
  assert.equal(resumed.resumed.sandbox, 'danger-full-access');
  assert.deepEqual(f.reports.slice(2), ['Result: elsewhere #1', 'Result: back #1']);
  // No model is chosen: the resumed conversation goes back to the client's configured one, not its last turn's.
  assert.equal(resumed.resumed.model, 'gpt-configured');
  // A model chosen since is named on the conversation itself: Codex keeps a thread's model otherwise.
  f.control.policies = { p1: { mode: 'full', model: 'gpt-chosen' } };
  await f.say('task5', 'again', 'room-7');
  await f.link.runNext();
  assert.equal((await f.runs()).filter((run) => run.resumed).at(-1).resumed.model, 'gpt-chosen');
});

// The desktop tool goes with every way Link starts a client on Windows, the live ones included: a client kept for a
// conversation that lacked it fell back to its own Computer Use and could not reach WeChat.
test('on Windows, Codex and Claude Code kept for a conversation get the desktop tool and are told how to use it', { skip: process.platform === 'win32' ? false : 'the desktop tool is for Windows' }, async (t) => {
  const saved = process.env.SUPERAGENT_DESKTOP_DISABLED;
  process.env.SUPERAGENT_DESKTOP_DISABLED = '';
  t.after(() => { process.env.SUPERAGENT_DESKTOP_DISABLED = saved; });
  for (const agent of ['codex', 'claude-code']) {
    const f = await fixture(t, agent);
    await f.say('task1', '给大斌发微信', 'room-7');
    await f.link.runNext();
    const runs = await f.runs();
    const argv = runs[0].argv.join(' ');
    if (agent === 'codex') assert.match(argv, /mcp_servers\.superagent_desktop\.args=\[".+desktop-mcp\.mjs"\]/);
    else {
      const config = JSON.parse(await readFile(runs[0].argv[runs[0].argv.indexOf('--mcp-config') + 1], 'utf8').catch(() => '{}'));
      assert.match(argv, /--mcp-config/);
      if (config.mcpServers) assert.match(config.mcpServers.superagent_desktop.args[0], /desktop-mcp\.mjs$/);
    }
    const text = runs.find((run) => run.text).text;
    assert.match(text, /superagent_desktop 桌面工具/, agent);
    assert.match(text, /给大斌发微信/);
  }
});

test('stopping a Codex task stops it; the conversation resumes with the next message', async (t) => {
  const f = await fixture(t, 'codex');
  await f.say('task1', 'hang', 'room-7');
  const running = f.link.runNext();
  for (let i = 0; i < 100 && !(await f.runs().catch(() => [])).some((run) => run.text === 'hang'); i += 1) await delay(50);
  await f.cancel('task1');
  await running;
  await f.say('task2', 'second', 'room-7');
  await f.link.runNext();
  const runs = await f.runs();
  assert.equal(runs.find((run) => run.resumed).resumed.threadId, 'thread-' + runs[0].pid);
  assert.deepEqual(f.reports, ['Result: second #1']);
});

test('a Codex with no App Server is started once per message, and still goes on with its conversation’s session', async (t) => {
  const f = await fixture(t, 'codex', oneShotAgent);
  await f.say('task1', 'first', 'room-7');
  await f.link.runNext(); // the App Server does not start: the task is queued once more
  await f.link.runNext();
  await f.say('task2', 'second', 'room-7');
  await f.link.runNext(); // not tried again
  await f.say('task3', 'elsewhere', 'room-9');
  await f.link.runNext();
  // From a server that does not name the conversation, each task keeps to itself as before.
  await f.say('task4', 'unnamed');
  await f.link.runNext();
  const [one, two, three, four] = await f.runs();
  assert.equal(one.argv[0], 'exec');
  assert.ok(!one.argv.includes('resume'));
  assert.equal(two.argv[two.argv.indexOf('resume') + 1], 'thread-' + one.pid);
  assert.ok(!three.argv.includes('resume'));
  assert.ok(!four.argv.includes('resume'));
  assert.equal(f.reports.length, 4);
});

test('a Codex conversation another process still holds is treated like a lost one: the task starts a new session', async () => {
  const { SESSION_GONE } = await import('./agent.mjs');
  // What codex exec prints, and what the App Server answers thread/resume with.
  assert.match('2026-12-14T03:10:57.413034Z ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict: thread 01a271cf-2916-7902-acff-931e15a4bb5a already has an active writer', SESSION_GONE);
  assert.match('thread 01a27276-cc28-70a1-80bc-f2466021c579 already has an active writer', SESSION_GONE);
  assert.doesNotMatch('The gpt-6.3 model is not supported when using Codex with a ChatGPT account.', SESSION_GONE);
});
