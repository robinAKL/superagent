/**
 * T-44: Worker Link device bridge — group-inbox / group-send / group-task / group-doc
 * plus group-discuss list/start. Memory store only (local, no deploy).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { bindDocStore, MemoryDocStore } from '../src/modules/groups/docs.js';
import { MemoryGroupStore } from '../src/modules/groups/store.js';
import { registerWorker, resetWorkers, workersState } from '../src/modules/workers/index.js';

const T = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const as = (user: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${T}` });

describe('T-44 worker-link group bridge', () => {
  let app: FastifyInstance;
  let g = '';
  let tmpRoot = '';
  const seat: Record<string, string> = {};
  const tok: Record<string, string> = {};
  const wid: Record<string, string> = {};
  let now = Date.UTC(2026, 11, 19, 12, 0, 0);

  const auth = (who: string) => ({ authorization: `Bearer ${tok[who]}` });
  const post = (who: string, action: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/worker-link/room-documents/${action}`,
      headers: { ...auth(who), 'content-type': 'application/json' },
      payload,
    });

  beforeAll(async () => {
    bindGroupStore(new MemoryGroupStore());
    bindDocStore(new MemoryDocStore());
    resetWorkers();
    workersState.now = () => now;
    app = await buildApp({ auth: { mode: 'dev', platformTenantId: T } });
    tmpRoot = await mkdtemp(join(tmpdir(), 'sa-t44-'));

    const created = await app.inject({
      method: 'POST', url: '/api/v1/groups/', headers: as('alice'),
      payload: { name: 'T-44 bridge', mode: 'open', displayName: 'Alice' },
    });
    expect(created.statusCode, created.body).toBe(201);
    g = created.json().group.id;
    seat.Alice = created.json().seat.id;

    for (const [name, owner] of [['Coder', 'cody'], ['Reviewer', 'rita']] as const) {
      const { worker, token } = await registerWorker(
        workersState.registry,
        { tenantId: T, name: `${name}-box`, kind: 'link', capabilities: { kinds: [], agents: ['claude-code'] }, createdBy: owner },
        now,
      );
      tok[name] = token;
      wid[name] = worker.id;
      await app.inject({
        method: 'POST', url: '/api/v1/worker-link/heartbeat',
        headers: { authorization: `Bearer ${token}` }, payload: {},
      });
      const admin = await app.inject({
        method: 'POST', url: `/api/v1/groups/${g}/seats`,
        headers: as('root', 'admin'),
        payload: {
          kind: 'agent', displayName: name, adapter: 'claude-code', ownerUserId: owner,
          deviceId: worker.id, workspacePath: tmpRoot,
        },
      });
      expect(admin.statusCode, admin.body).toBe(201);
      seat[name] = admin.json().seat.id;
    }
  });

  afterAll(async () => {
    await app.close();
    bindGroupStore(new MemoryGroupStore());
    bindDocStore(new MemoryDocStore());
    resetWorkers();
  });

  // —— group-inbox ——
  it('group-inbox: positive + stolen seat 403 + missing seat 404', async () => {
    const ask = await post('Coder', 'group-send', {
      groupId: g, seatId: seat.Coder, text: '@Reviewer ping', kind: 'ask', clientMessageId: 't44-ask-1',
    });
    expect(ask.statusCode, ask.body).toBe(200);

    const ok = await post('Reviewer', 'group-inbox', { groupId: g, seatId: seat.Reviewer, after: 0 });
    expect(ok.statusCode, ok.body).toBe(200);
    const body = ok.json();
    expect(body.seat.id).toBe(seat.Reviewer);
    expect(body.addressed.some((m: { seq: number }) => m.seq === ask.json().message.seq)).toBe(true);
    expect(body.taskInbox).toBeTruthy();
    expect(body.nextAction).toBeTruthy();

    const stolen = await post('Coder', 'group-inbox', { groupId: g, seatId: seat.Reviewer, after: 0 });
    expect(stolen.statusCode).toBe(403);
    expect(stolen.json().error).toBe('forbidden');

    const missing = await post('Coder', 'group-inbox', { groupId: g, seatId: 'seat_does_not_exist', after: 0 });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('not_found');
  });

  // —— group-send ——
  it('group-send: assign idempotent, non-assign+task 400, duplicate wakes empty', async () => {
    const req = {
      groupId: g, seatId: seat.Coder, kind: 'assign', clientMessageId: 't44-assign-1',
      text: '@Reviewer please review bridge',
      task: { title: 'Bridge review', dod: 'tests green', owner: 'Reviewer', verifier: 'Coder', requiresPlanStart: false },
    };
    const first = await post('Coder', 'group-send', req);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().duplicate).toBe(false);
    expect(first.json().task?.id).toBeTruthy();
    expect(first.json().wakes.length).toBeGreaterThan(0);
    const taskId = first.json().task.id as string;

    const retry = await post('Coder', 'group-send', req);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBe(true);
    expect(retry.json().task.id).toBe(taskId);
    expect(retry.json().wakes).toEqual([]);

    const bad = await post('Coder', 'group-send', {
      groupId: g, seatId: seat.Coder, kind: 'ask', clientMessageId: 't44-ask-task',
      text: '@Reviewer with rogue task',
      task: { title: 'Nope', owner: 'Reviewer', verifier: 'Coder' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('invalid');

    const list = await post('Coder', 'group-task', { groupId: g, seatId: seat.Coder, action: 'list' });
    expect(list.json().tasks.filter((t: { id: string }) => t.id === taskId)).toHaveLength(1);
  });

  // —— group-task ——
  it('group-task: claim/submit/verify + self-verify refused + cross-device 403', async () => {
    const assign = await post('Coder', 'group-send', {
      groupId: g, seatId: seat.Coder, kind: 'assign', clientMessageId: 't44-task-flow',
      text: 'Do the work',
      task: { title: 'T44 flow', dod: 'checks', owner: 'Coder', verifier: 'Reviewer', requiresPlanStart: false },
    });
    expect(assign.statusCode, assign.body).toBe(200);
    const id = assign.json().task.id as string;

    const claimed = await post('Coder', 'group-task', { groupId: g, seatId: seat.Coder, action: 'claim', id });
    expect(claimed.statusCode, claimed.body).toBe(200);
    expect(claimed.json().task.state).toBe('in_progress');

    const submitted = await post('Coder', 'group-task', {
      groupId: g, seatId: seat.Coder, action: 'submit', id,
      fileListing: 'a.txt', fileExcerpt: 'ok', checks: 'bridge path works',
    });
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(submitted.json().task.state).toBe('awaiting_review');
    expect(submitted.json().wakes.some((w: { seatId: string }) => w.seatId === seat.Reviewer)).toBe(true);

    const self = await post('Coder', 'group-task', {
      groupId: g, seatId: seat.Coder, action: 'verify', id, verdict: 'done', note: 'self',
    });
    expect(self.statusCode).toBe(400);
    expect(self.json().error).toMatch(/self_verify|forbidden|invalid/);

    const noNote = await post('Reviewer', 'group-task', {
      groupId: g, seatId: seat.Reviewer, action: 'verify', id, verdict: 'done',
    });
    expect(noNote.statusCode).toBe(400);

    const done = await post('Reviewer', 'group-task', {
      groupId: g, seatId: seat.Reviewer, action: 'verify', id, verdict: 'done', note: 'looks good',
    });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().task.state).toBe('done');

    const stolen = await post('Coder', 'group-task', {
      groupId: g, seatId: seat.Reviewer, action: 'list',
    });
    expect(stolen.statusCode).toBe(403);
  });

  // —— group-doc ——
  it('group-doc: >16KB chunked read + writeback preserves content; stale rev 409; freeze blocked', async () => {
    const marker = 'T44-DOC-MARKER-END';
    const big = `# Big\n${'x'.repeat(20_000)}\n${marker}`;
    expect(Buffer.byteLength(big, 'utf8')).toBeGreaterThan(16 * 1024);

    const created = await post('Coder', 'group-doc', {
      groupId: g, seatId: seat.Coder, action: 'write', slug: 't44-big',
      content: big, summary: 'large', idempotencyKey: 't44-doc-create',
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().document.rev).toBe(1);

    // Reassemble via sliced reads (16 KB cap).
    let start = 1;
    const parts: string[] = [];
    let totalLines = 0;
    for (let i = 0; i < 20; i++) {
      const slice = await post('Coder', 'group-doc', {
        groupId: g, seatId: seat.Coder, action: 'read', slug: 't44-big', startLine: start,
      });
      expect(slice.statusCode, slice.body).toBe(200);
      const sc = slice.json();
      totalLines = sc.totalLines;
      parts.push(sc.text);
      if (!sc.truncated || sc.endLine >= totalLines) break;
      start = sc.endLine + 1;
    }
    const reassembled = parts.join('\n');
    expect(reassembled).toBe(big);
    expect(reassembled.endsWith(marker)).toBe(true);

    const stale = await post('Coder', 'group-doc', {
      groupId: g, seatId: seat.Coder, action: 'write', slug: 't44-big',
      content: reassembled + '\nextra', expectedRev: 0, idempotencyKey: 't44-doc-stale',
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toBe('conflict');

    const writeback = await post('Coder', 'group-doc', {
      groupId: g, seatId: seat.Coder, action: 'write', slug: 't44-big',
      content: reassembled, expectedRev: 1, summary: 'round-trip', idempotencyKey: 't44-doc-wb',
    });
    expect(writeback.statusCode, writeback.body).toBe(200);
    expect(writeback.json().document.rev).toBe(2);

    // Full re-read after writeback.
    start = 1;
    const parts2: string[] = [];
    for (let i = 0; i < 20; i++) {
      const slice = await post('Coder', 'group-doc', {
        groupId: g, seatId: seat.Coder, action: 'read', slug: 't44-big', startLine: start,
      });
      const sc = slice.json();
      parts2.push(sc.text);
      if (!sc.truncated || sc.endLine >= sc.totalLines) break;
      start = sc.endLine + 1;
    }
    expect(parts2.join('\n')).toBe(reassembled);

    const freeze = await post('Coder', 'group-doc', {
      groupId: g, seatId: seat.Coder, action: 'freeze', slug: 't44-big',
    });
    expect(freeze.statusCode).toBe(403);

    const stolen = await post('Reviewer', 'group-doc', {
      groupId: g, seatId: seat.Coder, action: 'list',
    });
    expect(stolen.statusCode).toBe(403);
  });

  // —— group-discuss list/start ——
  it('group-discuss: list/start positive; decide blocked; wrong seat 403', async () => {
    const start = await post('Coder', 'group-discuss', {
      groupId: g, seatId: seat.Coder, action: 'start',
      question: 'T-44 discuss bridge?',
      participants: ['Coder', 'Reviewer'],
      summarizer: 'Reviewer',
      rounds: 1,
      minutes: 10,
      clientMessageId: 't44-discuss-1',
    });
    expect(start.statusCode, start.body).toBe(200);
    expect(start.json().createsTask).toBe(false);
    expect(start.json().discussion.id).toBeTruthy();
    const id = start.json().discussion.id as string;

    const list = await post('Coder', 'group-discuss', { groupId: g, seatId: seat.Coder, action: 'list' });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().discussions.some((d: { id: string }) => d.id === id)).toBe(true);

    const decide = await post('Coder', 'group-discuss', {
      groupId: g, seatId: seat.Coder, action: 'decide', id, option: 1,
    });
    expect(decide.statusCode).toBe(403);

    const stolen = await post('Coder', 'group-discuss', {
      groupId: g, seatId: seat.Reviewer, action: 'list',
    });
    expect(stolen.statusCode).toBe(403);
  });
});
