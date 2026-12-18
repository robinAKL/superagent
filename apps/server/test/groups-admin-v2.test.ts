/**
 * T-19 group management: the creator or a company admin deletes a group and adds / removes people and agents; an
 * ordinary member is refused on every one of those calls and another company cannot reach any of them. A removed seat
 * can no longer read, speak or be woken (a pending group_wait ends), and a deleted group leaves every list, its old
 * link answers 403, and its neighbours are untouched. Runs on memory always and on PostgreSQL when DATABASE_URL is set
 * (there the pending wait is woken by LISTEN/NOTIFY, with the timer rescan pushed out to 60 s).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import type { UserContext } from '@superagent/shared';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { callGroupTool } from '../src/modules/groups/mcp.js';
import { bindGroupEventHub, GroupEventHub } from '../src/modules/groups/listen.js';
import { MemoryGroupStore, PgGroupStore, type GroupStore } from '../src/modules/groups/store.js';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const as = (user: string, tenant: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${tenant}` });
const ctx = (userId: string, tenantId = A): UserContext => ({ tenantId, userId, roles: ['employee'] as UserContext['roles'], projectScopes: [] });
const run = Date.now().toString(36);
const alice = as('alice', A);          // creator
const mia = as('mia', A);              // ordinary member
const dave = as('dave', A);            // member who owns an agent seat
const root = as('root', A, 'admin');   // company admin, not seated
const bob = as('bob', B, 'owner');     // other company

const url = process.env.DATABASE_URL;
type Backend = { store: GroupStore; hub: GroupEventHub; close: () => Promise<void> };
const backends: Array<[string, () => Promise<Backend>]> = [
  ['memory', async () => ({ store: new MemoryGroupStore(), hub: new GroupEventHub({ rescanPollingMs: 200 }), close: async () => undefined })],
];
if (url) backends.push(['postgres', async () => {
  const pool = new pg.Pool({ connectionString: url });
  await migrate(pool, undefined, () => undefined);
  const hub = new GroupEventHub({ connect: () => pool.connect(), rescanListeningMs: 60_000, rescanPollingMs: 60_000, log: () => undefined });
  return { store: new PgGroupStore(pool), hub, close: async () => { await hub.stop(); await pool.end(); } };
}]);

describe.each(backends)('T-19 group management on %s', (_name, open) => {
  let app: FastifyInstance;
  let backend: Backend;
  let prevHub: GroupEventHub;
  let g: string;           // the group under test
  let other: string;       // a neighbour group that must stay untouched
  let miaSeat: string;
  let daveSeat: string;
  let botSeat: string;

  beforeAll(async () => {
    backend = await open();
    bindGroupStore(backend.store);
    prevHub = bindGroupEventHub(backend.hub);
    app = await buildApp({ auth: { mode: 'dev', platformTenantId: A } });
  });
  afterAll(async () => { await app.close(); bindGroupEventHub(prevHub); await backend.close(); bindGroupStore(new MemoryGroupStore()); });

  const call = (method: 'GET' | 'POST' | 'DELETE', path: string, headers: Record<string, string>, payload?: object) =>
    app.inject({ method, url: `/api/v1/groups${path}`, headers, ...(payload ? { payload } : {}) });

  it('creator adds people and agents; members, outsiders and other companies cannot', async () => {
    const made = await call('POST', '/', alice, { name: `T-19 测试群 ${run}`, displayName: 'Alice' });
    expect(made.statusCode, made.body).toBe(201);
    g = made.json().group.id;
    other = (await call('POST', '/', alice, { name: `T-19 邻居群 ${run}`, displayName: 'Alice' })).json().group.id;
    await call('POST', `/${other}/messages`, alice, { body: '邻居群消息', clientMessageId: `n-${run}` });

    const m = await call('POST', `/${g}/seats`, alice, { kind: 'human', userId: 'mia', displayName: 'Mia' });
    expect(m.statusCode, m.body).toBe(201);
    miaSeat = m.json().seat.id;
    const d = await call('POST', `/${g}/seats`, alice, { kind: 'human', userId: 'dave', displayName: 'Dave' });
    daveSeat = d.json().seat.id;
    // The creator seats Dave's agent? Only a company admin may seat someone else's agent — so the admin does it.
    expect((await call('POST', `/${g}/seats`, alice, { kind: 'agent', ownerUserId: 'dave', adapter: 'claude', displayName: 'Dave Bot' })).statusCode).toBe(403);
    const bot = await call('POST', `/${g}/seats`, root, { kind: 'agent', ownerUserId: 'dave', adapter: 'claude', displayName: 'Dave Bot' });
    expect(bot.statusCode, bot.body).toBe(201);
    botSeat = bot.json().seat.id;
    expect((await call('POST', `/${g}/seats`, alice, { kind: 'agent', adapter: 'codex', displayName: 'Alice Codex' })).statusCode).toBe(201);

    // Ordinary members: no adding people, no adding agents (not even their own).
    expect((await call('POST', `/${g}/seats`, mia, { kind: 'human', userId: 'zed', displayName: 'Zed' })).statusCode).toBe(403);
    expect((await call('POST', `/${g}/seats`, mia, { kind: 'agent', adapter: 'claude', displayName: 'Mia Bot' })).statusCode).toBe(403);
    // Same company, not seated; another company even as its owner.
    expect((await call('POST', `/${g}/seats`, as('carol', A), { kind: 'agent', adapter: 'claude', displayName: 'Carol Bot' })).statusCode).toBe(403);
    expect((await call('POST', `/${g}/seats`, bob, { kind: 'human', userId: 'bob', displayName: 'Bob' })).statusCode).toBe(403);
    const seats = (await call('GET', `/${g}/seats`, alice)).json().seats as Array<{ displayName: string }>;
    expect(seats.map((s) => s.displayName).sort()).toEqual(['Alice', 'Alice Codex', 'Dave', 'Dave Bot', 'Mia']);
  });

  it('members cannot remove others or agents (they may only leave); other companies cannot remove anyone', async () => {
    expect((await call('DELETE', `/${g}/seats/${daveSeat}`, mia)).statusCode).toBe(403);
    expect((await call('DELETE', `/${g}/seats/${botSeat}`, mia)).statusCode).toBe(403);
    // Dave owns the agent but is not a manager: removing it is a management action.
    expect((await call('DELETE', `/${g}/seats/${botSeat}`, dave)).statusCode).toBe(403);
    expect((await call('DELETE', `/${g}/seats/${miaSeat}`, bob)).statusCode).toBe(403);
    expect((await call('DELETE', `/${g}`, mia)).statusCode).toBe(403);
    expect((await call('DELETE', `/${g}`, bob)).statusCode).toBe(403);
    expect((await call('GET', `/${g}`, alice)).statusCode).toBe(200);
    expect((await call('GET', `/${g}`, mia)).json().canManage).toBe(false);
    expect((await call('GET', `/${g}`, alice)).json().canManage).toBe(true);
    expect((await call('GET', `/${g}`, root)).json().canManage).toBe(true);
  });

  it('a removed agent cannot read or speak, and its pending group_wait ends instead of waking later', async () => {
    const said = await callGroupTool(backend.store, ctx('dave'), 'group_send', { groupId: g, seatId: botSeat, text: '我在', clientMessageId: `b1-${run}` });
    expect(said).toMatchObject({ message: { authorSeatId: botSeat } });

    const waiting = callGroupTool(backend.store, ctx('dave'), 'group_wait', { groupId: g, seatId: botSeat, after: 999_999, timeoutMs: 30_000 });
    const outcome = waiting.then(() => 'returned', (e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 300));
    const started = Date.now();
    const removed = await call('DELETE', `/${g}/seats/${botSeat}`, alice);
    expect(removed.json()).toEqual({ removed: true });
    expect(await outcome).toMatch(/do not hold that seat|No access/);
    expect(Date.now() - started).toBeLessThan(5_000);

    await expect(callGroupTool(backend.store, ctx('dave'), 'group_send', { groupId: g, seatId: botSeat, text: '还在吗', clientMessageId: `b2-${run}` })).rejects.toThrow(/do not hold that seat/);
    await expect(callGroupTool(backend.store, ctx('dave'), 'group_inbox', { groupId: g, seatId: botSeat })).rejects.toThrow(/do not hold that seat/);
    // An @ to the removed agent is refused, so it cannot be woken through the group any more.
    expect((await call('POST', `/${g}/messages`, alice, { body: '@Dave Bot 在吗', mentions: [botSeat], clientMessageId: `a1-${run}` })).statusCode).toBe(400);
  });

  it('a removed person loses read and write; a member can leave on their own', async () => {
    expect((await call('DELETE', `/${g}/seats/${daveSeat}`, alice)).json()).toEqual({ removed: true });
    expect((await call('GET', `/${g}/messages`, dave)).statusCode).toBe(403);
    expect((await call('POST', `/${g}/messages`, dave, { body: 'hi', clientMessageId: `d1-${run}` })).statusCode).toBe(403);
    expect((await call('GET', '/', dave)).json().groups.map((x: { id: string }) => x.id)).not.toContain(g);

    expect((await call('DELETE', `/${g}/seats/${miaSeat}`, mia)).json()).toEqual({ removed: true });
    expect((await call('GET', `/${g}`, mia)).statusCode).toBe(403);
  });

  it('the creator deletes the group: gone from lists, old link 403 for everyone, writes refused, neighbour untouched', async () => {
    expect((await call('GET', '/', alice)).json().groups.map((x: { id: string }) => x.id)).toContain(g);
    const del = await call('DELETE', `/${g}`, alice);
    expect(del.statusCode, del.body).toBe(200);
    expect(del.json()).toEqual({ deleted: true });

    for (const who of [alice, root]) {
      expect((await call('GET', '/', who)).json().groups.map((x: { id: string }) => x.id)).not.toContain(g);
      for (const path of [`/${g}`, `/${g}/messages`, `/${g}/seats`]) expect((await call('GET', path, who)).statusCode, path).toBe(403);
    }
    expect((await call('POST', `/${g}/messages`, alice, { body: 'late', clientMessageId: `z-${run}` })).statusCode).toBe(403);
    expect((await call('POST', `/${g}/seats`, alice, { kind: 'human', userId: 'mia', displayName: 'Mia' })).statusCode).toBe(403);
    expect((await call('DELETE', `/${g}`, alice)).statusCode).toBe(403);
    await expect(callGroupTool(backend.store, ctx('alice'), 'group_inbox', { groupId: g })).rejects.toThrow(/No access/);
    await expect(callGroupTool(backend.store, ctx('alice'), 'group_doc', { groupId: g, action: 'list' })).rejects.toThrow(/No access/);

    expect((await call('GET', '/', alice)).json().groups.map((x: { id: string }) => x.id)).toContain(other);
    const n = await call('GET', `/${other}/messages`, alice);
    expect(n.statusCode).toBe(200);
    expect(n.json().messages.map((x: { body: string }) => x.body)).toEqual(['邻居群消息']);
    expect((await call('POST', `/${other}/messages`, alice, { body: '照常', clientMessageId: `n2-${run}` })).statusCode).toBe(201);
  });

  it('a company admin who is not seated can delete; another company cannot, even as its owner', async () => {
    const h = (await call('POST', '/', mia, { name: `T-19 管理员删 ${run}`, displayName: 'Mia' })).json().group.id;
    expect((await call('DELETE', `/${h}`, bob)).statusCode).toBe(403);
    expect((await call('DELETE', `/${h}`, as('carol', A))).statusCode).toBe(403);
    expect((await call('DELETE', `/${h}`, root)).json()).toEqual({ deleted: true });
    expect((await call('GET', `/${h}`, mia)).statusCode).toBe(403);
  });

  it('the creator keeps management rights even after leaving their own seat', async () => {
    const h = (await call('POST', '/', alice, { name: `T-19 群主离席 ${run}`, displayName: 'Alice' })).json();
    expect((await call('POST', `/${h.group.id}/seats`, alice, { kind: 'human', userId: 'mia', displayName: 'Mia' })).statusCode).toBe(201);
    expect((await call('DELETE', `/${h.group.id}/seats/${h.seat.id}`, alice)).json()).toEqual({ removed: true });
    // No seat any more, but still the creator: she can see the group, manage members and delete it.
    expect((await call('GET', `/${h.group.id}`, alice)).json().canManage).toBe(true);
    expect((await call('GET', '/', alice)).json().groups.map((x: { id: string }) => x.id)).toContain(h.group.id);
    expect((await call('POST', `/${h.group.id}/seats`, alice, { kind: 'human', userId: 'dave', displayName: 'Dave' })).statusCode).toBe(201);
    expect((await call('DELETE', `/${h.group.id}`, alice)).json()).toEqual({ deleted: true });
  });

  it('a seat with role manager (not creator, not company admin) cannot do any of the five; re-joining keeps nothing', async () => {
    const h = (await call('POST', '/', alice, { name: `T-19 manager 越权 ${run}`, displayName: 'Alice' })).json();
    const id = h.group.id as string;
    const mgr = await call('POST', `/${id}/seats`, alice, { kind: 'human', userId: 'mia', displayName: 'Mia', role: 'manager' });
    expect(mgr.statusCode, mgr.body).toBe(201);
    expect(mgr.json().seat.role).toBe('manager');
    const dSeat = (await call('POST', `/${id}/seats`, alice, { kind: 'human', userId: 'dave', displayName: 'Dave' })).json().seat.id;
    const aBot = (await call('POST', `/${id}/seats`, alice, { kind: 'agent', adapter: 'codex', displayName: 'Alice Codex' })).json().seat.id;

    const info = (await call('GET', `/${id}`, mia)).json();
    expect(info.canManage).toBe(false);
    expect(info.canModerate).toBe(true);
    expect((await call('POST', `/${id}/seats`, mia, { kind: 'human', userId: 'zed', displayName: 'Zed' })).statusCode).toBe(403);
    expect((await call('POST', `/${id}/seats`, mia, { kind: 'agent', adapter: 'claude', displayName: 'Mia Bot' })).statusCode).toBe(403);
    expect((await call('DELETE', `/${id}/seats/${dSeat}`, mia)).statusCode).toBe(403);
    expect((await call('DELETE', `/${id}/seats/${aBot}`, mia)).statusCode).toBe(403);
    expect((await call('DELETE', `/${id}`, mia)).statusCode).toBe(403);
    expect((await call('GET', `/${id}/seats`, alice)).json().seats).toHaveLength(4);

    // Removed, then re-added with the default role: no manager role and no management carried over.
    expect((await call('DELETE', `/${id}/seats/${mgr.json().seat.id}`, alice)).json()).toEqual({ removed: true });
    const back = await call('POST', `/${id}/seats`, alice, { kind: 'human', userId: 'mia', displayName: 'Mia' });
    expect(back.json().seat.role).toBe('member');
    const again = (await call('GET', `/${id}`, mia)).json();
    expect([again.canManage, again.canModerate]).toEqual([false, false]);
    expect((await call('DELETE', `/${id}`, mia)).statusCode).toBe(403);
    expect((await call('DELETE', `/${id}`, alice)).json()).toEqual({ deleted: true });
  });
});
