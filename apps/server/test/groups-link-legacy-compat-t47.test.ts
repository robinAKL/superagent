/**
 * T-47: old Link (no groupProtocol) must keep working against a T-43~45 server.
 * Heartbeat without groupProtocol returns no groupSync; poll still delivers queue work.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { bindDocStore, MemoryDocStore } from '../src/modules/groups/docs.js';
import { MemoryGroupStore } from '../src/modules/groups/store.js';
import { registerWorker, resetWorkers, workersState } from '../src/modules/workers/index.js';
import { runtimeState } from '../src/modules/runtime/index.js';

const T = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const as = (user: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${T}` });

describe('T-47 legacy Link (no groupProtocol) compat', () => {
  let app: FastifyInstance;
  let token = '';
  let now = Date.UTC(2026, 11, 19, 16, 0, 0);

  beforeAll(async () => {
    bindGroupStore(new MemoryGroupStore());
    bindDocStore(new MemoryDocStore());
    resetWorkers();
    workersState.now = () => now;
    app = await buildApp({ auth: { mode: 'dev', platformTenantId: T } });

    const { worker, token: tok } = await registerWorker(
      workersState.registry,
      {
        tenantId: T,
        name: 'legacy-link-t47',
        kind: 'link',
        capabilities: { kinds: ['knowledge.parse'], agents: ['claude-code'] },
        createdBy: 'cody',
      },
      now,
    );
    void worker;
    token = tok;

    // Seed a group so a groupProtocol=2 heartbeat would have something to sync —
    // legacy clients must still get a plain heartbeat with no groupSync.
    await app.inject({
      method: 'POST',
      url: '/api/v1/groups/',
      headers: as('alice'),
      payload: { name: 'T-47 legacy', mode: 'open', displayName: 'Alice' },
    });
  });

  afterAll(async () => {
    await app.close();
    bindGroupStore(new MemoryGroupStore());
    bindDocStore(new MemoryDocStore());
    resetWorkers();
  });

  it('heartbeat without groupProtocol has no groupSync; poll still claims work', async () => {
    const hb = await app.inject({
      method: 'POST',
      url: '/api/v1/worker-link/heartbeat',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        // Old Link: capabilities only — no groupProtocol field at all.
        capabilities: {
          agents: ['claude-code'],
          projects: [{ id: 'proj-legacy', name: 'Legacy', agent: 'claude-code' }],
        },
      },
    });
    expect(hb.statusCode, hb.body).toBe(200);
    const body = hb.json() as Record<string, unknown>;
    expect(body.groupSync).toBeUndefined();
    expect(body.status).toBeTruthy();
    expect(Object.keys(body).sort()).toEqual(['at', 'capabilities', 'status']);

    runtimeState.queue.enqueue('knowledge.parse', {
      tenantId: T,
      connectionId: 'c-legacy',
      itemId: 't47-legacy-item',
      runId: 'run-t47-legacy',
    });

    const poll = await app.inject({
      method: 'POST',
      url: '/api/v1/worker-link/poll',
      headers: { authorization: `Bearer ${token}` },
      payload: { since: 0, waitMs: 0, eventsOnly: false },
    });
    expect(poll.statusCode, poll.body).toBe(200);
    const claimed = poll.json().task;
    expect(claimed?.id).toBeTruthy();
    expect(typeof claimed.attempt).toBe('number');
  });
});
