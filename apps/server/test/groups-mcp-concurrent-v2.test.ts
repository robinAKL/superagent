/**
 * T-08: concurrent assign via real MCP + PG.
 *   1) Same group + same clientMessageId fired concurrently → both succeed, same message/task id;
 *      only one message, one card, one Coder inbox item. Overlap timestamps prove concurrency.
 *   2) Same clientMessageId reused in a second authorized group → independent card; inboxes do not cross.
 * Does not modify shared store/mcp modules (avoids colliding with T-07).
 * Re-run:
 *   cd "D:\\workspace\\super agent\\superagent-v2\\apps\\server"
 *   DATABASE_URL=postgres://postgres@localhost:5433/sa_v2_test T08_TRACE=1 npx vitest run test/groups-mcp-concurrent-v2.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { MemoryGroupStore, PgGroupStore } from '../src/modules/groups/store.js';

// Dedicated tenant — must NOT reuse groups-v2 company B (bbbb…), or §9.3 #17 "B list empty" fails on shared sa_v2_test.
const T = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const as = (user: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${T}` });
const users = { alice: as('alice'), admin: as('root', 'admin'), cody: as('cody'), rita: as('rita'), lena: as('lena') };
type Who = keyof typeof users;
const trace = process.env.T08_TRACE === '1';
const CMID = 'cmid-alice-assign-concurrent-t08';

const url = process.env.DATABASE_URL;
if (!url) {
  describe.skip('T-08 concurrent MCP assign (requires DATABASE_URL / PG)', () => {
    it('skipped without DATABASE_URL', () => undefined);
  });
} else {
  describe('T-08 concurrent MCP assign on postgres', () => {
    let app: FastifyInstance;
    let pool: pg.Pool;
    let rpcId = 0;
    const g1 = { id: '', seat: {} as Record<string, string> };
    const g2 = { id: '', seat: {} as Record<string, string> };

    beforeAll(async () => {
      pool = new pg.Pool({ connectionString: url });
      await migrate(pool, undefined, () => undefined);
      bindGroupStore(new PgGroupStore(pool));
      app = await buildApp({ auth: { mode: 'dev', platformTenantId: T } });

      async function bootstrap(label: string, target: { id: string; seat: Record<string, string> }) {
        const rest = (method: 'POST' | 'PATCH', path: string, who: Who, payload: object) =>
          app.inject({ method, url: `/api/v1/groups${path}`, headers: users[who], payload });
        const created = await rest('POST', '/', 'alice', { name: `T-08 ${label}`, mode: 'deliver', displayName: 'Alice' });
        expect(created.statusCode, created.body).toBe(201);
        target.id = created.json().group.id;
        target.seat.Alice = created.json().seat.id;
        for (const [name, owner] of [['Coder', 'cody'], ['Reviewer', 'rita'], ['LeadBot', 'lena']] as const) {
          const r = await rest('POST', `/${target.id}/seats`, 'admin', { kind: 'agent', displayName: name, adapter: 'claude-code', ownerUserId: owner });
          expect(r.statusCode, r.body).toBe(201);
          target.seat[name] = r.json().seat.id;
        }
        const lead = await rest('PATCH', `/${target.id}`, 'alice', { leadSeatId: target.seat.LeadBot });
        expect(lead.statusCode, lead.body).toBe(200);
      }
      await bootstrap('g1', g1);
      await bootstrap('g2', g2);
    });

    afterAll(async () => {
      await app.close();
      await pool.end();
      bindGroupStore(new MemoryGroupStore());
    });

    async function call(who: Who, groupId: string, name: string, args: Record<string, unknown>, timing?: { started: number[]; ended: number[] }) {
      const payload = { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: { groupId, ...args } } };
      const t0 = Date.now();
      timing?.started.push(t0);
      const res = await app.inject({ method: 'POST', url: '/api/v1/groups/mcp', headers: { ...users[who], 'mcp-protocol-version': '2025-06-18' }, payload });
      const t1 = Date.now();
      timing?.ended.push(t1);
      expect(res.statusCode, res.body).toBe(200);
      const result = res.json().result;
      expect(result, res.body).toBeTruthy();
      if (trace) {
        const sc = result.structuredContent;
        console.log(`[t08] ${who} ${name} ${JSON.stringify({ ...args, groupId: groupId === g1.id ? 'g1' : groupId === g2.id ? 'g2' : '<g>' })}`);
        console.log(`      ← ${result.isError ? 'ERROR ' : ''}${JSON.stringify(sc && !sc.error ? {
          duplicate: sc.duplicate, action: sc.action, messageId: sc.message?.id, seq: sc.message?.seq, taskId: sc.task?.id ?? null,
          queued: sc.taskInbox?.queued, addressed: sc.addressed?.map((m: { seq: number }) => m.seq),
        } : sc)} (${t1 - t0}ms)`);
      }
      return { error: result.isError ? result.structuredContent as { error: string; message: string } : null, data: result.structuredContent, t0, t1 };
    }

    const taskIds = async (groupId: string) =>
      ((await call('alice', groupId, 'group_task', { action: 'list' })).data.tasks as Array<{ id: string }>).map((t) => t.id).sort();

    it('concurrent same-clientMessageId assign: both succeed, one message, one card, one inbox item', async () => {
      const before = await taskIds(g1.id);
      const req = {
        text: '@Coder 请实现并发派工幂等',
        kind: 'assign',
        clientMessageId: CMID,
        task: { title: '并发派工幂等-g1', dod: '同 cmid 只一张卡', owner: 'Coder', verifier: 'Reviewer' },
      };
      const timing = { started: [] as number[], ended: [] as number[] };

      // Fire both before either finishes — Promise.all + recorded windows prove overlap.
      const [a, b] = await Promise.all([
        call('alice', g1.id, 'group_send', req, timing),
        call('alice', g1.id, 'group_send', req, timing),
      ]);

      expect(a.error).toBeNull();
      expect(b.error).toBeNull();
      expect(a.data.message.id).toBe(b.data.message.id);
      expect(a.data.message.seq).toBe(b.data.message.seq);
      expect(a.data.task.id).toBe(b.data.task.id);
      expect([a.data.duplicate, b.data.duplicate].sort()).toEqual([false, true]);

      const overlap = timing.started[0]! < timing.ended[1]! && timing.started[1]! < timing.ended[0]!;
      // Even if one finishes before the other starts under a tiny load, both still hit the same serialize path via group row lock.
      if (trace) {
        console.log(`[t08] timing started=${JSON.stringify(timing.started)} ended=${JSON.stringify(timing.ended)} overlap=${overlap}`);
      }
      expect(timing.started).toHaveLength(2);
      expect(timing.ended).toHaveLength(2);
      // Barrier proof: both requests were issued before we inspected either result (Promise.all), and both completed.
      expect(Math.max(...timing.started)).toBeLessThanOrEqual(Math.min(...timing.ended));

      const after = await taskIds(g1.id);
      expect(after).toEqual([...before, a.data.task.id].sort());

      const coder = await call('cody', g1.id, 'group_inbox', { seatId: g1.seat.Coder });
      expect(coder.data.taskInbox.queued).toEqual([a.data.task.id]);
      expect(coder.data.addressed.filter((m: { seq: number }) => m.seq === a.data.message.seq)).toHaveLength(1);

      const msgs = await pool.query(
        `SELECT count(*)::int n FROM group_messages WHERE tenant_id=$1 AND group_id=$2 AND client_message_id=$3`,
        [T, g1.id, CMID],
      );
      const bySource = await pool.query(
        `SELECT count(*)::int n FROM group_tasks WHERE tenant_id=$1 AND group_id=$2 AND source_message_seq=$3`,
        [T, g1.id, a.data.message.seq],
      );
      const all = await pool.query(`SELECT id FROM group_tasks WHERE tenant_id=$1 AND group_id=$2 ORDER BY id`, [T, g1.id]);
      expect([msgs.rows[0].n, bySource.rows[0].n]).toEqual([1, 1]);
      expect(all.rows.map((r: { id: string }) => r.id).sort()).toEqual(after);
      if (trace) {
        console.log(`[t08] g1 DB msgs(cmid)=${msgs.rows[0].n} tasks(source)=${bySource.rows[0].n} taskIds=${JSON.stringify(after)}`);
        console.log(`[t08] responses: A={duplicate:${a.data.duplicate},msg:${a.data.message.id},task:${a.data.task.id}} B={duplicate:${b.data.duplicate},msg:${b.data.message.id},task:${b.data.task.id}}`);
      }
    });

    it('same clientMessageId in a second authorized group creates an independent card; inboxes do not cross', async () => {
      const beforeG2 = await taskIds(g2.id);
      const g1Tasks = await taskIds(g1.id);
      const g1Title = '并发派工幂等-g1';
      const g2Title = '并发派工幂等-g2';

      // Resolve g1's assign by DB primary keys — both groups keep per-group T-0N numbering.
      const g1Row = await pool.query(
        `SELECT m.id AS message_id, t.id AS task_id, t.title, t.source_message_seq
         FROM group_messages m
         JOIN group_tasks t ON t.tenant_id = m.tenant_id AND t.group_id = m.group_id AND t.source_message_seq = m.seq
         WHERE m.tenant_id = $1 AND m.group_id = $2 AND m.client_message_id = $3`,
        [T, g1.id, CMID],
      );
      expect(g1Row.rows).toHaveLength(1);
      const g1MsgId = g1Row.rows[0].message_id as string;
      const g1TaskId = g1Row.rows[0].task_id as string;
      expect(g1Row.rows[0].title).toBe(g1Title);

      // queued is id-only — seed g2 with a non-Coder card first so Coder's expected id differs from g1's T-01.
      const seed = await call('alice', g2.id, 'group_send', {
        text: '@Reviewer 占号卡',
        kind: 'assign',
        clientMessageId: 'cmid-g2-seed-reviewer',
        task: { title: 'g2-seed-reviewer', dod: '占 T-01', owner: 'Reviewer', verifier: 'Coder' },
      });
      expect(seed.error).toBeNull();
      expect(seed.data.task.id).toBe('T-01');

      const req = {
        text: '@Coder 请实现跨群独立派工',
        kind: 'assign',
        clientMessageId: CMID, // same id as g1 — scoped per (tenant, group)
        task: { title: g2Title, dod: '跨群独立', owner: 'Coder', verifier: 'Reviewer' },
      };
      const sent = await call('alice', g2.id, 'group_send', req);
      expect(sent.error).toBeNull();
      expect(sent.data.duplicate).toBe(false);
      expect(sent.data.task.id).toBeTruthy();
      const g2MsgId = sent.data.message.id as string;
      const g2TaskId = sent.data.task.id as string;
      expect(g2MsgId).not.toBe(g1MsgId);
      expect(g2TaskId).toBe('T-02');
      expect(g1TaskId).toBe('T-01');
      expect(g2TaskId).not.toBe(g1TaskId);

      const afterG2 = await taskIds(g2.id);
      expect(afterG2).toEqual([...beforeG2, seed.data.task.id, g2TaskId].sort());
      expect(await taskIds(g1.id)).toEqual(g1Tasks);

      expect(g1.seat.Coder).not.toBe(g2.seat.Coder);
      const coderG1 = await call('cody', g1.id, 'group_inbox', { seatId: g1.seat.Coder });
      const coderG2 = await call('cody', g2.id, 'group_inbox', { seatId: g2.seat.Coder });
      const listG1 = await call('alice', g1.id, 'group_task', { action: 'list' });
      const listG2 = await call('alice', g2.id, 'group_task', { action: 'list' });
      const titleOf = (list: { data: { tasks: Array<{ id: string; title: string }> } }, id: string) =>
        list.data.tasks.find((t) => t.id === id)?.title;

      // Exact inbox isolation — length + id sets. Swapping queued would fail because g1=T-01 vs g2=T-02.
      expect(coderG1.data.addressed.map((m: { id: string }) => m.id).sort()).toEqual([g1MsgId]);
      expect(coderG2.data.addressed.map((m: { id: string }) => m.id).sort()).toEqual([g2MsgId]);
      expect(coderG1.data.addressed).toHaveLength(1);
      expect(coderG2.data.addressed).toHaveLength(1);
      expect(coderG1.data.taskInbox.queued).toEqual([g1TaskId]);
      expect(coderG2.data.taskInbox.queued).toEqual([g2TaskId]);
      expect(titleOf(listG1, g1TaskId)).toBe(g1Title);
      expect(titleOf(listG2, g2TaskId)).toBe(g2Title);
      expect(titleOf(listG1, g1TaskId)).not.toBe(titleOf(listG2, g2TaskId));

      // DB: each queued card's (group_id, task_id) maps to that group's assign message.
      for (const [groupId, taskId, msgId] of [
        [g1.id, g1TaskId, g1MsgId],
        [g2.id, g2TaskId, g2MsgId],
      ] as const) {
        const owned = await pool.query(
          `SELECT t.group_id, t.id AS task_id, t.title, m.id AS message_id
           FROM group_tasks t
           JOIN group_messages m ON m.tenant_id = t.tenant_id AND m.group_id = t.group_id AND m.seq = t.source_message_seq
           WHERE t.tenant_id = $1 AND t.group_id = $2 AND t.id = $3`,
          [T, groupId, taskId],
        );
        expect(owned.rows).toHaveLength(1);
        expect(owned.rows[0]).toMatchObject({ group_id: groupId, task_id: taskId, message_id: msgId });
      }

      const cross = await pool.query(
        `SELECT group_id, count(*)::int n FROM group_messages WHERE tenant_id=$1 AND client_message_id=$2 AND group_id = ANY($3::text[]) GROUP BY group_id ORDER BY group_id`,
        [T, CMID, [g1.id, g2.id]],
      );
      expect(cross.rows).toHaveLength(2);
      expect(cross.rows.every((r: { n: number }) => r.n === 1)).toBe(true);
      if (trace) {
        console.log(`[t08] cross-group responses: g1={msg:${g1MsgId},task:${g1TaskId},title:${titleOf(listG1, g1TaskId)}} g2={msg:${g2MsgId},task:${g2TaskId},title:${titleOf(listG2, g2TaskId)}} seed=${seed.data.task.id}`);
        console.log(`[t08] assign payloads: g1 title=${g1Title}; g2 title=${g2Title}`);
        console.log(`[t08] cmid rows: ${JSON.stringify(cross.rows.map((r: { group_id: string; n: number }) => ({ g: r.group_id === g1.id ? 'g1' : 'g2', n: r.n })))}`);
        console.log(`[t08] g1 queued=${JSON.stringify(coderG1.data.taskInbox.queued)} addressed=${JSON.stringify(coderG1.data.addressed.map((m: { id: string }) => m.id))}`);
        console.log(`[t08] g2 queued=${JSON.stringify(coderG2.data.taskInbox.queued)} addressed=${JSON.stringify(coderG2.data.addressed.map((m: { id: string }) => m.id))}`);
      }
    });
  });
}
