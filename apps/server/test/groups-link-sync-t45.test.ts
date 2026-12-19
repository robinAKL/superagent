/**
 * T-45: device-bridge e2e (assign→claim/submit→verify via group-wait work[])
 * + auth regression + heartbeat groupSync snapshot.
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
import { runtimeState } from '../src/modules/runtime/index.js';

const T = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const as = (user: string, roles = 'employee', tenant = T) => ({ 'x-dev-user': `${user}|${roles}||${tenant}` });

describe('T-45 Link groupSync + device-bridge e2e + auth', () => {
  let app: FastifyInstance;
  let g = '';
  let tmpRoot = '';
  const seat: Record<string, string> = {};
  const tok: Record<string, string> = {};
  const wid: Record<string, string> = {};
  let now = Date.UTC(2026, 11, 19, 14, 0, 0);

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
    tmpRoot = await mkdtemp(join(tmpdir(), 'sa-t45-'));

    const created = await app.inject({
      method: 'POST', url: '/api/v1/groups/', headers: as('alice'),
      payload: { name: 'T-45 sync', mode: 'open', displayName: 'Alice' },
    });
    expect(created.statusCode, created.body).toBe(201);
    g = created.json().group.id;
    seat.Alice = created.json().seat.id;

    for (const [name, owner, agent] of [
      ['Coder', 'cody', 'claude-code'],
      ['Reviewer', 'rita', 'claude-code'],
    ] as const) {
      const { worker, token } = await registerWorker(
        workersState.registry,
        {
          tenantId: T, name: `${name}-t45`, kind: 'link',
          capabilities: { kinds: ['knowledge.parse'], agents: [agent] },
          createdBy: owner,
        },
        now,
      );
      tok[name] = token;
      wid[name] = worker.id;
      await app.inject({
        method: 'POST', url: '/api/v1/worker-link/heartbeat',
        headers: { authorization: `Bearer ${token}` },
        payload: {
          groupProtocol: 2,
          capabilities: {
            agents: [agent],
            projects: [{ id: `proj-${name}`, name: name, agent }],
          },
        },
      });
      const admin = await app.inject({
        method: 'POST', url: `/api/v1/groups/${g}/seats`,
        headers: as('root', 'admin'),
        payload: {
          kind: 'agent', displayName: name, adapter: agent, ownerUserId: owner,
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

  it('e2e: assign → Coder wait/claim/submit → Reviewer wait(no chat)/verify via device bridge', async () => {
    const assigned = await post('Coder', 'group-send', {
      groupId: g, seatId: seat.Coder, kind: 'assign', clientMessageId: 't45-e2e-assign',
      text: 'Do the T45 work',
      task: {
        title: 'T45 e2e', dod: 'claim submit verify via bridge',
        owner: 'Coder', verifier: 'Reviewer', requiresPlanStart: false,
      },
    });
    expect(assigned.statusCode, assigned.body).toBe(200);
    expect(assigned.json().duplicate).toBe(false);
    const taskId = assigned.json().task.id as string;
    expect(taskId).toBeTruthy();

    // B (Coder) woken by work[] without relying on chat inbox alone.
    const waitOwner = await post('Coder', 'group-wait', {
      groupId: g, seatId: seat.Coder, after: 0, afterEvent: 0, afterWork: 0, timeoutMs: 1000,
    });
    expect(waitOwner.statusCode, waitOwner.body).toBe(200);
    const ownerBody = waitOwner.json();
    expect(ownerBody.woken).toBe(true);
    expect(ownerBody.work.some((w: { taskId?: string; cause?: string }) => w.taskId === taskId && w.cause === 'assign')).toBe(true);

    const claimed = await post('Coder', 'group-task', {
      groupId: g, seatId: seat.Coder, action: 'claim', id: taskId,
    });
    expect(claimed.statusCode, claimed.body).toBe(200);
    expect(claimed.json().task.state).toBe('in_progress');

    const submitted = await post('Coder', 'group-task', {
      groupId: g, seatId: seat.Coder, action: 'submit', id: taskId,
      fileListing: 't45.txt', fileExcerpt: 'done', checks: 'e2e bridge path',
    });
    expect(submitted.statusCode, submitted.body).toBe(200);
    expect(submitted.json().task.state).toBe('awaiting_review');
    expect(submitted.json().wakes.some((w: { seatId: string }) => w.seatId === seat.Reviewer)).toBe(true);

    // Reviewer woken with NO new chat — only work[] (submit cause).
    const waitRev = await post('Reviewer', 'group-wait', {
      groupId: g, seatId: seat.Reviewer, after: 0, afterEvent: 0, afterWork: 0, timeoutMs: 1000,
    });
    expect(waitRev.statusCode, waitRev.body).toBe(200);
    const revBody = waitRev.json();
    expect(revBody.woken).toBe(true);
    expect(revBody.addressed.length).toBe(0);
    expect(revBody.work.some((w: { taskId?: string; cause?: string }) => w.taskId === taskId && w.cause === 'submit')).toBe(true);

    const verified = await post('Reviewer', 'group-task', {
      groupId: g, seatId: seat.Reviewer, action: 'verify', id: taskId,
      verdict: 'done', note: 'e2e evidence ok',
    });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json().task.state).toBe('done');
  });

  it('heartbeat groupProtocol=2 returns groupSync assignments for bound seats', async () => {
    const hb = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/heartbeat',
      headers: auth('Coder'),
      payload: {
        groupProtocol: 2,
        capabilities: {
          agents: ['claude-code'],
          projects: [{ id: 'proj-Coder', name: 'Coder', agent: 'claude-code' }],
        },
      },
    });
    expect(hb.statusCode, hb.body).toBe(200);
    const body = hb.json();
    expect(body.groupSync?.protocol).toBe(2);
    expect(Array.isArray(body.groupSync?.assignments)).toBe(true);
    const mine = body.groupSync.assignments.find(
      (a: { groupId: string; seatId: string }) => a.groupId === g && a.seatId === seat.Coder,
    );
    expect(mine).toBeTruthy();
    expect(mine.projectId).toBe('proj-Coder');
    expect(mine.startCursor).toEqual({ after: 0, afterEvent: 0, afterWork: 0 });

    // Without groupProtocol → no groupSync field (legacy poll path).
    const legacy = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/heartbeat',
      headers: auth('Coder'),
      payload: {},
    });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().groupSync).toBeUndefined();
  });

  it('auth regression: cross-tenant, cross-device, removed seat, revoked wait 401, stale attempt', async () => {
    // 1) Cross-tenant worker cannot use this group's seats.
    const { worker: foreign, token: foreignTok } = await registerWorker(
      workersState.registry,
      { tenantId: OTHER, name: 'foreign-t45', kind: 'link', capabilities: { kinds: [], agents: ['claude-code'] }, createdBy: 'spy' },
      now,
    );
    void foreign;
    const crossTenant = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/room-documents/group-inbox',
      headers: { authorization: `Bearer ${foreignTok}`, 'content-type': 'application/json' },
      payload: { groupId: g, seatId: seat.Coder, after: 0 },
    });
    expect([403, 404]).toContain(crossTenant.statusCode);

    // 2) Cross-device: Coder token + Reviewer seat → 403.
    const crossDevice = await post('Coder', 'group-inbox', { groupId: g, seatId: seat.Reviewer, after: 0 });
    expect(crossDevice.statusCode).toBe(403);

    // 3) Removed seat → 404 (use a fake seat id that was never in the group, plus a real remove cycle).
    const ghost = await app.inject({
      method: 'POST', url: `/api/v1/groups/${g}/seats`,
      headers: as('alice', 'owner'),
      payload: {
        kind: 'agent', displayName: 'Temp45', adapter: 'claude-code', ownerUserId: 'alice',
        deviceId: wid.Coder, workspacePath: tmpRoot,
      },
    });
    expect(ghost.statusCode, ghost.body).toBe(201);
    const tempSeat = ghost.json().seat.id as string;
    const removed = await app.inject({
      method: 'DELETE', url: `/api/v1/groups/${g}/seats/${tempSeat}`,
      headers: as('alice', 'owner'),
    });
    expect(removed.statusCode, removed.body).toBe(200);
    const afterRemove = await post('Coder', 'group-wait', {
      groupId: g, seatId: tempSeat, after: 0, afterEvent: 0, afterWork: 0, timeoutMs: 1000,
    });
    expect(afterRemove.statusCode).toBe(404);

    // 4) Revoked device → group-wait returns 401 (Link must stop that subscription).
    const { worker: doomed, token: doomedTok } = await registerWorker(
      workersState.registry,
      { tenantId: T, name: 'doomed-t45', kind: 'link', capabilities: { kinds: [], agents: ['claude-code'] }, createdBy: 'alice' },
      now,
    );
    const doomedSeat = await app.inject({
      method: 'POST', url: `/api/v1/groups/${g}/seats`,
      headers: as('alice', 'owner'),
      payload: {
        kind: 'agent', displayName: 'Doomed45', adapter: 'claude-code', ownerUserId: 'alice',
        deviceId: doomed.id, workspacePath: tmpRoot,
      },
    });
    expect(doomedSeat.statusCode, doomedSeat.body).toBe(201);
    const dSeat = doomedSeat.json().seat.id as string;
    const rev = await app.inject({
      method: 'POST', url: `/api/v1/workers/${doomed.id}/revoke`,
      headers: as('alice', 'owner'),
    });
    expect(rev.statusCode, rev.body).toBe(200);
    const revokedWait = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/room-documents/group-wait',
      headers: { authorization: `Bearer ${doomedTok}`, 'content-type': 'application/json' },
      payload: { groupId: g, seatId: dSeat, after: 0, afterEvent: 0, afterWork: 0, timeoutMs: 1000 },
    });
    expect(revokedWait.statusCode).toBe(401);

    // 5) Old attempt writeback refused (lease_lost).
    runtimeState.queue.enqueue('knowledge.parse', {
      tenantId: T, connectionId: 'c1', itemId: 't45-stale', runId: 'run-t45-stale',
    });
    const poll = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/poll',
      headers: auth('Coder'),
      payload: { since: 0, waitMs: 0, eventsOnly: false },
    });
    expect(poll.statusCode, poll.body).toBe(200);
    const claimed = poll.json().task;
    expect(claimed?.id).toBeTruthy();
    const wrong = await app.inject({
      method: 'POST',
      url: `/api/v1/worker-link/tasks/${claimed.id}/succeed`,
      headers: auth('Coder'),
      payload: { attempt: Number(claimed.attempt) + 99 },
    });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().error).toBe('lease_lost');
  });
});
