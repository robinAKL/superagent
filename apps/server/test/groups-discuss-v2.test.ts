/**
 * T-07: group discussions through the real MCP endpoint (POST /api/v1/groups/mcp, tools/call group_discuss), persisted per
 * tenant and group, on the memory store and — when DATABASE_URL is set — on PostgreSQL from the production migrations.
 *
 * Seats (all different people): Alice = group host (human manager, created the group); Bob = human member;
 * LeadBot (lena) = starter; Coder (cody) and Reviewer (rita) = participants; Worker (walt) = outsider. Mode = deliver.
 *
 *   D-01  2 participants × 2 rounds → designated summarizer (Reviewer) concludes; the server is rebuilt mid-way (new
 *         app, new store / pool) and the discussion continues from storage.
 *   D-02  the summarizer (Coder) is late: every action first advances on the server clock, so at dueAt the discussion
 *         closes with options (persisted, by 'system') and the late summary is refused without touching them. Only the
 *         host may pick an option; the starter, a participant, a human member and an outsider are refused and nothing
 *         changes. Exactly one final conclusion, no task card, group mode unchanged.
 * T07_TRACE=1 prints the redacted requests, results and the stored state sequence.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { setGroupClock } from '../src/modules/groups/mcp.js';
import { MemoryGroupStore, PgGroupStore, type GroupStore } from '../src/modules/groups/store.js';

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const as = (user: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${T}` });
const users = { alice: as('alice'), bob: as('bob'), admin: as('root', 'admin'), cody: as('cody'), rita: as('rita'), walt: as('walt'), lena: as('lena') };
type Who = keyof typeof users;
const trace = process.env.T07_TRACE === '1';
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 17, 15, 0, 0);

const url = process.env.DATABASE_URL;
type Backend = { store: GroupStore; pool?: pg.Pool; close: () => Promise<void> };
const memory = new MemoryGroupStore();
const backends: Array<[string, () => Promise<Backend>]> = [['memory', async () => ({ store: memory, close: async () => undefined })]];
if (url) backends.push(['postgres', async () => {
  const pool = new pg.Pool({ connectionString: url });
  await migrate(pool, undefined, () => undefined);
  return { store: new PgGroupStore(pool), pool, close: () => pool.end() };
}]);

describe.each(backends)('v2 group discussions over MCP on %s', (backendName, open) => {
  let app: FastifyInstance;
  let b: Backend;
  let g = '';
  const seat: Record<string, string> = {};
  let now = T0;
  let rpcId = 0;

  async function boot() {
    b = await open();
    bindGroupStore(b.store);
    app = await buildApp({ auth: { mode: 'dev', platformTenantId: T } });
  }
  /** Simulates a server restart: a new app and, on PG, a new pool and store; only the database carries state over. */
  async function reload() { await app.close(); await b.close(); await boot(); }

  beforeAll(async () => {
    setGroupClock(() => now);
    await boot();
    const rest = (method: 'POST' | 'PATCH', path: string, who: Who, payload: object) => app.inject({ method, url: `/api/v1/groups${path}`, headers: users[who], payload });
    const created = await rest('POST', '/', 'alice', { name: `T-07 discuss ${backendName}`, mode: 'deliver', displayName: 'Alice' });
    expect(created.statusCode, created.body).toBe(201);
    g = created.json().group.id; seat.Alice = created.json().seat.id;
    const bob = await rest('POST', `/${g}/seats`, 'alice', { kind: 'human', userId: 'bob', displayName: 'Bob' });
    expect(bob.statusCode, bob.body).toBe(201); seat.Bob = bob.json().seat.id;
    for (const [name, owner] of [['Coder', 'cody'], ['Reviewer', 'rita'], ['Worker', 'walt'], ['LeadBot', 'lena']] as const) {
      const r = await rest('POST', `/${g}/seats`, 'admin', { kind: 'agent', displayName: name, adapter: 'claude-code', ownerUserId: owner });
      expect(r.statusCode, r.body).toBe(201); seat[name] = r.json().seat.id;
    }
    expect((await rest('PATCH', `/${g}`, 'alice', { leadSeatId: seat.LeadBot })).statusCode).toBe(200);
  });
  afterAll(async () => { setGroupClock(); await app.close(); await b.close(); bindGroupStore(new MemoryGroupStore()); });

  async function call(who: Who, name: string, args: Record<string, unknown>) {
    const payload = { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: { groupId: g, ...args } } };
    const res = await app.inject({ method: 'POST', url: '/api/v1/groups/mcp', headers: { ...users[who], 'mcp-protocol-version': '2025-06-18' }, payload });
    expect(res.statusCode, res.body).toBe(200);
    const result = res.json().result;
    expect(result, res.body).toBeTruthy();
    if (trace) {
      const redacted = { ...payload.params.arguments, groupId: '<g>' } as Record<string, unknown>;
      if (typeof redacted.seatId === 'string') redacted.seatId = `<${Object.keys(seat).find((k) => seat[k] === redacted.seatId)}>`;
      console.log(`[${backendName} t+${(now - T0) / 1000}s] ${who} → ${name} ${JSON.stringify(redacted)}\n    ← ${result.isError ? 'ERROR ' : ''}${JSON.stringify(brief(result.structuredContent))}`);
    }
    return { error: result.isError ? (result.structuredContent as { error: string; message: string }) : null, data: result.structuredContent };
  }
  const brief = (d: any) => {
    if (!d || d.error) return d;
    const v = d.discussion;
    const out: Record<string, unknown> = {};
    if ('duplicate' in d) Object.assign(out, { duplicate: d.duplicate, seq: d.message.seq, createsTask: d.createsTask, groupMode: d.groupMode });
    if (v) Object.assign(out, { id: v.id, v: v.version, stage: v.stage, round: v.round, absent: v.turns.filter((t: any) => t.absent).map((t: any) => `${t.round}:${t.seat}`), conclusion: v.conclusion && { kind: v.conclusion.kind, by: v.conclusion.by, text: v.conclusion.text.slice(0, 40), options: v.conclusion.options } });
    if (d.wakes) out.wakes = d.wakes.map((w: any) => w.displayName);
    return out;
  };
  const me = (name: string) => ({ seatId: seat[name] });
  const discuss = (who: Who, name: string, args: Record<string, unknown>) => call(who, 'group_discuss', { ...args, ...me(name) });
  const get = async (id: string) => (await call('alice', 'group_discuss', { action: 'get', id })).data.discussion;
  const taskCount = async () => (await call('alice', 'group_task', { action: 'list' })).data.tasks.length;

  async function dbState(id: string) {
    if (!b.pool) return null;
    const row = await b.pool.query(`SELECT stage, outcome, version, concluded_at IS NOT NULL AS concluded, state->'conclusion' AS conclusion FROM group_discussions WHERE tenant_id=$1 AND group_id=$2 AND id=$3`, [T, g, id]);
    const events = await b.pool.query(`SELECT kind, from_stage, to_stage, round, version, final FROM group_discussion_events WHERE tenant_id=$1 AND group_id=$2 AND discussion_id=$3 ORDER BY id`, [T, g, id]);
    const extra = await b.pool.query(`SELECT (SELECT mode FROM groups WHERE tenant_id=$1 AND id=$2) AS mode, (SELECT count(*)::int FROM group_tasks WHERE tenant_id=$1 AND group_id=$2) AS tasks`, [T, g]);
    return { row: row.rows[0], events: events.rows.map((e) => `${e.kind}:${e.from_stage ?? '-'}>${e.to_stage}${e.round != null ? `@r${e.round}` : ''}#v${e.version}${e.final ? ' FINAL' : ''}`), ...extra.rows[0] };
  }

  it('D-01: two participants, two rounds, designated summarizer, continues after a reload', async () => {
    now = T0;
    const tasksBefore = await taskCount();
    const start = { action: 'start', question: 'PG 还是 SQLite 作为本地测试库？', participants: ['Coder', 'Reviewer'], summarizer: 'Reviewer', minutes: 10, rounds: 2, clientMessageId: 'cmid-d01' };
    const s = await discuss('lena', 'LeadBot', start);
    expect(s.error).toBeNull();
    expect(s.data).toMatchObject({ duplicate: false, createsTask: false, groupMode: 'deliver', discussion: { id: 'D-01', stage: 'discussing', round: 1, startedBy: 'LeadBot', summarizer: 'Reviewer' } });
    expect(s.data.message.action).toBe('discuss');
    expect(s.data.wakes.map((w: any) => w.displayName).sort()).toEqual(['Coder', 'Reviewer']);
    const retry = await discuss('lena', 'LeadBot', start);
    expect(retry.data).toMatchObject({ duplicate: true, discussion: { id: 'D-01', version: 1 } });
    expect(retry.data.message.seq).toBe(s.data.message.seq);
    expect((await call('alice', 'group_discuss', { action: 'list' })).data.discussions).toHaveLength(1);

    expect((await discuss('walt', 'Worker', { action: 'speak', id: 'D-01', text: '我觉得…' })).error?.error).toBe('discussion_not_participant');
    expect((await discuss('walt', 'Coder', { action: 'speak', id: 'D-01', text: '冒充' })).error?.error).toBe('forbidden');
    now = T0 + 1 * MIN;
    expect((await discuss('cody', 'Coder', { action: 'speak', id: 'D-01', text: 'PG：和生产一致，迁移可测。' })).data.discussion.round).toBe(1);
    expect((await discuss('cody', 'Coder', { action: 'speak', id: 'D-01', text: '再说一句' })).error?.error).toBe('discussion_not_your_turn');
    const r1 = await discuss('rita', 'Reviewer', { action: 'speak', id: 'D-01', text: 'PG，但要固定端口。' });
    expect(r1.data.discussion).toMatchObject({ stage: 'discussing', round: 2 });
    expect(r1.data.wakes.map((w: any) => w.displayName).sort()).toEqual(['Coder', 'Reviewer']);
    expect((await call('cody', 'group_inbox', me('Coder'))).data.discussions).toEqual([{ id: 'D-01', stage: 'discussing', round: 2, need: 'speak' }]);

    // Restart: the next request is served by a new app (and on PG a new pool); only storage carries D-01 over.
    const versionBefore = (await get('D-01')).version;
    await reload();
    const reloaded = await get('D-01');
    expect(reloaded).toMatchObject({ id: 'D-01', stage: 'discussing', round: 2, version: versionBefore });
    expect(reloaded.turns.filter((t: any) => t.round === 1).map((t: any) => t.text)).toEqual(['PG：和生产一致，迁移可测。', 'PG，但要固定端口。']);

    now = T0 + 2 * MIN;
    await discuss('cody', 'Coder', { action: 'speak', id: 'D-01', text: '同意固定 5433。' });
    const r2 = await discuss('rita', 'Reviewer', { action: 'speak', id: 'D-01', text: '补充：迁移在空库上跑。' });
    expect(r2.data.discussion).toMatchObject({ stage: 'summing', round: 0 });
    expect(r2.data.wakes.map((w: any) => w.displayName)).toEqual(['Reviewer']);
    expect((await discuss('cody', 'Coder', { action: 'speak', id: 'D-01', text: '还想说' })).error?.error).toBe('discussion_not_your_turn');
    expect((await discuss('cody', 'Coder', { action: 'summarize', id: 'D-01', text: '结论：PG' })).error?.error).toBe('discussion_not_summarizer');
    expect((await discuss('lena', 'LeadBot', { action: 'summarize', id: 'D-01', text: '结论：PG' })).error?.error).toBe('discussion_not_summarizer');

    now = T0 + 3 * MIN;
    const done = await discuss('rita', 'Reviewer', { action: 'summarize', id: 'D-01', text: '结论：本地测试用 PG 5433，迁移先在空库跑。' });
    expect(done.data.discussion).toMatchObject({ stage: 'closed', conclusion: { kind: 'conclusion', by: 'Reviewer' } });
    // Closed with a conclusion: no second summary, and the host has nothing to pick.
    expect((await discuss('rita', 'Reviewer', { action: 'summarize', id: 'D-01', text: '改主意了' })).error?.error).toBe('discussion_closed');
    expect((await discuss('alice', 'Alice', { action: 'decide', id: 'D-01', option: 1 })).error?.error).toBe('bad_state');
    expect((await get('D-01')).conclusion.text).toBe('结论：本地测试用 PG 5433，迁移先在空库跑。');
    expect(await taskCount()).toBe(tasksBefore);

    const db = await dbState('D-01');
    if (db) {
      expect(db.row).toMatchObject({ stage: 'closed', outcome: 'conclusion', concluded: true });
      expect(db.events).toEqual(['start:->discussing@r1#v1', 'speak:discussing>discussing@r1#v2', 'speak:discussing>discussing@r1#v3', 'advance:discussing>discussing@r2#v4',
        'speak:discussing>discussing@r2#v5', 'speak:discussing>discussing@r2#v6', 'advance:discussing>summing@r0#v7', 'summary:summing>closed@r0#v8 FINAL']);
      expect({ mode: db.mode, tasks: db.tasks }).toEqual({ mode: 'deliver', tasks: 0 });
      if (trace) console.log('[postgres] D-01 row:', JSON.stringify(db.row), '\n[postgres] D-01 events:', db.events.join(' → '), `\n[postgres] groups.mode=${db.mode} group_tasks=${db.tasks}`);
    }
  });

  it('D-02: late summary is refused after the server-time deadline; only the host picks an option, once', async () => {
    now = T0 + 10 * MIN;
    const s = await discuss('lena', 'LeadBot', { action: 'start', question: '讨论结论要不要进知识库？', participants: ['Coder', 'Reviewer'], summarizer: 'Coder', minutes: 6, rounds: 2, clientMessageId: 'cmid-d02' });
    expect(s.data.discussion).toMatchObject({ id: 'D-02', stage: 'discussing', dueAt: new Date(now + 6 * MIN).toISOString() });
    // A participant may not open a nested discussion; nothing is written for the refused start.
    const nested = await discuss('cody', 'Coder', { action: 'start', question: '嵌套', participants: ['Reviewer'], summarizer: 'Reviewer', clientMessageId: 'cmid-nested' });
    expect(nested.error?.error).toBe('nested_discussion');
    if (b.pool) expect((await b.pool.query(`SELECT count(*)::int n FROM group_messages WHERE tenant_id=$1 AND group_id=$2 AND client_message_id='cmid-nested'`, [T, g])).rows[0].n).toBe(0);

    now = T0 + 11 * MIN;
    await discuss('cody', 'Coder', { action: 'speak', id: 'D-02', text: '要，按群归档。' });
    // Reviewer never speaks. Summing starts 2 min before dueAt (a third of 6 min): Reviewer is marked absent.
    now = T0 + 14 * MIN;
    const summing = await get('D-02');
    expect(summing).toMatchObject({ stage: 'summing' });
    expect(summing.turns.filter((t: any) => t.absent).map((t: any) => `${t.round}:${t.seat}`)).toEqual(['1:Reviewer']);
    expect((await call('cody', 'group_inbox', me('Coder'))).data.discussions).toEqual([{ id: 'D-02', stage: 'summing', round: 0, need: 'summarize' }]);

    // Past dueAt, the summarizer finally answers. The server advances first: options are persisted, the summary is refused.
    now = T0 + 16 * MIN + 1000;
    const late = await discuss('cody', 'Coder', { action: 'summarize', id: 'D-02', text: '结论：进知识库。' });
    expect(late.error?.error).toBe('discussion_closed');
    const timedOut = await get('D-02');
    expect(timedOut).toMatchObject({ stage: 'closed', conclusion: { kind: 'options', by: 'system' } });
    expect(timedOut.conclusion.options).toEqual(['@Coder：要，按群归档。']);
    expect((await call('alice', 'group_inbox', me('Alice'))).data.discussions).toEqual([{ id: 'D-02', stage: 'closed', round: 0, need: 'decide' }]);

    // Nobody but the host may pick: starter, participant/summarizer, human member, outsider. Nothing changes.
    for (const [who, name] of [['lena', 'LeadBot'], ['cody', 'Coder'], ['rita', 'Reviewer'], ['bob', 'Bob'], ['walt', 'Worker']] as const) {
      expect((await discuss(who, name, { action: 'decide', id: 'D-02', option: 1 })).error?.error, name).toBe('discussion_not_host');
    }
    expect((await discuss('alice', 'Alice', { action: 'decide', id: 'D-02', option: 2 })).error?.error).toBe('invalid');
    const untouched = await get('D-02');
    expect(untouched.version).toBe(timedOut.version);
    expect(untouched.conclusion).toEqual(timedOut.conclusion);

    const decided = await discuss('alice', 'Alice', { action: 'decide', id: 'D-02', option: 1 });
    expect(decided.data.discussion).toMatchObject({ stage: 'closed', conclusion: { kind: 'conclusion', by: 'Alice', text: '@Coder：要，按群归档。' } });
    // One final conclusion: a second pick and a later summary are both refused.
    expect((await discuss('alice', 'Alice', { action: 'decide', id: 'D-02', option: 1 })).error?.error).toBe('bad_state');
    expect((await discuss('cody', 'Coder', { action: 'summarize', id: 'D-02', text: '再交一次' })).error?.error).toBe('discussion_closed');
    expect(await taskCount()).toBe(0);
    expect((await call('alice', 'group_task', { action: 'list' })).data.mode).toBe('deliver');

    const db = await dbState('D-02');
    if (db) {
      expect(db.row).toMatchObject({ stage: 'closed', outcome: 'conclusion', concluded: true });
      expect(db.events).toEqual(['start:->discussing@r1#v1', 'speak:discussing>discussing@r1#v2', 'advance:discussing>summing@r0#v3', 'timeout:summing>closed@r0#v4', 'decide:closed>closed@r0#v5 FINAL']);
      expect({ mode: db.mode, tasks: db.tasks }).toEqual({ mode: 'deliver', tasks: 0 });
      const finals = await b.pool!.query(`SELECT discussion_id, count(*)::int n FROM group_discussion_events WHERE tenant_id=$1 AND group_id=$2 AND final GROUP BY 1 ORDER BY 1`, [T, g]);
      expect(finals.rows).toEqual([{ discussion_id: 'D-01', n: 1 }, { discussion_id: 'D-02', n: 1 }]);
      // The database itself refuses a second final event.
      await expect(b.pool!.query(`INSERT INTO group_discussion_events (tenant_id, group_id, discussion_id, kind, version, final) VALUES ($1,$2,'D-02','decide',99,true)`, [T, g])).rejects.toThrow(/group_discussion_one_final/);
      if (trace) console.log('[postgres] D-02 row:', JSON.stringify(db.row), '\n[postgres] D-02 events:', db.events.join(' → '), `\n[postgres] finals:`, JSON.stringify(finals.rows), `groups.mode=${db.mode} group_tasks=${db.tasks}`);
    }
  });
});
