import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { WorkerLink } from './link.mjs';

// Two employees on one computer, each started once per message (live clients are in live.test.mjs).
process.env.SUPERAGENT_LIVE_DISABLED = '1';
process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '';
process.env.SUPERAGENT_BROWSER_DISABLED = '1';
process.env.SUPERAGENT_DESKTOP_DISABLED = '1';

/** What a task's browser tool asks Link before it drives the employees' browser. */
async function claim(roomDocs, resource = 'browser') {
  const response = await fetch(`${roomDocs.url}/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + roomDocs.secret }, body: JSON.stringify({ resource }),
  });
  return response.json();
}

test('one employee on a long task does not keep another from working; the browser goes to one task at a time', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'superagent-both-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(root, 'ops'));
  await mkdir(join(root, 'dev'));
  const events = [];
  const reports = [];
  const busy = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.pathname.endsWith('/poll')) { await delay(20); return Response.json({ events: events.filter((event) => event.seq > body.since) }); }
    if (url.pathname.endsWith('/permissions')) return Response.json({ policies: {} });
    if (url.pathname.endsWith('/heartbeat') && typeof body.busy === 'boolean') busy.push(body.busy);
    if (url.pathname.endsWith('/report')) reports.push(body.body);
    return Response.json({});
  };
  let finishLong;
  const longDone = new Promise((resolve) => { finishLong = resolve; });
  const claims = {};
  const launch = (project, prompt, session, notify, approver, { roomDocs } = {}) => ({
    completed: (async () => {
      const task = prompt.split('\n')[0];
      claims[task] = await claim(roomDocs);
      if (task === '设置 YouTube 频道') await longDone;
      return { result: `${task}：完成` };
    })(),
    cancel() {},
  });
  const projects = {
    operations: { directory: join(root, 'ops'), executable: join(root, 'codex.exe'), agent: 'codex' },
    developer: { directory: join(root, 'dev'), executable: join(root, 'claude.exe'), agent: 'claude-code' },
  };
  const link = new WorkerLink({ endpoint: 'http://127.0.0.1', stateFile: join(root, 'state.json'), workspaceRoot: root, projects }, 'test-token', {
    fetcher, launch, desktop: async () => 'available', discover: async () => null, openBrowser: () => 'opened', signInRequest: () => null,
  });
  const wake = (seq, id, projectId, prompt) => events.push({ seq, kind: 'wake', payload: { roomTaskId: id, projectId, prompt } });
  const stop = new AbortController();
  const running = link.start(stop.signal);
  t.after(async () => { stop.abort(); finishLong(); await running.catch(() => {}); });

  wake(1, 'task_793', 'operations', '设置 YouTube 频道');
  for (let i = 0; i < 100 && !claims['设置 YouTube 频道']; i++) await delay(20);
  assert.deepEqual(claims['设置 YouTube 频道'], { granted: true });

  // developer is asked something while operations is busy: it answers now, not after the long task.
  wake(2, 'task_798', 'developer', '看看卡住了吗');
  for (let i = 0; i < 200 && !reports.includes('看看卡住了吗：完成'); i++) await delay(20);
  assert.deepEqual(reports, ['看看卡住了吗：完成']);
  // ... but the employees' browser stays with operations' task, which is using it.
  assert.deepEqual(claims['看看卡住了吗'], { granted: false, busyWith: '设置 YouTube 频道' });
  // Super Agent still hears this computer is busy: operations is working.
  assert.equal(busy.at(-1), true);

  finishLong();
  for (let i = 0; i < 200 && reports.length < 2; i++) await delay(20);
  assert.deepEqual(reports, ['看看卡住了吗：完成', '设置 YouTube 频道：完成']);
  // Once that task is over, the browser is free for the next.
  wake(3, 'task_800', 'developer', '打开网页');
  for (let i = 0; i < 200 && reports.length < 3; i++) await delay(20);
  assert.deepEqual(claims['打开网页'], { granted: true });
  assert.equal(busy.at(-1), false);
});
