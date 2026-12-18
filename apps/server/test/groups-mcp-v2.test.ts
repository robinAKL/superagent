/**
 * T-04: v2 group tools through the real MCP endpoint (POST /api/v1/groups/mcp, JSON-RPC tools/call) on the memory store
 * and, when DATABASE_URL is set, on PostgreSQL migrated from the production migrations.
 *   Sample A  @ask wakes only the person asked and creates no task.
 *   Sample B  assign + retry with the same clientMessageId returns the same message and task; no duplicate card or inbox item.
 *   Deliver   plan-start → claim → submit with evidence → designated verifier rules done; an early claim and a verdict
 *             from a seat that is not the verifier are refused and leave the state unchanged.
 * Set T04_TRACE=1 to print the redacted tool requests and results.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { MemoryGroupStore, PgGroupStore, type GroupStore } from '../src/modules/groups/store.js';

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const as = (user: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${T}` });
const users = { alice: as('alice'), admin: as('root', 'admin'), cody: as('cody'), rita: as('rita'), walt: as('walt'), lena: as('lena') };
type Who = keyof typeof users;
const trace = process.env.T04_TRACE === '1';

const url = process.env.DATABASE_URL;
const backends: Array<[string, () => Promise<{ store: GroupStore; pool?: pg.Pool; close: () => Promise<void> }>]> = [
  ['memory', async () => ({ store: new MemoryGroupStore(), close: async () => undefined })],
];
if (url) backends.push(['postgres', async () => {
  const pool = new pg.Pool({ connectionString: url });
  await migrate(pool, undefined, () => undefined);
  return { store: new PgGroupStore(pool), pool, close: () => pool.end() };
}]);

describe.each(backends)('v2 group MCP tools on %s', (backendName, open) => {
  let app: FastifyInstance;
  let pool: pg.Pool | undefined;
  let close: () => Promise<void>;
  let g = '';
  const seat: Record<string, string> = {};
  let rpcId = 0;

  beforeAll(async () => {
    const b = await open();
    close = b.close; pool = b.pool;
    bindGroupStore(b.store);
    app = await buildApp({ auth: { mode: 'dev', platformTenantId: T } });
    const rest = (method: 'POST' | 'PATCH', path: string, who: Who, payload: object) =>
      app.inject({ method, url: `/api/v1/groups${path}`, headers: users[who], payload });
    const created = await rest('POST', '/', 'alice', { name: `T-04 deliver ${backendName}`, mode: 'deliver', displayName: 'Alice' });
    expect(created.statusCode, created.body).toBe(201);
    g = created.json().group.id; seat.Alice = created.json().seat.id;
    for (const [name, owner] of [['Coder', 'cody'], ['Reviewer', 'rita'], ['Worker', 'walt'], ['LeadBot', 'lena']] as const) {
      const r = await rest('POST', `/${g}/seats`, 'admin', { kind: 'agent', displayName: name, adapter: 'claude-code', ownerUserId: owner });
      expect(r.statusCode, r.body).toBe(201);
      seat[name] = r.json().seat.id;
    }
    const lead = await rest('PATCH', `/${g}`, 'alice', { leadSeatId: seat.LeadBot });
    expect(lead.statusCode, lead.body).toBe(200);
  });
  afterAll(async () => { await app.close(); await close(); bindGroupStore(new MemoryGroupStore()); });

  /** One real MCP tools/call over HTTP. */
  async function call(who: Who, name: string, args: Record<string, unknown>) {
    const payload = { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: { groupId: g, ...args } } };
    const res = await app.inject({ method: 'POST', url: '/api/v1/groups/mcp', headers: { ...users[who], 'mcp-protocol-version': '2025-06-18' }, payload });
    expect(res.statusCode, res.body).toBe(200);
    const result = res.json().result;
    expect(result, res.body).toBeTruthy();
    if (trace) {
      const redacted = { ...payload.params.arguments, groupId: '<g>' } as Record<string, unknown>;
      if (typeof redacted.seatId === 'string') redacted.seatId = `<${Object.keys(seat).find((k) => seat[k] === redacted.seatId)}>`;
      console.log(`[${backendName}] ${who} → ${name} ${JSON.stringify(redacted)}\n    ← ${result.isError ? 'ERROR ' : ''}${JSON.stringify(summary(result.structuredContent))}`);
    }
    return { error: result.isError ? result.structuredContent as { error: string; message: string } : null, data: result.structuredContent };
  }
  const summary = (d: any) => {
    if (!d || d.error) return d;
    const out: Record<string, unknown> = {};
    if ('duplicate' in d) Object.assign(out, { duplicate: d.duplicate, action: d.action, messageId: d.message.id, seq: d.message.seq, taskId: d.task?.id ?? null });
    if (d.task && !('duplicate' in d)) Object.assign(out, { taskId: d.task.id, state: d.task.state, owner: d.task.owner });
    if (d.wakes) out.wakes = d.wakes.map((w: any) => `${w.displayName}:${w.reason}`);
    if (d.tasks) out.tasks = d.tasks.map((t: any) => `${t.id}:${t.state}`);
    if (d.taskInbox) Object.assign(out, { queued: d.taskInbox.queued, current: d.taskInbox.current, toVerify: d.taskInbox.toVerify, nextAction: d.nextAction.kind, addressed: d.addressed.map((m: any) => m.seq) });
    if ('planStarted' in d && !d.tasks && !d.taskInbox) out.planStarted = d.planStarted;
    return out;
  };
  const as_ = (name: string) => ({ seatId: seat[name] });
  const taskState = async (id: string) => (await call('alice', 'group_task', { action: 'list' })).data.tasks.find((t: any) => t.id === id)?.state;
  const taskIds = async () => (await call('alice', 'group_task', { action: 'list' })).data.tasks.map((t: any) => t.id).sort();

  it('lists the group tools over MCP', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/groups/mcp', headers: users.cody, payload: { jsonrpc: '2.0', id: 0, method: 'tools/list' } });
    expect(res.json().result.tools.map((t: any) => t.name)).toEqual(['group_send', 'group_inbox', 'group_wait', 'group_discuss', 'group_task', 'group_doc']);
  });

  it('sample A: @ask wakes only the seat asked and creates no task', async () => {
    const before = await taskIds();
    const a = await call('alice', 'group_send', { text: '@Coder what does this error mean?', kind: 'ask', clientMessageId: 'cmid-alice-ask-a' });
    expect(a.error).toBeNull();
    expect(a.data.action).toBe('ask');
    expect(a.data.task).toBeNull();
    expect(a.data.message.mentions).toEqual([seat.Coder]);
    expect(a.data.wakes).toEqual([{ seatId: seat.Coder, displayName: 'Coder', reason: 'mention' }]);
    expect(await taskIds()).toEqual(before);
    const coder = await call('cody', 'group_inbox', as_('Coder'));
    expect(coder.data.addressed.map((m: any) => m.seq)).toEqual([a.data.message.seq]);
    expect(coder.data.taskInbox.toDo).toEqual([]);
    for (const [who, name] of [['rita', 'Reviewer'], ['walt', 'Worker'], ['lena', 'LeadBot']] as const) {
      expect((await call(who, 'group_inbox', as_(name))).data.addressed, name).toEqual([]);
    }
  });

  let taskId = '';
  it('sample B: assign retried with the same clientMessageId returns the same message and task, no duplicates', async () => {
    const before = await taskIds();
    const req = { text: '@Coder 请实现 room-protocol 接入', kind: 'assign', clientMessageId: 'cmid-alice-assign-b-retry', task: { title: '接入 room-protocol', dod: '/mcp 接通', owner: 'Coder', verifier: 'Reviewer' } };
    const first = await call('alice', 'group_send', req);
    expect(first.error).toBeNull();
    expect(first.data.duplicate).toBe(false);
    expect(first.data.action).toBe('assign');
    taskId = first.data.task.id;
    expect(first.data.task).toMatchObject({ ownerSeatId: seat.Coder, verifierSeatId: seat.Reviewer, state: 'todo', sourceMessageSeq: first.data.message.seq });
    expect(first.data.wakes.map((w: any) => w.displayName)).toEqual(['Coder']);
    const afterFirst = await taskIds();
    expect(afterFirst).toEqual([...before, taskId].sort());

    const retry = await call('alice', 'group_send', req);
    expect(retry.data.duplicate).toBe(true);
    expect(retry.data.message.id).toBe(first.data.message.id);
    expect(retry.data.message.seq).toBe(first.data.message.seq);
    expect(retry.data.task.id).toBe(taskId);
    expect(await taskIds()).toEqual(afterFirst);

    const coder = await call('cody', 'group_inbox', as_('Coder'));
    expect(coder.data.taskInbox.queued).toEqual([taskId]);
    expect(coder.data.addressed.filter((m: any) => m.seq === first.data.message.seq)).toHaveLength(1);
    expect(coder.data.nextAction.kind).toBe('wait_plan_start');

    if (pool) {
      const msgs = await pool.query(`SELECT count(*)::int n FROM group_messages WHERE tenant_id=$1 AND group_id=$2 AND client_message_id='cmid-alice-assign-b-retry'`, [T, g]);
      const bySource = await pool.query(`SELECT count(*)::int n FROM group_tasks WHERE tenant_id=$1 AND group_id=$2 AND source_message_seq=$3`, [T, g, first.data.message.seq]);
      const all = await pool.query(`SELECT count(*)::int n FROM group_tasks WHERE tenant_id=$1 AND group_id=$2`, [T, g]);
      expect([msgs.rows[0].n, bySource.rows[0].n, all.rows[0].n]).toEqual([1, 1, 1]);
      if (trace) console.log(`[postgres] DB after retry: messages(cmid)=${msgs.rows[0].n} tasks(source seq ${first.data.message.seq})=${bySource.rows[0].n} tasks(group)=${all.rows[0].n}`);
    }
  });

  it('deliver: early claim and a non-designated verdict are refused with no state change; the full flow reaches done', async () => {
    // Early claim, before plan-start.
    const early = await call('cody', 'group_task', { action: 'claim', id: taskId, ...as_('Coder') });
    expect(early.error?.error).toBe('plan_not_started');
    expect(await taskState(taskId)).toBe('todo');
    // Only the Lead or a manager may start the plan; a seat that is not the owner may not take the task.
    expect((await call('walt', 'group_task', { action: 'plan_start', ...as_('Worker') })).error?.error).toBe('forbidden');
    expect((await call('lena', 'group_task', { action: 'plan_start', ...as_('LeadBot') })).data.planStarted).toBe(true);
    expect((await call('cody', 'group_inbox', as_('Coder'))).data.nextAction).toMatchObject({ kind: 'claim', taskId });
    expect((await call('walt', 'group_task', { action: 'claim', id: taskId, ...as_('Worker') })).error?.error).toBe('not_owner');
    // Someone cannot act through a seat they do not hold.
    expect((await call('walt', 'group_task', { action: 'claim', id: taskId, ...as_('Coder') })).error?.error).toBe('forbidden');
    expect(await taskState(taskId)).toBe('todo');

    expect((await call('cody', 'group_task', { action: 'claim', id: taskId, ...as_('Coder') })).data.task.state).toBe('in_progress');
    const noEvidence = await call('cody', 'group_task', { action: 'submit', id: taskId, ...as_('Coder'), fileListing: 'x' });
    expect(noEvidence.error?.error).toBe('evidence_incomplete');
    expect(await taskState(taskId)).toBe('in_progress');
    const submitted = await call('cody', 'group_task', {
      action: 'submit', id: taskId, ...as_('Coder'),
      fileListing: 'apps/server/src/modules/groups/mcp.ts', fileExcerpt: 'export function mountGroupMcp', runOutput: 'Tests 1 passed', exitCode: 0,
    });
    expect(submitted.data.task.state).toBe('awaiting_review');
    expect(submitted.data.wakes.map((w: any) => w.displayName)).toEqual(['Reviewer']);
    expect((await call('rita', 'group_inbox', as_('Reviewer'))).data.nextAction).toMatchObject({ kind: 'verify', taskId });

    // Not the designated verifier → refused, state unchanged. Self-verify → refused.
    const wrong = await call('walt', 'group_task', { action: 'verify', id: taskId, ...as_('Worker'), verdict: 'done', note: 'looks fine' });
    expect(wrong.error?.error).toBe('not_verifier');
    expect(await taskState(taskId)).toBe('awaiting_review');
    const self = await call('cody', 'group_task', { action: 'verify', id: taskId, ...as_('Coder'), verdict: 'done', note: 'mine' });
    expect(self.error?.error).toBe('self_verify');
    expect(await taskState(taskId)).toBe('awaiting_review');

    const done = await call('rita', 'group_task', { action: 'verify', id: taskId, ...as_('Reviewer'), verdict: 'done', note: 'Re-ran the suite: 1 passed' });
    expect(done.data.task).toMatchObject({ state: 'done', verdict: { verdict: 'done', bySeatId: seat.Reviewer } });

    if (pool) {
      const row = await pool.query(`SELECT id, state, owner_seat_id = $3 AS owner_ok, verifier_seat_id = $4 AS verifier_ok, evidence->>'exitCode' AS exit_code, verdict->>'verdict' AS verdict
        FROM group_tasks WHERE tenant_id=$1 AND group_id=$2`, [T, g, seat.Coder, seat.Reviewer]);
      const events = await pool.query(`SELECT task_id, kind, from_state, to_state FROM group_task_events WHERE tenant_id=$1 AND group_id=$2 ORDER BY id`, [T, g]);
      const planned = await pool.query(`SELECT plan_started_at IS NOT NULL AS started, plan_started_by_seat_id = $3 AS by_lead FROM groups WHERE tenant_id=$1 AND id=$2`, [T, g, seat.LeadBot]);
      expect(row.rows).toEqual([{ id: taskId, state: 'done', owner_ok: true, verifier_ok: true, exit_code: '0', verdict: 'done' }]);
      expect(events.rows.map((e) => `${e.kind}:${e.from_state ?? '-'}>${e.to_state ?? '-'}`)).toEqual(['create:->todo', 'plan_start:->-', 'claim:todo>in_progress', 'submit:in_progress>awaiting_review', 'verify:awaiting_review>done']);
      expect(planned.rows[0]).toEqual({ started: true, by_lead: true });
      if (trace) {
        console.log('[postgres] group_tasks:', JSON.stringify(row.rows));
        console.log('[postgres] group_task_events:', JSON.stringify(events.rows));
        console.log('[postgres] groups plan-start:', JSON.stringify(planned.rows[0]));
      }
    }
  });
});
