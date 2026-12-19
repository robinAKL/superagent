/**
 * T-10 — group_wait → discussion wake → group_discuss; cursor confirm after speak;
 * disconnect between speak persist and cursor save must not double-speak or miss the next wake.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkerLink } from './link.mjs';
import {
  handleGroupWaitOnLink,
  reconnectSpeakPlan,
} from './group-discuss-flow.mjs';
import { readGroupCursor } from './group-cursors.mjs';

process.env.SUPERAGENT_BROWSER_DISABLED = '1';
process.env.SUPERAGENT_DESKTOP_DISABLED = '1';
process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1';
process.env.SUPERAGENT_LIVE_DISABLED = '1';

async function linkFixture(t, { speakTexts = {}, onGroupDiscuss } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'superagent-t10-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await writeFile(join(directory, 'fake.mjs'), 'console.log("unused")');
  const stateFile = join(directory, 'state.json');
  const requests = [];
  const speakCounts = new Map();
  const fetcher = async (url, init) => {
    const path = url.pathname;
    const body = JSON.parse(init.body);
    requests.push({ path, body });
    if (path.endsWith('/poll')) return Response.json({ events: [] });
    if (path.endsWith('/permissions')) return Response.json({ policies: { p1: { mode: 'full' } } });
    if (path.endsWith('/group-discuss')) {
      if (onGroupDiscuss) {
        const out = await onGroupDiscuss(body, speakCounts);
        if (out instanceof Response) return out;
        if (out?.error) return Response.json(out, { status: out.status ?? 409 });
      }
      const key = `${body.id}:${body.seatId}:${body.action}`;
      const n = (speakCounts.get(key) ?? 0) + 1;
      speakCounts.set(key, n);
      if (body.action === 'speak' && n > 1) {
        return Response.json({ error: 'discussion_not_your_turn', message: 'already spoke' }, { status: 409 });
      }
      return Response.json({ ok: true, discussion: { id: body.id, action: body.action, text: body.text } });
    }
    return Response.json({});
  };
  const launch = (project, prompt, session, notify) => {
    const id = session ?? `sess-${Date.now().toString(36)}`;
    notify?.({ session: id });
    const text = Object.entries(speakTexts).find(([needle]) => prompt.includes(needle))?.[1]
      ?? (prompt.includes('Sum up') ? 'Conclusion: ship LISTEN.' : 'Seat view A');
    return { completed: Promise.resolve({ result: text }), cancel() {} };
  };
  const link = new WorkerLink(
    { endpoint: 'http://127.0.0.1', stateFile, projects: { p1: { directory, executable: join(directory, 'fake.mjs'), agent: 'claude-code' } } },
    'test-token',
    { fetcher, launch, desktop: async () => 'available', discover: async () => null },
  );
  return {
    link, requests, speakCounts, stateFile, directory,
    state: async () => JSON.parse(await readFile(stateFile, 'utf8')),
  };
}

test('reconnectSpeakPlan: already_applied → confirm cursor', () => {
  assert.deepEqual(
    reconnectSpeakPlan({
      lastConfirmed: { after: 0, afterEvent: 0 },
      wait: { cursor: { after: 2, afterEvent: 5 }, discussions: [{ id: 'D-1', need: 'speak' }] },
      speakError: 'discussion_not_your_turn',
    }),
    { action: 'confirm_cursor', reason: 'already_applied', cursor: { after: 2, afterEvent: 5 } },
  );
});

test('T-10 flow: wait → speak → confirm cursor; task session key unused', async (t) => {
  const f = await linkFixture(t, { speakTexts: { 'your turn': 'Coder prefers LISTEN' } });
  const wait = {
    woken: true,
    discussions: [{ id: 'D-10', need: 'speak', round: 1, eventId: 3 }],
    cursor: { after: 4, afterEvent: 3 },
  };
  const out = await handleGroupWaitOnLink({
    link: f.link, groupId: 'g1', seatId: 'seat-coder', projectId: 'p1', wait,
  });
  assert.equal(out.confirmed, true);
  assert.deepEqual(out.cursor, { after: 4, afterEvent: 3, afterWork: 0 });
  assert.equal(out.ran.length, 1);
  const discuss = f.requests.filter(({ path }) => path.endsWith('/group-discuss'));
  assert.equal(discuss.length, 1);
  assert.equal(discuss[0].body.action, 'speak');
  assert.equal(discuss[0].body.id, 'D-10');
  assert.match(discuss[0].body.text, /LISTEN/);
  const st = await f.state();
  assert.deepEqual(st.groupCursors['g1|seat-coder'], { after: 4, afterEvent: 3, afterWork: 0 });
  assert.ok(st.chats['p1|g1|seat-coder|discussion:D-10']?.session);
});

test('T-10 disconnect: speak landed, cursor not saved → reconnect addressed-only confirms cursor, no re-speak', async (t) => {
  const f = await linkFixture(t, { speakTexts: { 'your turn': 'First round view' } });
  const wait1 = {
    woken: true,
    discussions: [{ id: 'D-22', need: 'speak', round: 1, eventId: 7 }],
    cursor: { after: 1, afterEvent: 7 },
  };
  // Crash between speak persist and cursor confirm.
  const crashed = await handleGroupWaitOnLink({
    link: f.link, groupId: 'g1', seatId: 'sA', projectId: 'p1', wait: wait1,
    hooks: { skipCursorConfirm: true },
  });
  assert.equal(crashed.confirmed, false);
  assert.deepEqual(f.link.groupCursor('g1', 'sA'), { after: 0, afterEvent: 0, afterWork: 0 });
  assert.equal(f.speakCounts.get('D-22:sA:speak'), 1);

  // Reconnect: server often returns addressed-only (empty discussions); confirm cursor, no speak replay.
  const wait2 = {
    woken: true,
    discussions: [],
    cursor: { after: 1, afterEvent: 8 },
  };
  const out = await handleGroupWaitOnLink({
    link: f.link, groupId: 'g1', seatId: 'sA', projectId: 'p1', wait: wait2,
  });
  assert.equal(out.confirmed, true);
  assert.equal(out.ran.length, 0);
  assert.deepEqual(out.cursor, { after: 1, afterEvent: 8, afterWork: 0 });
  assert.equal(f.speakCounts.get('D-22:sA:speak'), 1);
  const plan = reconnectSpeakPlan({
    lastConfirmed: { after: 0, afterEvent: 0 },
    wait: wait2,
  });
  assert.deepEqual(plan, { action: 'confirm_cursor', reason: 'addressed_only', cursor: { after: 1, afterEvent: 8 } });
});

test('reconnectSpeakPlan: discussion_not_summarizer is not already_applied', () => {
  assert.deepEqual(
    reconnectSpeakPlan({
      lastConfirmed: { after: 1, afterEvent: 2 },
      wait: { cursor: { after: 1, afterEvent: 3 }, discussions: [{ id: 'D-1', need: 'summarize' }] },
      speakError: 'discussion_not_summarizer',
    }),
    { action: 'run_wake', reason: 'replay_unconfirmed', cursor: { after: 1, afterEvent: 3 } },
  );
});

test('T-10: after confirm, next wait with advanced cursor can still wake summarize', async (t) => {
  const f = await linkFixture(t, {
    speakTexts: { 'your turn': 'Round view', 'Sum up': 'Final: use NOTIFY + cursor.' },
  });
  await handleGroupWaitOnLink({
    link: f.link, groupId: 'g1', seatId: 'sB', projectId: 'p1',
    wait: {
      woken: true,
      discussions: [{ id: 'D-30', need: 'speak', round: 2, eventId: 10 }],
      cursor: { after: 5, afterEvent: 10 },
    },
  });
  assert.deepEqual(f.link.groupCursor('g1', 'sB'), { after: 5, afterEvent: 10, afterWork: 0 });

  const sum = await handleGroupWaitOnLink({
    link: f.link, groupId: 'g1', seatId: 'sB', projectId: 'p1',
    wait: {
      woken: true,
      discussions: [{ id: 'D-30', need: 'summarize', round: 2, eventId: 14 }],
      cursor: { after: 5, afterEvent: 14 },
    },
  });
  assert.equal(sum.confirmed, true);
  assert.deepEqual(sum.cursor, { after: 5, afterEvent: 14, afterWork: 0 });
  const actions = f.requests.filter(({ path }) => path.endsWith('/group-discuss')).map(({ body }) => body.action);
  assert.deepEqual(actions, ['speak', 'summarize']);
  assert.match(
    f.requests.find(({ body }) => body.action === 'summarize').body.text,
    /NOTIFY/,
  );
});

test('WorkerLink.enqueueWake + confirmGroupCursor round-trip via state file', async (t) => {
  const f = await linkFixture(t);
  f.link.enqueueWake({
    roomTaskId: 'disc:D-1:speak:r1:1',
    projectId: 'p1',
    prompt: 'It is your turn in the discussion. Speak your view.',
    kind: 'discussion',
    discussionId: 'D-1',
    discussionRole: 'speak',
    groupId: 'g9',
    seatId: 's1',
  });
  await f.link.runNext();
  await f.link.confirmGroupCursor('g9', 's1', { after: 9, afterEvent: 2 });
  const st = await f.state();
  assert.deepEqual(readGroupCursor(st, 'g9', 's1'), { after: 9, afterEvent: 2, afterWork: 0 });
});

test('group_wait never reports a synthetic task or confirms a missing receipt', async (t) => {
  const f = await linkFixture(t, { onGroupDiscuss: () => ({ error: 'discussion_not_summarizer', status: 409 }) });
  const wait = { woken: true, discussions: [{ id: 'D-07', need: 'summarize', round: 0, eventId: 7 }], cursor: { after: 2, afterEvent: 7 } };
  await assert.rejects(f.link.handleGroupWait('g7', 's1', wait));
  assert.deepEqual(f.link.groupCursor('g7', 's1'), { after: 0, afterEvent: 0, afterWork: 0 });
  assert.ok(f.requests.some(r => r.path.endsWith('/group-discuss')));
  assert.ok(!f.requests.some(r => r.path.includes('/room-tasks/')));
});

test('T-43: @ask-only batch runs seq before cursor confirm', async () => {
  const actions = [];
  let c = { after: 6, afterEvent: 8, afterWork: 0 };
  const link = {
    runGroupTurn: async (wake) => { actions.push(wake.message?.seq ?? wake.discussionId); },
    groupCursor: () => c,
    confirmGroupCursor: async (_g, _s, v) => { c = v; return v; },
    saveGroupPending: async () => {},
  };
  const wait = {
    woken: true,
    addressed: [{ seq: 7, id: 'm7', action: 'ask', body: 'question', authorSeatId: 'x' }],
    discussions: [],
    cursor: { after: 7, afterEvent: 8 },
  };
  const r = await handleGroupWaitOnLink({ link, groupId: 'g', seatId: 's', projectId: 'p1', wait });
  assert.deepEqual(actions, [7]);
  assert.equal(r.confirmed, true);
  assert.equal(r.cursor.after, 7);
});
