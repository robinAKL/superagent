/**
 * T-09: group_wait — targeted held waits for group MCP woken by PostgreSQL LISTEN/NOTIFY (plan §8, §9.3 #9).
 *
 * The waiting MCP client and the writer are independent: the waiter goes through the HTTP MCP endpoint on one pool
 * (whose hub holds the LISTEN connection), the writer is a second "replica" with its own pool and PgGroupStore, so
 * every wake has to travel through PostgreSQL NOTIFY. Rescans are set to 60 s, so a wake inside a few seconds can only
 * come from a notification or from the post-(re)connect rescan, never from the safety-net timer.
 *
 * Re-run (PowerShell, apps/server):
 *   $env:DATABASE_URL='postgres://postgres@localhost:5433/<empty db>'; $env:T09_TRACE='1'; npx vitest run test/groups-mcp-wait-v2.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import type { UserContext } from '@superagent/shared';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { callGroupTool, setGroupWaitHook } from '../src/modules/groups/mcp.js';
import { bindGroupEventHub, GroupEventHub, LISTEN_APPLICATION_NAME } from '../src/modules/groups/listen.js';
import { MemoryGroupStore, PgGroupStore } from '../src/modules/groups/store.js';

// Dedicated tenant: no other test file uses dddd…, so shared-DB re-runs cannot see each other's groups.
const T = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const as = (user: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${T}` });
const users = { alice: as('alice'), admin: as('root', 'admin'), cody: as('cody'), otto: as('otto') };
type Who = keyof typeof users;
const ctx = (userId: string): UserContext => ({ tenantId: T, userId, roles: ['employee'] as UserContext['roles'], projectScopes: [] });
const trace = process.env.T09_TRACE === '1';
const IDLE_MS = 600;

const url = process.env.DATABASE_URL;
if (!url) {
  describe.skip('T-09 group_wait (requires DATABASE_URL / PG)', () => { it('skipped without DATABASE_URL', () => undefined); });
} else {
  describe('T-09 group_wait over LISTEN/NOTIFY on postgres', () => {
    let app: FastifyInstance;
    let pool: pg.Pool;        // the waiting server's pool (its hub LISTENs on a connection from here)
    let writerPool: pg.Pool;  // an independent replica that only writes
    let writer: PgGroupStore;
    let hub: GroupEventHub;
    let connectDelayMs = 0;
    let rpcId = 0;
    let n = 0;
    const gA = { id: '', seat: {} as Record<string, string> }; // no Lead, open mode
    const gB = { id: '', seat: {} as Record<string, string> }; // another group with a seat also named "Coder"
    const redact = (id: string) => `${id.slice(0, 6)}…`;
    const log = (s: string) => { if (trace) console.log(`[t09] ${s}`); };

    const listenBackends = async () =>
      (await writerPool.query<{ n: number }>(`SELECT count(*)::int n FROM pg_stat_activity WHERE application_name = $1`, [LISTEN_APPLICATION_NAME])).rows[0]!.n;

    beforeAll(async () => {
      pool = new pg.Pool({ connectionString: url });
      writerPool = new pg.Pool({ connectionString: url });
      await migrate(pool, undefined, () => undefined);
      bindGroupStore(new PgGroupStore(pool));
      writer = new PgGroupStore(writerPool);
      hub = new GroupEventHub({
        connect: async () => { if (connectDelayMs) await new Promise((r) => setTimeout(r, connectDelayMs)); return pool.connect(); },
        idleMs: IDLE_MS, rescanListeningMs: 60_000, rescanPollingMs: 60_000, minBackoffMs: 100, log: () => undefined,
      });
      bindGroupEventHub(hub);
      app = await buildApp({ auth: { mode: 'dev', platformTenantId: T } });

      const rest = (method: 'POST' | 'PATCH', path: string, who: Who, payload: object) => app.inject({ method, url: `/api/v1/groups${path}`, headers: users[who], payload });
      for (const [g, label, agents] of [[gA, 'A', [['Coder', 'cody'], ['Other', 'otto']]], [gB, 'B', [['Coder', 'cody']]]] as const) {
        const created = await rest('POST', '/', 'alice', { name: `T-09 ${label}`, mode: 'open', displayName: 'Alice' });
        expect(created.statusCode, created.body).toBe(201);
        g.id = created.json().group.id;
        g.seat.Alice = created.json().seat.id;
        for (const [name, owner] of agents) {
          const r = await rest('POST', `/${g.id}/seats`, 'admin', { kind: 'agent', displayName: name, adapter: 'claude-code', ownerUserId: owner });
          expect(r.statusCode, r.body).toBe(201);
          g.seat[name] = r.json().seat.id;
        }
      }
    });

    afterAll(async () => {
      setGroupWaitHook();
      await app?.close();
      await hub?.stop();
      bindGroupEventHub(new GroupEventHub());
      await pool?.end();
      await writerPool?.end();
      bindGroupStore(new MemoryGroupStore());
    });

    type WaitOut = { woken: boolean; timedOut: boolean; addressed: Array<{ seq: number; id: string; action: string; body: string }>; discussions: Array<{ id: string; need: string; round: number; eventId: number }>; cursor: { after: number; afterEvent: number }; waitedMs: number; checks: number };
    async function wait(cursor: { after: number; afterEvent: number }, timeoutMs: number, label: string, g: typeof gA = gA): Promise<WaitOut> {
      const payload = { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'group_wait', arguments: { groupId: g.id, seatId: g.seat.Coder, ...cursor, timeoutMs } } };
      const res = await app.inject({ method: 'POST', url: '/api/v1/groups/mcp', headers: { ...users.cody, 'mcp-protocol-version': '2025-06-18' }, payload });
      expect(res.statusCode, res.body).toBe(200);
      const r = res.json().result;
      expect(r.isError, res.body).toBeFalsy();
      const o = r.structuredContent as WaitOut;
      log(`${label}: in=${JSON.stringify(cursor)} → woken=${o.woken} timedOut=${o.timedOut} msgs=[${o.addressed.map((m) => `${m.seq}:${redact(m.id)}:${m.action}`).join(',')}] disc=[${o.discussions.map((d) => `${d.id}/r${d.round}/${d.need}@e${d.eventId}`).join(',')}] out=${JSON.stringify(o.cursor)} ${o.waitedMs}ms checks=${o.checks}`);
      return o;
    }
    const send = async (g: { id: string }, text: string, extra: Record<string, unknown> = {}, who = 'alice') => {
      const r = await callGroupTool(writer, ctx(who), 'group_send', { groupId: g.id, text, clientMessageId: `t09-${Date.now()}-${++n}`, ...extra }) as { message: { seq: number; id: string } };
      log(`  writer ${g === gA ? 'gA' : 'gB'} seq=${r.message.seq} id=${redact(r.message.id)} "${text.slice(0, 24)}"`);
      return r.message;
    };
    const soon = (ms = 150) => new Promise((r) => setTimeout(r, ms));

    let cur = { after: 0, afterEvent: 0 };

    it('does not wake on a plain message in a no-Lead group, on another seat\'s @, or on a same-named seat in another group', async () => {
      const held = wait(cur, 2500, 'W1 non-waking');
      await soon(300);
      const plain = await send(gA, '大家好，今天同步一下进度');
      const other = await send(gA, '@Other 帮忙看一下日志');
      await send(gB, '@Coder 这是 B 群的活');
      const o = await held;
      expect(o.woken).toBe(false);
      expect(o.timedOut).toBe(true);
      expect(o.addressed).toEqual([]);
      expect(o.waitedMs).toBeGreaterThanOrEqual(2400);
      // gA's two messages were scanned (and notified) but did not wake Coder; the cursor still moves past them.
      expect(o.checks).toBeGreaterThanOrEqual(2);
      expect(o.cursor.after).toBe(other.seq);
      expect(plain.seq).toBeLessThan(other.seq);
      cur = o.cursor;
    });

    it('wakes on @ to my seat and on an assignment, via NOTIFY (rescan is 60 s)', async () => {
      let held = wait(cur, 20_000, 'W2 @me');
      await soon();
      const at = await send(gA, '@Coder 请看一下 P1');
      let o = await held;
      expect(o.woken).toBe(true);
      expect(o.addressed.map((m) => m.id)).toEqual([at.id]);
      expect(o.waitedMs).toBeLessThan(5000);
      cur = o.cursor;

      held = wait(cur, 20_000, 'W3 assign');
      await soon();
      const as1 = await send(gA, '请实现 LISTEN 唤醒', { kind: 'assign', task: { title: 'listen', owner: 'Coder', verifier: 'Alice' } });
      o = await held;
      expect(o.woken).toBe(true);
      expect(o.addressed).toMatchObject([{ id: as1.id, action: 'assign' }]);
      expect(o.waitedMs).toBeLessThan(5000);
      cur = o.cursor;
    });

    it('wakes when a discussion round opens my turn (no message involved), and not again for later events in that round', async () => {
      const started = await callGroupTool(writer, ctx('alice'), 'group_discuss', {
        groupId: gA.id, action: 'start', question: '监听方案选哪个？', participants: ['Other', 'Coder'], summarizer: 'Other', rounds: 2, minutes: 30, clientMessageId: `t09-disc-${Date.now()}`,
      }) as { discussion: { id: string } };
      const id = started.discussion.id;
      // The start message @-mentions Coder: that wakes it (round 1 turn + the message).
      let o = await wait(cur, 5000, 'W4 discussion start');
      expect(o.woken).toBe(true);
      expect(o.discussions).toMatchObject([{ id, round: 1, need: 'speak' }]);
      cur = o.cursor;
      await callGroupTool(new PgGroupStore(pool), ctx('cody'), 'group_discuss', { groupId: gA.id, seatId: gA.seat.Coder, action: 'speak', id, text: '倾向 LISTEN + 游标补读' });

      const held = wait(cur, 20_000, 'W5 round 2 opens');
      await soon();
      await callGroupTool(writer, ctx('otto'), 'group_discuss', { groupId: gA.id, seatId: gA.seat.Other, action: 'speak', id, text: '同意' });
      o = await held;
      expect(o.woken).toBe(true);
      expect(o.addressed).toEqual([]);
      expect(o.discussions).toMatchObject([{ id, round: 2, need: 'speak' }]);
      expect(o.waitedMs).toBeLessThan(5000);
      cur = o.cursor;

      // Coder's round-2 turn is still open, but it was already announced: advancing the cursor does not repeat it.
      o = await wait(cur, 1500, 'W6 same turn, advanced cursor');
      expect(o.woken).toBe(false);
      expect(o.discussions).toEqual([]);
      cur = o.cursor;
    });

    it('does not lose an event that commits while the wait is being set up (before LISTEN is up)', async () => {
      // Let the idle LISTEN connection go, then make the next connect slow so the event surely commits first.
      await new Promise((r) => setTimeout(r, IDLE_MS + 300));
      expect(hub.stats().listening).toBe(false);
      expect(await listenBackends()).toBe(0);
      const before = hub.stats();
      connectDelayMs = 700;
      let racing: { id: string } | undefined;
      setGroupWaitHook(async () => { racing = await send(gA, '@Coder 建立监听期间到达'); });
      try {
        const o = await wait(cur, 20_000, 'W7 during setup');
        expect(o.woken).toBe(true);
        expect(o.addressed.map((m) => m.id)).toEqual([racing!.id]);
        expect(o.waitedMs).toBeLessThan(5000);
        expect(hub.stats().connects).toBe(before.connects + 1);
        log(`  hub ${JSON.stringify(before)} → ${JSON.stringify(hub.stats())}`);
        cur = o.cursor;
      } finally {
        setGroupWaitHook();
        connectDelayMs = 0;
      }
    });

    it('replays from the last confirmed cursor after the client was away, and does not repeat once the cursor moves', async () => {
      const confirmed = cur;
      // Client is offline: nobody waits while these commit.
      const y = await send(gA, '@Coder 断线期间 1');
      const z = await send(gA, '@Coder 断线期间 2');
      await send(gA, '断线期间的普通消息');
      let o = await wait(confirmed, 20_000, 'W8 reconnect from confirmed');
      expect(o.woken).toBe(true);
      expect(o.checks).toBe(1); // answered from the database at once, no waiting
      expect(o.addressed.map((m) => m.id)).toEqual([y.id, z.id]);
      // Same confirmed cursor again (the reply was lost): same events, nothing missing.
      const again = await wait(confirmed, 20_000, 'W8b replay same cursor');
      expect(again.addressed.map((m) => m.id)).toEqual([y.id, z.id]);
      cur = o.cursor;
      o = await wait(cur, 1500, 'W9 advanced cursor');
      expect(o.woken).toBe(false);
      expect(o.addressed).toEqual([]);
      cur = o.cursor;
    });

    it('survives the LISTEN connection being killed mid-wait: reconnects and still wakes', async () => {
      const before = hub.stats();
      const held = wait(cur, 20_000, 'W10 listener killed');
      await soon(400);
      expect(await listenBackends()).toBe(1);
      const killed = await writerPool.query(`SELECT pg_terminate_backend(pid) ok FROM pg_stat_activity WHERE application_name = $1`, [LISTEN_APPLICATION_NAME]);
      expect(killed.rowCount).toBe(1);
      const m = await send(gA, '@Coder 监听断开期间');
      const o = await held;
      expect(o.woken).toBe(true);
      expect(o.addressed.map((x) => x.id)).toEqual([m.id]);
      expect(o.waitedMs).toBeLessThan(5000);
      const after = hub.stats();
      log(`  hub ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
      expect(after.releases).toBeGreaterThan(before.releases);
      expect(after.connects).toBeGreaterThan(before.connects);
      cur = o.cursor;
    });

    it('two same-named Coder seats both waiting: an assignment in gB wakes only gB; gA keeps waiting, then gets its own', async () => {
      // Catch gB's Coder up first (W1 left an @Coder in gB), so its wait starts from a clean cursor.
      const bStart = await wait({ after: 0, afterEvent: 0 }, 1000, 'X0 gB catch-up', gB);
      let curB = bStart.cursor;
      const drain = await wait(curB, 300, 'X0b gB drained', gB);
      expect(drain.addressed).toEqual([]);
      curB = drain.cursor;

      const aIn = cur;
      let aSettled = false;
      const heldA = wait(aIn, 30_000, 'X1 gA Coder', gA).finally(() => { aSettled = true; });
      const heldB = wait(curB, 30_000, 'X2 gB Coder', gB);
      // Checkpoint, not a fixed delay: both waiters registered and LISTEN is up.
      const t0 = Date.now();
      while (!(hub.stats().waiters === 2 && hub.stats().listening) && Date.now() - t0 < 5000) await soon(20);
      expect(hub.stats()).toMatchObject({ waiters: 2, listening: true });
      const notesBefore = hub.stats().notifications;

      const b = await send(gB, '请处理 B 群派工', { kind: 'assign', task: { title: 'x-gB', owner: 'Coder', verifier: 'Alice' } });
      const oB = await heldB;
      expect(oB.woken).toBe(true);
      expect(oB.addressed).toMatchObject([{ id: b.id, action: 'assign' }]);
      expect(oB.cursor.after).toBe(b.seq);
      // Checkpoint = gB delivered. gA is still held, its hub slot is still registered, and gA's stream has not moved.
      expect(aSettled).toBe(false);
      expect(hub.stats().waiters).toBe(1);
      expect(hub.stats().notifications).toBeGreaterThan(notesBefore);
      const aHead = (await writerPool.query<{ s: number }>(`SELECT coalesce(max(seq),0)::int s FROM group_messages WHERE group_id = $1`, [gA.id])).rows[0]!.s;
      expect(aHead).toBe(aIn.after);
      log(`  checkpoint: gB delivered seq=${b.seq} id=${redact(b.id)} cursorB ${JSON.stringify(curB)}→${JSON.stringify(oB.cursor)}; gA pending=${!aSettled} head=${aHead} cursorA=${JSON.stringify(aIn)}`);

      const a = await send(gA, '请处理 A 群派工', { kind: 'assign', task: { title: 'x-gA', owner: 'Coder', verifier: 'Alice' } });
      const oA = await heldA;
      expect(oA.woken).toBe(true);
      expect(oA.addressed).toMatchObject([{ id: a.id, action: 'assign' }]);
      expect(oA.addressed.map((m) => m.id)).not.toContain(b.id);
      expect(oA.cursor.after).toBe(a.seq);
      // gA's waiter ran only its initial check plus one for its own NOTIFY: gB's NOTIFY never reached it.
      expect(oA.checks).toBe(2);
      log(`  gA delivered seq=${a.seq} id=${redact(a.id)} cursorA ${JSON.stringify(aIn)}→${JSON.stringify(oA.cursor)} checks=${oA.checks}`);
      cur = oA.cursor;
    });

    it('releases the waiter when the HTTP client goes away, and the LISTEN connection after the idle timeout', async () => {
      await app.listen({ port: 0, host: '127.0.0.1' });
      const port = (app.server.address() as AddressInfo).port;
      const body = JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'group_wait', arguments: { groupId: gA.id, seatId: gA.seat.Coder, ...cur, timeoutMs: 30_000 } } });
      const aborted = fetch(`http://127.0.0.1:${port}/api/v1/groups/mcp`, {
        method: 'POST', body, headers: { 'content-type': 'application/json', ...users.cody }, signal: AbortSignal.timeout(500),
      }).then(() => 'answered', (e: Error) => e.name);
      await soon(300);
      expect(hub.stats().waiters).toBe(1);
      expect(await listenBackends()).toBe(1);
      expect(await aborted).toBe('TimeoutError');
      const t0 = Date.now();
      while (hub.stats().waiters !== 0 && Date.now() - t0 < 2000) await soon(50);
      expect(hub.stats().waiters).toBe(0);
      log(`  client gone → waiters=0 after ${Date.now() - t0}ms`);
      await new Promise((r) => setTimeout(r, IDLE_MS + 400));
      expect(hub.stats().listening).toBe(false);
      expect(await listenBackends()).toBe(0);
      log(`  idle ${IDLE_MS}ms → ${JSON.stringify(hub.stats())}, pg_stat_activity listen backends=0`);
    });
  });
}
