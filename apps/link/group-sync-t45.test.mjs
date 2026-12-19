/**
 * T-45 — Link groupSync subscribe/unsubscribe, 401 stop, dual-consume with legacy poll.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkerLink } from './link.mjs';

const fakeAgent = `import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2] || 'out', JSON.stringify(process.argv));
`;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'sa-t45-link-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const executable = join(directory, 'fake.mjs');
  await writeFile(executable, fakeAgent);
  const stateFile = join(directory, 'state.json');
  const events = [];
  const waits = [];
  const control = {
    waitResponses: [],
    waitErrors: [],
    heartbeats: [],
  };
  const fetcher = async (url, init) => {
    const path = url.pathname;
    const body = JSON.parse(init.body);
    if (path.endsWith('/poll')) {
      return Response.json({ events: events.filter((e) => e.seq > body.since) });
    }
    if (path.endsWith('/heartbeat')) {
      control.heartbeats.push(body);
      return Response.json({ status: 'online', at: Date.now(), capabilities: {} });
    }
    if (path.endsWith('/room-documents/group-wait')) {
      waits.push(body);
      if (control.waitErrors.length) {
        const err = control.waitErrors.shift();
        return Response.json({ error: err.error ?? 'bad_worker_token' }, { status: err.status ?? 401 });
      }
      if (control.waitResponses.length) {
        return Response.json(control.waitResponses.shift());
      }
      // No queued response: hold like a real long-poll until the subscription is aborted.
      await new Promise((_, reject) => {
        const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (init.signal?.aborted) return fail();
        init.signal?.addEventListener('abort', fail, { once: true });
      });
    }
    if (path.includes('/room-tasks/')) return Response.json({});
    if (path.endsWith('/permissions')) return Response.json({ policies: {} });
    if (path.endsWith('/run-events')) return Response.json({ accepted: 0 });
    return Response.json({});
  };
  const config = {
    endpoint: 'http://127.0.0.1',
    stateFile,
    projects: { p1: { directory, executable, agent: 'codex' } },
  };
  return {
    make: () => new WorkerLink(config, 'test-token', {
      fetcher,
      launch: () => ({ completed: Promise.resolve({ result: 'ok' }), cancel() {} }),
      sleep: async () => {},
      desktop: async () => 'available',
    }),
    events,
    waits,
    control,
    wake: (seq, prompt, roomId = 'g1') => events.push({
      seq, kind: 'wake',
      payload: { roomTaskId: `poll-task-${seq}`, projectId: 'p1', prompt, room: { id: roomId }, attempt: 0 },
    }),
    state: async () => JSON.parse(await readFile(stateFile, 'utf8')),
  };
}

test('T-45 groupSync: add/remove listeners; empty stops; missing keeps poll; unknown project skipped', async (t) => {
  const f = await fixture(t);
  const link = f.make();
  const ac = new AbortController();
  t.after(() => ac.abort());

  // Missing groupSync → no subscriptions (legacy poll only).
  link.applyGroupSync(undefined, ac.signal);
  assert.equal(link.groupSubscriptionCount(), 0);

  // Unknown projectId must not fall back to p1.
  link.applyGroupSync({
    protocol: 2, revision: 1, assignments: [
      { groupId: 'g1', seatId: 's1', projectId: 'no-such-project', startCursor: { after: 0, afterEvent: 0, afterWork: 0 } },
    ],
  }, ac.signal);
  assert.equal(link.groupSubscriptionCount(), 0);

  // Valid assignment starts one subscription; startCursor seeds local cursor.
  f.control.waitResponses.push({
    woken: false, timedOut: true, addressed: [], discussions: [], work: [],
    cursor: { after: 0, afterEvent: 0, afterWork: 0 }, waitedMs: 1,
  });
  link.applyGroupSync({
    protocol: 2, revision: 2, assignments: [
      { groupId: 'g1', seatId: 's1', projectId: 'p1', startCursor: { after: 5, afterEvent: 2, afterWork: 1 } },
    ],
  }, ac.signal);
  assert.equal(link.groupSubscriptionCount(), 1);
  assert.equal(link.isGroupSubscribed('g1'), true);
  assert.deepEqual(link.groupCursor('g1', 's1'), { after: 5, afterEvent: 2, afterWork: 1 });

  // Empty assignments stop all (also ends the wait loop so the test process can exit).
  link.applyGroupSync({ protocol: 2, revision: 3, assignments: [] }, ac.signal);
  assert.equal(link.groupSubscriptionCount(), 0);
  assert.equal(link.isGroupSubscribed('g1'), false);
  ac.abort();
});

test('T-45: wait 401 stops that subscription', async (t) => {
  const f = await fixture(t);
  const link = f.make();
  const ac = new AbortController();
  t.after(() => ac.abort());

  f.control.waitErrors.push({ status: 401, error: 'bad_worker_token' });
  link.applyGroupSync({
    protocol: 2, revision: 10, assignments: [
      { groupId: 'g1', seatId: 's1', projectId: 'p1', startCursor: { after: 0, afterEvent: 0, afterWork: 0 } },
    ],
  }, ac.signal);
  assert.equal(link.groupSubscriptionCount(), 1);

  // Let the subscription hit 401 and tear itself down.
  for (let i = 0; i < 80 && link.groupSubscriptionCount() > 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(link.groupSubscriptionCount(), 0);
  assert.equal(f.waits.length >= 1, true);
  ac.abort();
});

test('T-45: same group work is not double-consumed by poll + groupSync', async (t) => {
  const f = await fixture(t);
  const link = f.make();
  const ac = new AbortController();
  t.after(() => ac.abort());

  // Hold the wait loop idle while we inject a poll wake.
  f.control.waitResponses.push({
    woken: false, timedOut: true, addressed: [], discussions: [], work: [],
    cursor: { after: 0, afterEvent: 0, afterWork: 0 }, waitedMs: 1,
  });
  link.applyGroupSync({
    protocol: 2, revision: 20, assignments: [
      { groupId: 'g1', seatId: 's1', projectId: 'p1', startCursor: { after: 0, afterEvent: 0, afterWork: 0 } },
    ],
  }, ac.signal);
  assert.equal(link.isGroupSubscribed('g1'), true);

  f.wake(1, 'Legacy poll wake for g1', 'g1');
  // Non-group wake (no room) must still be consumed by legacy poll.
  f.events.push({
    seq: 2, kind: 'wake',
    payload: { roomTaskId: 'solo-task', projectId: 'p1', prompt: 'Solo device task', attempt: 0 },
  });
  await link.poll(undefined, 0);

  const state = await f.state();
  assert.equal(state.jobs.some((j) => j.id === 'poll-task-1'), false, 'subscribed group poll wake must be skipped');
  assert.equal(state.jobs.some((j) => j.id === 'solo-task'), true, 'non-group poll wake still runs');
  assert.equal(state.cursor, 2);

  // Another legacy wake for the same subscribed group is also skipped (only one consumption channel).
  f.wake(3, 'Repeat legacy wake for g1', 'g1');
  await link.poll(undefined, 0);
  const after = await f.state();
  assert.equal(after.jobs.filter((j) => String(j.id).startsWith('poll-task-')).length, 0);
  assert.equal(after.jobs.some((j) => j.id === 'solo-task'), true);
  assert.equal(after.cursor, 3);

  link.applyGroupSync({ protocol: 2, revision: 21, assignments: [] }, ac.signal);
  ac.abort();
});
