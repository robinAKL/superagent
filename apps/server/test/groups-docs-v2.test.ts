/**
 * T-18: shared group documents (group_doc) through the real MCP endpoint and the browser action route, on the memory
 * store and, when DATABASE_URL is set, on PostgreSQL migrated from the production migrations.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { migrate } from '../src/migrate.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { MemoryGroupStore, PgGroupStore, type GroupStore } from '../src/modules/groups/store.js';
import { bindDocStore, MemoryDocStore, PgDocStore, outline, patchLines, unifiedDiff, type DocStore } from '../src/modules/groups/docs.js';

const T = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const as = (user: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${T}` });
const users = { alice: as('alice'), admin: as('root', 'admin'), cody: as('cody'), gus: as('gus'), eve: as('eve') };
type Who = keyof typeof users;

const url = process.env.DATABASE_URL;
const backends: Array<[string, () => Promise<{ store: GroupStore; docs: DocStore; close: () => Promise<void> }>]> = [
  ['memory', async () => ({ store: new MemoryGroupStore(), docs: new MemoryDocStore(), close: async () => undefined })],
];
if (url) backends.push(['postgres', async () => {
  const pool = new pg.Pool({ connectionString: url });
  await migrate(pool, undefined, () => undefined);
  return { store: new PgGroupStore(pool), docs: new PgDocStore(pool), close: () => pool.end() };
}]);

describe('doc text operations', () => {
  it('outlines headings outside code fences with section ranges', () => {
    const md = '# A\nx\n## B\ny\n```\n# not\n```\n## C\nz\n# D';
    expect(outline(md)).toEqual([
      { level: 1, text: 'A', startLine: 1, endLine: 9 }, { level: 2, text: 'B', startLine: 3, endLine: 7 },
      { level: 2, text: 'C', startLine: 8, endLine: 9 }, { level: 1, text: 'D', startLine: 10, endLine: 10 },
    ]);
  });
  it('patches a line range and diffs it', () => {
    const r = patchLines('a\nb\nc', 2, 2, 'B1\nB2');
    expect(r).toEqual({ ok: true, content: 'a\nB1\nB2\nc' });
    expect(unifiedDiff('a\nb\nc', 'a\nB1\nB2\nc', 'x', 'y')).toBe('--- x\n+++ y\n@@ -1,3 +1,4 @@\n a\n-b\n+B1\n+B2\n c');
    expect(patchLines('a', 3, 3, 'x').ok).toBe(false);
  });
});

describe.each(backends)('group_doc on %s', (backendName, open) => {
  let app: FastifyInstance;
  let close: () => Promise<void>;
  let g = '';
  const seat: Record<string, string> = {};
  let rpcId = 0;
  const call = async (who: Who, args: Record<string, unknown>, seatId?: string) => {
    const payload = { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'group_doc', arguments: { groupId: g, ...(seatId ? { seatId } : {}), ...args } } };
    const res = await app.inject({ method: 'POST', url: '/api/v1/groups/mcp', headers: { ...users[who], 'mcp-protocol-version': '2025-06-18' }, payload });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().result as { isError?: boolean; structuredContent: Record<string, any> };
  };

  beforeAll(async () => {
    const b = await open();
    close = b.close;
    bindGroupStore(b.store); bindDocStore(b.docs);
    app = await buildApp({ auth: { mode: 'dev', platformTenantId: T } });
    const created = await app.inject({ method: 'POST', url: '/api/v1/groups', headers: users.alice, payload: { name: `T-18 docs ${backendName}`, displayName: 'Alice' } });
    expect(created.statusCode, created.body).toBe(201);
    g = created.json().group.id; seat.Alice = created.json().seat.id;
    const add = async (payload: object) => {
      const r = await app.inject({ method: 'POST', url: `/api/v1/groups/${g}/seats`, headers: users.admin, payload });
      expect(r.statusCode, r.body).toBe(201);
      return r.json().seat.id as string;
    };
    seat.Coder = await add({ kind: 'agent', displayName: 'Coder', adapter: 'claude-code', ownerUserId: 'cody' });
    seat.Gus = await add({ kind: 'human', displayName: 'Gus', userId: 'gus', role: 'guest' });
  });
  afterAll(async () => { await app.close(); await close(); bindGroupStore(new MemoryGroupStore()); bindDocStore(new MemoryDocStore()); });

  it('write → outline → read slice → patch → history → diff, with revisions and a status line', async () => {
    const w = await call('cody', { action: 'write', slug: 'prd', content: '# PRD\n\n## Goal\nShip docs.\n\n## Scope\nv1 only.', summary: 'first draft', idempotencyKey: 'k1' }, seat.Coder);
    expect(w.isError, JSON.stringify(w)).toBeFalsy();
    expect(w.structuredContent.document).toMatchObject({ slug: 'prd', title: 'PRD', rev: 1, createdBy: 'Coder' });
    const again = await call('cody', { action: 'write', slug: 'prd', content: 'ignored', idempotencyKey: 'k1' }, seat.Coder);
    expect(again.structuredContent).toMatchObject({ duplicate: true, document: { rev: 1 } });

    const o = await call('alice', { action: 'outline', slug: 'prd' });
    expect(o.structuredContent.headings.map((h: any) => [h.text, h.startLine, h.endLine])).toEqual([['PRD', 1, 7], ['Goal', 3, 5], ['Scope', 6, 7]]);
    const r = await call('alice', { action: 'read', slug: 'prd', startLine: 6, endLine: 7 });
    expect(r.structuredContent).toMatchObject({ text: '## Scope\nv1 only.', startLine: 6, endLine: 7, totalLines: 7, truncated: false });

    const p = await call('alice', { action: 'patch', slug: 'prd', find: 'v1 only.', replace: 'v1 + history.', summary: 'scope' });
    expect(p.structuredContent.document.rev).toBe(2);
    const amb = await call('alice', { action: 'patch', slug: 'prd', find: '##', replace: 'x' });
    expect(amb).toMatchObject({ isError: true, structuredContent: { error: 'patch_failed' } });
    const noRev = await call('alice', { action: 'patch', slug: 'prd', startLine: 4, endLine: 4, replace: 'x' });
    expect(noRev.structuredContent.error).toBe('invalid');
    const stale = await call('alice', { action: 'patch', slug: 'prd', startLine: 4, endLine: 4, replace: 'Ship shared docs.', expectedRev: 1 });
    expect(stale.structuredContent).toMatchObject({ error: 'conflict' });
    const lines = await call('alice', { action: 'patch', slug: 'prd', startLine: 4, endLine: 4, replace: 'Ship shared docs.', expectedRev: 2 });
    expect(lines.structuredContent.document.rev).toBe(3);

    const h = await call('alice', { action: 'history', slug: 'prd' });
    expect(h.structuredContent.revisions.map((x: any) => [x.rev, x.author, x.summary])).toEqual([[3, 'Alice', ''], [2, 'Alice', 'scope'], [1, 'Coder', 'first draft']]);
    const d = await call('alice', { action: 'diff', slug: 'prd', fromRev: 1 });
    expect(d.structuredContent.diff).toContain('-Ship docs.\n+Ship shared docs.');
    expect(d.structuredContent.diff).toContain('-v1 only.\n+v1 + history.');

    const replace = await call('alice', { action: 'write', slug: 'prd', content: '# PRD\nnew' });
    expect(replace.structuredContent.error).toBe('conflict');

    const msgs = await app.inject({ method: 'GET', url: `/api/v1/groups/${g}/messages`, headers: users.alice });
    const status = msgs.json().messages.filter((m: any) => m.kind === 'status').map((m: any) => m.body);
    expect(status).toEqual(['📄 新建文档《PRD》(prd · r1)：first draft', '📄 更新文档《PRD》(prd · r2)：scope', '📄 更新文档《PRD》(prd · r3)']);
  });

  it('guests read but cannot write; only managers freeze; frozen refuses writes; outsiders see nothing', async () => {
    expect((await call('gus', { action: 'list' })).structuredContent.documents.map((x: any) => x.slug)).toContain('prd');
    expect((await call('gus', { action: 'patch', slug: 'prd', find: 'new', replace: 'x' })).structuredContent.error).toBe('forbidden');
    expect((await call('cody', { action: 'freeze', slug: 'prd' }, seat.Coder)).structuredContent.error).toBe('forbidden');
    const f = await call('alice', { action: 'freeze', slug: 'prd' });
    expect(f.structuredContent.document.frozen).toBe(true);
    const blocked = await call('cody', { action: 'patch', slug: 'prd', find: 'Ship shared docs.', replace: 'x' }, seat.Coder);
    expect(blocked.structuredContent.error).toBe('frozen');
    await call('alice', { action: 'unfreeze', slug: 'prd' });
    expect((await call('eve', { action: 'list' })).structuredContent.error).toBe('forbidden');
    expect((await call('alice', { action: 'write', slug: 'Bad Slug', content: 'x' })).structuredContent.error).toBe('invalid');
  });

  it('the browser action route serves the same tool; archive hides a document from the default list', async () => {
    const post = (payload: object) => app.inject({ method: 'POST', url: `/api/v1/groups/${g}/actions/doc`, headers: { ...users.alice, 'x-group-action': '1' }, payload });
    const w = await post({ action: 'write', slug: 'notes', content: '# Notes\nhi' });
    expect(w.statusCode, w.body).toBe(200);
    expect((await post({ action: 'write', slug: 'notes', content: 'x', expectedRev: 9 })).statusCode).toBe(409);
    expect((await post({ action: 'read', slug: 'missing' })).statusCode).toBe(404);
    expect((await post({ action: 'archive', slug: 'notes' })).statusCode).toBe(200);
    const list = (await post({ action: 'list' })).json().documents.map((x: any) => x.slug);
    expect(list).toEqual(['prd']);
    const all = (await post({ action: 'list', includeArchived: true })).json().documents.map((x: any) => x.slug);
    expect(all.sort()).toEqual(['notes', 'prd']);
  });
});
