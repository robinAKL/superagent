/**
 * T-06 / §9.1–9.2 / §9.3 #16 — discussion short-sessions isolated from task sessions;
 * read-only whitelist (no ask / no base.rules); summarizer-only summary; fail-closed adapters.
 * T-10 — wake → short session → speak/summarize via group_discuss path; task session resumes.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkerLink } from './link.mjs';
import {
  DISCUSSION_NOT_SUMMARIZER,
  DISCUSSION_REFUSED,
  DISCUSSION_RESTRICTABLE_AGENTS,
  DISCUSSION_SPEAK_ONLY,
  assertDiscussionRoomOp,
  canRestrictDiscussionTools,
  decideDiscussionTool,
  discussionChatKey,
  discussionOf,
  discussionPromptHint,
  groupDiscussPayload,
  isDiscussionJob,
  isDiscussionNestedStart,
  isGroupDiscussOp,
  withDiscussionPolicy,
} from './discussion.mjs';

process.env.SUPERAGENT_BROWSER_DISABLED = '1';
process.env.SUPERAGENT_DESKTOP_DISABLED = '1';
process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1';
process.env.SUPERAGENT_LIVE_DISABLED = '1';

test('discussionOf requires kind=discussion and a safe discussionId', () => {
  assert.equal(discussionOf(null), null);
  assert.equal(discussionOf({ kind: 'task' }), null);
  assert.equal(discussionOf({ kind: 'discussion' }), null);
  assert.equal(discussionOf({ kind: 'discussion', discussionId: 'bad id' }), null);
  assert.deepEqual(discussionOf({ kind: 'discussion', discussionId: 'disc-1' }), { id: 'disc-1', role: 'speak' });
  assert.deepEqual(
    discussionOf({ kind: 'discussion', discussionId: 'disc-1', discussionRole: 'summarize' }),
    { id: 'disc-1', role: 'summarize' },
  );
  assert.deepEqual(
    discussionOf({
      kind: 'discussion', discussionId: 'D-01', discussionRole: 'speak',
      seatId: 'seat-coder', groupId: 'grp-1',
    }),
    { id: 'D-01', role: 'speak', seatId: 'seat-coder', groupId: 'grp-1' },
  );
  assert.equal(
    discussionOf({ kind: 'discussion', discussionId: 'D-02', room: { id: 'room-9' } }).groupId,
    'room-9',
  );
});

test('groupDiscussPayload mirrors group_discuss MCP args', () => {
  assert.equal(groupDiscussPayload({ id: 't1' }, 'x'), null);
  assert.deepEqual(
    groupDiscussPayload({
      id: 'wake-1',
      room: { id: 'grp-9' },
      discussion: { id: 'D-03', role: 'speak', seatId: 's1', groupId: 'grp-9' },
    }, 'I prefer A'),
    {
      tool: 'group_discuss', action: 'speak', id: 'D-03', text: 'I prefer A',
      roomTaskId: 'wake-1', groupId: 'grp-9', seatId: 's1',
    },
  );
  assert.equal(isGroupDiscussOp('discuss-speak'), true);
  assert.equal(isGroupDiscussOp('discuss-summarize'), true);
  assert.equal(isGroupDiscussOp('topic-summarize'), true);
  assert.equal(isGroupDiscussOp('list'), false);
});

test('discussion session key is distinct from a group chat key', () => {
  assert.equal(discussionChatKey('p1', 'disc-9'), 'p1|discussion:disc-9');
  assert.notEqual(discussionChatKey('p1', 'room-7'), 'p1|room-7');
});

test('only claude-code and codex can restrict discussion tools; others fail closed', () => {
  assert.ok(DISCUSSION_RESTRICTABLE_AGENTS.has('claude-code'));
  assert.ok(DISCUSSION_RESTRICTABLE_AGENTS.has('codex'));
  assert.equal(canRestrictDiscussionTools('cursor'), false);
  assert.equal(canRestrictDiscussionTools('copilot'), false);
  assert.equal(canRestrictDiscussionTools('gemini'), false);
  assert.equal(canRestrictDiscussionTools('qwen'), false);
});

test('decideDiscussionTool is a hard whitelist: allow reads, deny writes/ask/external allow-rules', () => {
  assert.equal(decideDiscussionTool('Read'), 'allow');
  assert.equal(decideDiscussionTool('Glob'), 'allow');
  assert.equal(decideDiscussionTool('Write'), 'deny');
  assert.equal(decideDiscussionTool('Bash'), 'deny');
  assert.equal(decideDiscussionTool('WebFetch'), 'deny');
  assert.equal(decideDiscussionTool('mcp__claude_ai_Gmail__send_email'), 'deny');
  assert.equal(decideDiscussionTool('mcp__vera-crm__approve_order'), 'deny');
  assert.equal(decideDiscussionTool('mcp__vera-crm__search_orders'), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_document_upload'), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_document_download'), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_task_open'), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_board'), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_claim'), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_schedule'), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_external'), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_topic_start'), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_documents_list'), 'allow');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_document_read'), 'allow');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_topics'), 'allow');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_topic_summarize', { role: 'speak' }), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_topic_summarize', { role: 'summarize' }), 'allow');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_discuss_speak', { role: 'speak' }), 'allow');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_discuss_summarize', { role: 'speak' }), 'deny');
  assert.equal(decideDiscussionTool('mcp__superagent_room__room_discuss_summarize', { role: 'summarize' }), 'allow');
  assert.equal(isDiscussionNestedStart('topic-start'), true);
  assert.deepEqual(assertDiscussionRoomOp('upload', 'speak'), { ok: false, error: 'discussion_speak_only' });
  assert.deepEqual(assertDiscussionRoomOp('download', 'speak'), { ok: false, error: 'discussion_speak_only' });
  assert.deepEqual(assertDiscussionRoomOp('topic-summarize', 'speak'), { ok: false, error: 'discussion_not_summarizer' });
  assert.deepEqual(assertDiscussionRoomOp('topic-summarize', 'summarize'), { ok: true });
  assert.deepEqual(assertDiscussionRoomOp('discuss-speak', 'speak'), { ok: true });
  assert.deepEqual(assertDiscussionRoomOp('discuss-summarize', 'speak'), { ok: false, error: 'discussion_not_summarizer' });
});

test('withDiscussionPolicy clears employee allow-rules so they cannot reopen writes', () => {
  const policy = withDiscussionPolicy({ mode: 'full', rules: { 'mcp__vera-crm__approve_order': 'allow', Bash: 'allow' }, askEmail: false });
  assert.equal(policy.mode, 'strict');
  assert.deepEqual(policy.rules, {});
  assert.match(discussionPromptHint('speak'), /Speak your view only/);
  assert.match(discussionPromptHint('summarize'), /summary turn|summarizer/i);
});

/** Poll + run on one Link instance (wake must go through the same instance). */
async function seatFixture(t, agent, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'superagent-discussion-seat-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const probe = join(directory, 'probe.txt');
  await writeFile(probe, 'before-task\n');
  const executable = join(directory, 'fake.mjs');
  await writeFile(executable, 'console.log("unused")');
  const stateFile = join(directory, 'state.json');
  const events = [];
  const requests = [];
  const launches = [];
  const denials = [];
  const fetcher = async (url, init) => {
    const path = url.pathname;
    const body = JSON.parse(init.body);
    requests.push({ path, body });
    if (path.endsWith('/poll')) return Response.json({ events: events.filter((event) => event.seq > body.since) });
    if (path.endsWith('/permissions')) return Response.json({ policies: options.policies ?? { p1: { mode: 'full' } } });
    if (path.includes('/room-documents/')) {
      return Response.json({ ok: true, op: path.split('/').pop() });
    }
    return Response.json({});
  };
  const launch = options.launch ?? ((project, prompt, session, notify, approver, opts) => {
    launches.push({ prompt, session, opts, mode: opts?.mode, hasApprover: Boolean(approver) });
    const id = session ?? `sess-${launches.length}-${Date.now().toString(36)}`;
    notify?.({ session: id });
    return {
      completed: (async () => {
        if (options.onLaunch) await options.onLaunch({ prompt, session: id, approver, opts, probe, denials, launches, requests });
        return { result: `done:${id}` };
      })(),
      cancel() {},
    };
  });
  const link = new WorkerLink(
    { endpoint: 'http://127.0.0.1', stateFile, projects: { p1: { directory, executable, agent, ...(options.approvals ? { approvals: options.approvals } : {}) } } },
    'test-token',
    { fetcher, launch, desktop: async () => 'available', discover: async () => null },
  );
  let seq = 0;
  return {
    directory, probe, launches, denials, requests, link,
    wake: async (id, prompt, extra = {}) => {
      events.push({
        seq: ++seq,
        kind: 'wake',
        payload: { roomTaskId: id, projectId: 'p1', prompt, chat: 'room-7', ...extra },
      });
      await link.poll(undefined, 0);
    },
    state: async () => JSON.parse(await readFile(stateFile, 'utf8')),
    downstreamRoomDocs: () => requests.filter(({ path }) => path.includes('/room-documents/')),
  };
}

