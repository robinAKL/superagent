/**
 * v2 groups (refactor plan §5, acceptance §9.3 #17): messages persist and read back in order, and access needs the
 * caller's company plus a seat (or a tenant-visible group). Runs against the in-memory store always, and against a
 * real PostgreSQL — migrated from empty by the production migration runner — when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { MemoryGroupStore, PgGroupStore, type GroupStore } from '../src/modules/groups/store.js';
import { parseTags } from '../src/modules/groups/index.js';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const as = (user: string, tenant: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${tenant}` });
const alice = as('alice', A);          // creates the group (manager seat)
const carol = as('carol', A);          // same company, not seated
const adminA = as('root', A, 'admin'); // company admin
const bob = as('bob', B, 'owner');     // other company, even as its owner

const url = process.env.DATABASE_URL;
const backends: Array<[string, () => Promise<{ store: GroupStore; close: () => Promise<void> }>]> = [
  ['memory', async () => ({ store: new MemoryGroupStore(), close: async () => undefined })],
];
if (url) backends.push(['postgres', async () => {
  const pool = new pg.Pool({ connectionString: url });
  await migrate(pool, undefined, () => undefined);
  return { store: new PgGroupStore(pool), close: () => pool.end() };
}]);

describe('parseTags', () => {
  it('collects line-leading minutes tags once each', () => {
    expect(parseTags('[DECISION] use PG\nnote [TODO] not leading\n  [TODO] write tests\n[DECISION] again')).toEqual(['DECISION', 'TODO']);
  });
});

describe.each(backends)('v2 groups on %s', (_name, open) => {
  let app: FastifyInstance;
  let close: () => Promise<void>;
  let groupId: string;
  let aliceSeat: string;
  let agentSeat: string;

  beforeAll(async () => {
    const backend = await open();
    close = backend.close;
    bindGroupStore(backend.store);
    app = await buildApp({ auth: { mode: 'dev', platformTenantId: A } });
  });
  afterAll(async () => { await app.close(); await close(); bindGroupStore(new MemoryGroupStore()); });

  const inject = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, headers: Record<string, string>, payload?: object) =>
    app.inject({ method, url: `/api/v1/groups${path}`, headers, ...(payload ? { payload } : {}) });

  it('creates a group with the creator as manager seat and seats an agent', async () => {
    const created = await inject('POST', '/', alice, { name: 'v2 重构', kind: 'project', purpose: 'P1', displayName: 'Alice' });
    expect(created.statusCode, created.body).toBe(201);
    groupId = created.json().group.id;
    aliceSeat = created.json().seat.id;
    expect(created.json().seat).toMatchObject({ kind: 'human', userId: 'alice', role: 'manager' });

    const agent = await inject('POST', `/${groupId}/seats`, alice, { kind: 'agent', displayName: 'Claude Code', adapter: 'claude', deviceId: 'dev-1', workspacePath: 'D:/w', permissionMode: 'standard', wakeRules: { mentions: true } });
    expect(agent.statusCode, agent.body).toBe(201);
    agentSeat = agent.json().seat.id;
    expect(agent.json().seat).toMatchObject({ kind: 'agent', ownerUserId: 'alice', adapter: 'claude', role: 'member' });

    const dupName = await inject('POST', `/${groupId}/seats`, alice, { kind: 'agent', displayName: 'claude code', adapter: 'codex' });
    expect(dupName.statusCode).toBe(409);
    const lead = await inject('PATCH', `/${groupId}`, alice, { leadSeatId: agentSeat, mode: 'deliver' });
    expect(lead.statusCode, lead.body).toBe(200);
    expect(lead.json().group).toMatchObject({ leadSeatId: agentSeat, mode: 'deliver' });
    expect((await inject('PATCH', `/${groupId}`, alice, { leadSeatId: aliceSeat })).statusCode).toBe(400);
  });

  it('persists messages and reads them back in order, idempotent on clientMessageId', async () => {
    const first = await inject('POST', `/${groupId}/messages`, alice, { body: '[DECISION] 先做 P1\n[TODO] schema', clientMessageId: 'c-1', mentions: [agentSeat] });
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json().message).toMatchObject({ seq: 1, authorSeatId: aliceSeat, mentions: [agentSeat], tags: ['DECISION', 'TODO'] });

    const again = await inject('POST', `/${groupId}/messages`, alice, { body: 'resent', clientMessageId: 'c-1' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ duplicate: true, message: { seq: 1, body: expect.stringContaining('先做 P1') } });

    const fromAgent = await inject('POST', `/${groupId}/messages`, alice, { seatId: agentSeat, body: '[RESULT] done', clientMessageId: 'c-2', replyToSeq: 1 });
    expect(fromAgent.statusCode, fromAgent.body).toBe(201);
    // Replying addresses the replied-to author.
    expect(fromAgent.json().message).toMatchObject({ seq: 2, authorSeatId: agentSeat, replyToSeq: 1, mentions: [aliceSeat] });

    expect((await inject('POST', `/${groupId}/messages`, alice, { body: 'x', clientMessageId: 'c-3', mentions: ['s_nobody'] })).statusCode).toBe(400);

    const read = await inject('GET', `/${groupId}/messages`, alice);
    expect(read.statusCode).toBe(200);
    expect(read.json().messages.map((m: { seq: number; clientMessageId: string }) => [m.seq, m.clientMessageId])).toEqual([[1, 'c-1'], [2, 'c-2']]);
    expect((await inject('GET', `/${groupId}/messages?after=1`, alice)).json().messages).toHaveLength(1);
  });

  it('§9.3 #17: another company gets 403 on every group route, even as its owner and with a forged body tenant', async () => {
    const routes: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, object?]> = [
      ['GET', `/${groupId}`], ['GET', `/${groupId}/messages`], ['GET', `/${groupId}/seats`],
      ['POST', `/${groupId}/messages`, { body: '冒充', clientMessageId: 'b-1', tenantId: A }],
      ['POST', `/${groupId}/seats`, { kind: 'human', userId: 'bob', displayName: 'Bob' }],
      ['PATCH', `/${groupId}`, { name: 'hijacked' }],
      ['POST', `/${groupId}/archive`],
      ['DELETE', `/${groupId}/seats/${aliceSeat}`],
    ];
    for (const [method, path, payload] of routes) {
      const res = await inject(method, path, bob, payload);
      expect(res.statusCode, `${method} ${path}: ${res.body}`).toBe(403);
    }
    expect((await inject('GET', '/', bob)).json().groups).toEqual([]);
    // Nothing leaked into A's group.
    const read = (await inject('GET', `/${groupId}/messages`, alice)).json().messages as Array<{ body: string }>;
    expect(read.some((m) => m.body === '冒充')).toBe(false);
    expect((await inject('GET', `/${groupId}`, alice)).json().group.name).toBe('v2 重构');
  });

  it('same company without a seat cannot read a private group or speak; admin reads; tenant-visible reads but still cannot speak', async () => {
    expect((await inject('GET', `/${groupId}/messages`, carol)).statusCode).toBe(403);
    expect((await inject('POST', `/${groupId}/messages`, carol, { body: 'hi', clientMessageId: 'k-1' })).statusCode).toBe(403);
    expect((await inject('GET', '/', carol)).json().groups).toEqual([]);
    // Carol cannot speak through Alice's agent seat either.
    expect((await inject('POST', `/${groupId}/messages`, carol, { seatId: agentSeat, body: 'hi', clientMessageId: 'k-2' })).statusCode).toBe(403);

    expect((await inject('GET', `/${groupId}/messages`, adminA)).statusCode).toBe(200);
    expect((await inject('POST', `/${groupId}/messages`, adminA, { body: 'hi', clientMessageId: 'k-3' })).statusCode).toBe(403);

    expect((await inject('PATCH', `/${groupId}`, alice, { visibility: 'tenant' })).statusCode).toBe(200);
    expect((await inject('GET', `/${groupId}/messages`, carol)).statusCode).toBe(200);
    expect((await inject('POST', `/${groupId}/messages`, carol, { body: 'hi', clientMessageId: 'k-4' })).statusCode).toBe(403);
    expect((await inject('PATCH', `/${groupId}`, carol, { name: 'mine' })).statusCode).toBe(403);
  });

  it('a seated person speaks; removed seats lose access; archived groups refuse writes', async () => {
    const seated = await inject('POST', `/${groupId}/seats`, alice, { kind: 'human', userId: 'carol', displayName: 'Carol' });
    expect(seated.statusCode, seated.body).toBe(201);
    expect((await inject('POST', `/${groupId}/seats`, alice, { kind: 'human', userId: 'carol', displayName: 'Carol 2' })).statusCode).toBe(409);
    const said = await inject('POST', `/${groupId}/messages`, carol, { body: '我来了', clientMessageId: 'k-5' });
    expect(said.statusCode, said.body).toBe(201);
    expect(said.json().message.seq).toBe(3);

    await inject('PATCH', `/${groupId}`, alice, { visibility: 'private' });
    expect((await inject('DELETE', `/${groupId}/seats/${seated.json().seat.id}`, alice)).json().removed).toBe(true);
    expect((await inject('GET', `/${groupId}/messages`, carol)).statusCode).toBe(403);

    expect((await inject('POST', `/${groupId}/archive`, alice)).json().archived).toBe(true);
    expect((await inject('POST', `/${groupId}/messages`, alice, { body: 'late', clientMessageId: 'c-9' })).statusCode).toBe(409);
    expect((await inject('GET', `/${groupId}/messages`, alice)).json().messages).toHaveLength(3);
  });
});

describe.runIf(url)('v2 schema constraints on PostgreSQL', () => {
  const pool = new pg.Pool({ connectionString: url });
  afterAll(() => pool.end());

  it('a task verifier can never be its owner, and seats are well-formed', async () => {
    await migrate(pool, undefined, () => undefined);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`INSERT INTO groups (tenant_id, id, name, created_by) VALUES ('t', 'g', 'n', 'u')`);
      await c.query('SAVEPOINT s');
      await expect(c.query(`INSERT INTO group_tasks (tenant_id, group_id, id, title, owner_seat_id, verifier_seat_id) VALUES ('t','g','T-1','x','s1','s1')`)).rejects.toThrow(/check constraint/);
      await c.query('ROLLBACK TO SAVEPOINT s');
      await expect(c.query(`INSERT INTO group_seats (tenant_id, group_id, id, kind, display_name) VALUES ('t','g','s','agent','no owner')`)).rejects.toThrow(/check constraint/);
      await c.query('ROLLBACK TO SAVEPOINT s');
      await expect(c.query(`INSERT INTO group_messages (tenant_id, group_id, seq, id, body, client_message_id) VALUES ('t','missing',1,'m','b','c')`)).rejects.toThrow(/foreign key/);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