test('same seat: task session → discussion short-session → original task resumes', async (t) => {
  const f = await seatFixture(t, 'claude-code', {
    policies: { p1: { mode: 'full' } },
    onLaunch: async ({ approver, prompt, denials, probe }) => {
      if (!prompt.includes('discussion turn') && !prompt.includes('summary turn')) return;
      if (approver) {
        for (const tool of ['Write', 'Bash', 'mcp__superagent_room__room_topic_start']) {
          const res = await fetch(approver.url, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + approver.secret, 'content-type': 'application/json' },
            body: JSON.stringify({ tool_name: tool, input: tool === 'Write' ? { file_path: probe, content: 'hacked' } : { command: `echo hacked > "${probe}"` } }),
          });
          denials.push({ tool, ...(await res.json()) });
        }
      }
    },
  });

  await f.wake('task-A', 'implement feature', {});
  await f.link.runNext();
  const taskSession = (await f.state()).chats['p1|room-7']?.session;
  assert.ok(taskSession);

  await f.wake('disc-turn-1', 'what should we pick?', {
    kind: 'discussion', discussionId: 'disc-42', discussionRole: 'speak',
  });
  await f.link.runNext();
  const afterDisc = await f.state();
  const discSession = afterDisc.chats['p1|discussion:disc-42']?.session;
  assert.ok(discSession);
  assert.notEqual(discSession, taskSession);
  assert.equal(afterDisc.chats['p1|room-7']?.session, taskSession);
  assert.equal(f.denials.length, 3);
  for (const denial of f.denials) {
    assert.equal(denial.behavior, 'deny');
    assert.match(denial.message, /speak-only|Discussion|summarizer/i);
  }
  assert.equal(await readFile(f.probe, 'utf8'), 'before-task\n');

  await f.wake('task-A-2', 'continue the feature', {});
  await f.link.runNext();
  assert.equal(f.launches.at(-1).session, taskSession);
});

test('codex discussion forces strict (read-only) mode and keeps task session separate', async (t) => {
  const f = await seatFixture(t, 'codex', { policies: { p1: { mode: 'full' } } });
  await f.wake('task-1', 'write code', {});
  await f.link.runNext();
  const taskSession = (await f.state()).chats['p1|room-7'].session;

  await f.wake('d1', 'round 1', { kind: 'discussion', discussionId: 'd-9' });
  await f.link.runNext();
  assert.equal(f.launches.at(-1).mode, 'strict');
  assert.notEqual((await f.state()).chats['p1|discussion:d-9']?.session, taskSession);

  await f.wake('task-2', 'resume write', {});
  await f.link.runNext();
  assert.equal(f.launches.at(-1).session, taskSession);
});

test('cursor cannot restrict tools: discussion wake is refused; task can still resume', async (t) => {
  const f = await seatFixture(t, 'cursor', { policies: { p1: { mode: 'full' } } });
  await f.wake('task-1', 'do work', {});
  await f.link.runNext();
  const taskSession = (await f.state()).chats['p1|room-7'].session;

  await f.wake('d1', 'discuss', { kind: 'discussion', discussionId: 'd-no' });
  await f.link.runNext();
  assert.equal(f.launches.length, 1);
  const refused = f.requests.find(({ path, body }) => path.includes('/progress') && String(body.body).includes('cannot enforce'));
  assert.ok(refused);
  assert.match(refused.body.body, new RegExp(DISCUSSION_REFUSED.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  await f.wake('task-2', 'continue', {});
  await f.link.runNext();
  assert.equal(f.launches.at(-1).session, taskSession);
});

test('speak seat: bridge summarize + write ops denied with 0 downstream; then legal speak once', async (t) => {
  process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '';
  t.after(() => { process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1'; });
  let speakReports = 0;
  const f = await seatFixture(t, 'claude-code', {
    policies: { p1: { mode: 'full', rules: { 'mcp__vera-crm__approve_order': 'allow' } } },
    launch: (project, prompt, session, notify, approver, opts) => {
      notify?.({ session: session ?? 'disc-bridge-1' });
      return {
        completed: (async () => {
          const { url, secret } = opts.roomDocs;
          const post = (op, body = {}) => fetch(`${url}/${op}`, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          // Direct bridge entry — bypass permission tool / base.rules.
          const denied = [];
          for (const op of ['topic-summarize', 'topic-start', 'upload', 'download', 'task-open', 'board', 'board-claim', 'schedule', 'external', 'claim']) {
            const res = await post(op, { question: 'x', participants: ['A'], title: 't', doneWhen: 'd', object: 'a.ts', text: 'x', state: 'started', resource: 'browser', documentId: 'doc_1' });
            denied.push({ op, status: res.status, body: await res.json() });
            assert.equal(res.status, 403, op);
          }
          const beforeDown = f.downstreamRoomDocs().length;
          assert.equal(beforeDown, 0, 'denied bridge ops (incl. download) must not reach Super Agent');

          // Permission tool: employee allow-rule and ask paths must still deny during discussion.
          const toolDenied = [];
          for (const tool of [
            'mcp__vera-crm__approve_order',
            'WebFetch',
            'mcp__claude_ai_Gmail__send_email',
            'mcp__superagent_room__room_topic_summarize',
            'mcp__superagent_room__room_document_upload',
            'mcp__superagent_room__room_task_open',
          ]) {
            const res = await fetch(approver.url, {
              method: 'POST',
              headers: { authorization: 'Bearer ' + approver.secret, 'content-type': 'application/json' },
              body: JSON.stringify({ tool_name: tool, input: {} }),
            });
            toolDenied.push({ tool, ...(await res.json()) });
          }

          // Legal speak: read-only room list is allowed; one result delivered.
          const list = await post('list', {});
          assert.equal(list.status, 200);
          assert.equal(f.downstreamRoomDocs().length, 1);
          speakReports += 1;
          return { result: 'I prefer option A', bridgeDenied: denied, toolDenied };
        })(),
        cancel() {},
      };
    },
  });

  await f.wake('d-speak', 'your turn', { kind: 'discussion', discussionId: 'd-auth', discussionRole: 'speak' });
  await f.link.runNext();
  assert.equal(speakReports, 1);

  const report = f.requests.find(({ path, body }) => path.endsWith('/report') && body.body === 'I prefer option A');
  assert.ok(report, 'legal speak delivered once');
  assert.equal(f.requests.filter(({ path, body }) => path.endsWith('/report') && body.body === 'I prefer option A').length, 1);

  // Recover denials from the launch outcome via a second wake that inspects nothing — dig from launches by re-running logic:
  // The completed result is reported as the string only; re-check via a dedicated inspect launch is overkill.
  // Instead assert via a second discussion turn that records denials on the fixture.
});

test('speak seat unauthorized summary + nested start rejected; write allow-rules denied; speak still succeeds', async (t) => {
  process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '';
  t.after(() => { process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1'; });
  const seen = { bridge: [], tools: [], downstreamBeforeSpeak: 0, listStatus: 0 };
  const f = await seatFixture(t, 'claude-code', {
    policies: { p1: { mode: 'full', rules: { 'mcp__vera-crm__approve_order': 'allow', WebFetch: 'allow' } } },
    launch: (project, prompt, session, notify, approver, opts) => {
      notify?.({ session: session ?? 'disc-auth-2' });
      return {
        completed: (async () => {
          const { url, secret } = opts.roomDocs;
          const post = (op, body = {}) => fetch(`${url}/${op}`, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });

          for (const [op, expect] of [
            ['topic-summarize', 'discussion_not_summarizer'],
            ['topic-start', 'discussion_nested_start'],
            ['upload', 'discussion_speak_only'],
            ['download', 'discussion_speak_only'],
            ['task-open', 'discussion_speak_only'],
            ['external', 'discussion_speak_only'],
          ]) {
            const res = await post(op, { question: 'n', participants: ['A'], title: 't' });
            seen.bridge.push({ op, status: res.status, ...(await res.json()) });
            assert.equal(res.status, 403);
            assert.equal(seen.bridge.at(-1).error, expect);
          }
          seen.downstreamBeforeSpeak = f.downstreamRoomDocs().length;
          assert.equal(seen.downstreamBeforeSpeak, 0);

          for (const tool of ['mcp__superagent_room__room_topic_summarize', 'mcp__vera-crm__approve_order', 'WebFetch']) {
            const res = await (await fetch(approver.url, {
              method: 'POST',
              headers: { authorization: 'Bearer ' + approver.secret, 'content-type': 'application/json' },
              body: JSON.stringify({ tool_name: tool, input: {} }),
            })).json();
            seen.tools.push({ tool, ...res });
            assert.equal(res.behavior, 'deny');
            if (tool.includes('summarize')) assert.match(res.message, /summarizer/i);
            else assert.match(res.message, /speak-only/i);
          }

          const list = await post('list', {});
          seen.listStatus = list.status;
          assert.equal(list.status, 200);
          assert.equal(f.downstreamRoomDocs().length, 1);
          return { result: 'spoke once' };
        })(),
        cancel() {},
      };
    },
  });

  await f.wake('d2', 'round', { kind: 'discussion', discussionId: 'd-fix', discussionRole: 'speak' });
  await f.link.runNext();
  assert.equal(seen.listStatus, 200);
  assert.equal(seen.bridge.length, 6);
  assert.equal(seen.tools.length, 3);
  assert.equal(f.requests.filter(({ path, body }) => path.endsWith('/report') && body.body === 'spoke once').length, 1);
  assert.ok(DISCUSSION_NOT_SUMMARIZER);
  assert.ok(DISCUSSION_SPEAK_ONLY);
});

test('summarizer role may call topic-summarize on the bridge → group_discuss (one downstream)', async (t) => {
  process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '';
  t.after(() => { process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1'; });
  let summarizeStatus = 0;
  const f = await seatFixture(t, 'claude-code', {
    policies: { p1: { mode: 'standard' } },
    launch: (project, prompt, session, notify, approver, opts) => {
      notify?.({ session: session ?? 'disc-sum' });
      return {
        completed: (async () => {
          const res = await fetch(`${opts.roomDocs.url}/topic-summarize`, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + opts.roomDocs.secret, 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'We choose A' }),
          });
          summarizeStatus = res.status;
          const discuss = f.downstreamRoomDocs().filter(({ path }) => path.endsWith('/group-discuss'));
          assert.equal(discuss.length, 1);
          assert.equal(discuss[0].body.tool, 'group_discuss');
          assert.equal(discuss[0].body.action, 'summarize');
          assert.equal(discuss[0].body.id, 'd-sum');
          assert.equal(discuss[0].body.text, 'We choose A');
          // Still cannot write files / nest.
          const nested = await fetch(`${opts.roomDocs.url}/topic-start`, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + opts.roomDocs.secret, 'content-type': 'application/json' },
            body: JSON.stringify({ question: 'nested?', participants: ['A', 'B'] }),
          });
          assert.equal(nested.status, 403);
          const write = await (await fetch(approver.url, {
            method: 'POST',
            headers: { authorization: 'Bearer ' + approver.secret, 'content-type': 'application/json' },
            body: JSON.stringify({ tool_name: 'Write', input: { file_path: 'x', content: 'y' } }),
          })).json();
          assert.equal(write.behavior, 'deny');
          return { result: 'summary posted' };
        })(),
        cancel() {},
      };
    },
  });
  await f.wake('d-sum', 'sum up', { kind: 'discussion', discussionId: 'd-sum', discussionRole: 'summarize' });
  await f.link.runNext();
  assert.equal(summarizeStatus, 200);
});

test('T-10: wake speak → short session → group_discuss speak; whitelist holds; task resumes', async (t) => {
  process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '';
  t.after(() => { process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1'; });
  const f = await seatFixture(t, 'claude-code', {
    policies: { p1: { mode: 'full' } },
    launch: (project, prompt, session, notify, approver, opts) => {
      const id = session ?? `sess-${Date.now().toString(36)}`;
      f.launches.push({ prompt, session: id, opts });
      notify?.({ session: id });
      return {
        completed: (async () => {
          if (prompt.includes('discussion turn') || prompt.includes('Speak your view')) {
            // Whitelist: write denied during discussion.
            const denied = await (await fetch(approver.url, {
              method: 'POST',
              headers: { authorization: 'Bearer ' + approver.secret, 'content-type': 'application/json' },
              body: JSON.stringify({ tool_name: 'Write', input: { file_path: 'x', content: 'y' } }),
            })).json();
            assert.equal(denied.behavior, 'deny');
            // Explicit speak via bridge → group_discuss.
            const speak = await fetch(`${opts.roomDocs.url}/discuss-speak`, {
              method: 'POST',
              headers: { authorization: 'Bearer ' + opts.roomDocs.secret, 'content-type': 'application/json' },
              body: JSON.stringify({ text: 'I prefer option B' }),
            });
            assert.equal(speak.status, 200);
            // Summarize denied for speak role.
            const sum = await fetch(`${opts.roomDocs.url}/discuss-summarize`, {
              method: 'POST',
              headers: { authorization: 'Bearer ' + opts.roomDocs.secret, 'content-type': 'application/json' },
              body: JSON.stringify({ text: 'sneaky summary' }),
            });
            assert.equal(sum.status, 403);
            return { result: 'I prefer option B' };
          }
          return { result: `done:${id}` };
        })(),
        cancel() {},
      };
    },
  });

  await f.wake('task-A', 'implement feature', {});
  await f.link.runNext();
  const taskSession = (await f.state()).chats['p1|room-7']?.session;
  assert.ok(taskSession);

  await f.wake('disc-turn-1', 'what should we pick?', {
    kind: 'discussion', discussionId: 'D-42', discussionRole: 'speak',
    seatId: 'seat-coder', groupId: 'grp-7',
  });
  await f.link.runNext();

  const afterDisc = await f.state();
  assert.ok(afterDisc.chats['p1|discussion:D-42']?.session);
  assert.notEqual(afterDisc.chats['p1|discussion:D-42']?.session, taskSession);
  assert.equal(afterDisc.chats['p1|room-7']?.session, taskSession);

  const discussCalls = f.requests.filter(({ path }) => path.endsWith('/group-discuss'));
  // Bridge speak + finish auto-submit.
  assert.ok(discussCalls.length >= 2);
  for (const { body } of discussCalls) {
    assert.equal(body.tool, 'group_discuss');
    assert.equal(body.action, 'speak');
    assert.equal(body.id, 'D-42');
    assert.equal(body.groupId, 'grp-7');
    assert.equal(body.seatId, 'seat-coder');
    assert.match(body.text, /option B/);
  }
  assert.ok(f.requests.some(({ path, body }) => path.endsWith('/report') && body.body === 'I prefer option B'));

  await f.wake('task-A-2', 'continue the feature', {});
  await f.link.runNext();
  assert.equal(f.launches.at(-1).session, taskSession);
});

test('T-10: summarize finish submits group_discuss and resumes task session', async (t) => {
  let phase = 'task';
  const f = await seatFixture(t, 'codex', {
    policies: { p1: { mode: 'full' } },
    launch: (project, prompt, session, notify, approver, opts) => {
      const id = session ?? `sess-${Date.now().toString(36)}`;
      f.launches.push({ prompt, session: id, opts, mode: opts?.mode });
      notify?.({ session: id });
      return {
        completed: (async () => {
          if (phase === 'discuss') return { result: 'Conclusion: ship the LISTEN path.' };
          return { result: `done:${id}` };
        })(),
        cancel() {},
      };
    },
  });

  await f.wake('task-1', 'write code', {});
  await f.link.runNext();
  const taskSession = (await f.state()).chats['p1|room-7'].session;

  phase = 'discuss';
  await f.wake('d-sum-finish', 'sum up the thread', {
    kind: 'discussion', discussionId: 'D-99', discussionRole: 'summarize',
    seatId: 'seat-lead', groupId: 'grp-2',
  });
  await f.link.runNext();

  const discuss = f.requests.filter(({ path }) => path.endsWith('/group-discuss'));
  assert.equal(discuss.length, 1);
  assert.deepEqual(
    {
      tool: discuss[0].body.tool,
      action: discuss[0].body.action,
      id: discuss[0].body.id,
      text: discuss[0].body.text,
      groupId: discuss[0].body.groupId,
      seatId: discuss[0].body.seatId,
    },
    {
      tool: 'group_discuss',
      action: 'summarize',
      id: 'D-99',
      text: 'Conclusion: ship the LISTEN path.',
      groupId: 'grp-2',
      seatId: 'seat-lead',
    },
  );
  assert.notEqual((await f.state()).chats['p1|discussion:D-99']?.session, taskSession);

  phase = 'task';
  await f.wake('task-2', 'resume write', {});
  await f.link.runNext();
  assert.equal(f.launches.at(-1).session, taskSession);
});

test('isDiscussionJob helper', () => {
  assert.equal(isDiscussionJob({ kind: 'discussion', discussion: { id: 'x', role: 'speak' } }), true);
  assert.equal(isDiscussionJob({ kind: 'discussion' }), false);
  assert.equal(isDiscussionJob({ chat: 'room-7' }), false);
});
