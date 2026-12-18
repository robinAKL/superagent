/**
 * v2 shared documents in a group (Agent Room room_doc, enterprise edition): specs, PRDs and contracts in Markdown.
 *
 *   list → metadata only        outline → headings with 1-based line ranges     read → whole doc or a line slice
 *   write → create / replace     patch → unique find+replace, or a line range (needs expectedRev)
 *   history → revision metadata  diff → unified diff between two revisions
 *   freeze / unfreeze / archive → group managers only (a frozen document refuses write and patch from everyone)
 *
 * Every write names the revision it read (expectedRev) except the first one, so two editors can never silently
 * overwrite each other; idempotencyKey makes a retried write return the revision it already made.
 */
import type pg from 'pg';

export const MAX_DOC_BYTES = 128 * 1024;
export const MAX_DOCS = 50;
export const MAX_SLICE_BYTES = 16 * 1024;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface DocMeta {
  slug: string; title: string; rev: number; bytes: number; lines: number; frozen: boolean; archived: boolean;
  createdBySeatId: string | null; updatedBySeatId: string | null; createdAt: string; updatedAt: string;
}
export interface Doc extends DocMeta { content: string }
export interface DocRevision { rev: number; title: string; summary: string; authorSeatId: string | null; bytes: number; createdAt: string }
export interface DocWrite {
  slug: string; title: string; content: string; summary: string; authorSeatId: string | null;
  /** null: the document must not exist yet. A number: the revision the caller read. */
  expectedRev: number | null; idempotencyKey: string | null;
}
export type SaveResult =
  | { ok: true; doc: Doc; duplicate: boolean; created: boolean }
  | { ok: false; error: 'conflict'; currentRev: number | null }
  | { ok: false; error: 'frozen' | 'archived' | 'doc_limit' };

export interface DocStore {
  list(tenantId: string, groupId: string, includeArchived: boolean): Promise<DocMeta[]>;
  get(tenantId: string, groupId: string, slug: string): Promise<Doc | null>;
  save(tenantId: string, groupId: string, w: DocWrite): Promise<SaveResult>;
  setFlags(tenantId: string, groupId: string, slug: string, flags: { frozen?: boolean; archived?: true }): Promise<Doc | null>;
  history(tenantId: string, groupId: string, slug: string, limit: number): Promise<DocRevision[]>;
  revision(tenantId: string, groupId: string, slug: string, rev: number): Promise<string | null>;
}

// ---------------------------------------------------------------- pure text operations

export const isSlug = (s: unknown): s is string => typeof s === 'string' && SLUG_RE.test(s);
export const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');
const lineCount = (s: string) => (s === '' ? 0 : s.split('\n').length);

/** Markdown headings outside fenced code, each with the 1-based line range its section covers. */
export function outline(content: string): { level: number; text: string; startLine: number; endLine: number }[] {
  const lines = content.split('\n');
  const heads: { level: number; text: string; startLine: number; endLine: number }[] = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence && /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) heads.push({ level: m[1]!.length, text: m[2]!, startLine: i + 1, endLine: lines.length });
  });
  heads.forEach((h, i) => {
    const next = heads.slice(i + 1).find((n) => n.level <= h.level);
    if (next) h.endLine = next.startLine - 1;
  });
  return heads;
}

/** Lines startLine..endLine (1-based, inclusive), cut to MAX_SLICE_BYTES at a line boundary. */
export function slice(content: string, startLine = 1, endLine?: number) {
  const lines = content.split('\n');
  const end = Math.min(endLine ?? lines.length, lines.length);
  const out: string[] = [];
  let bytes = 0, last = startLine - 1;
  for (let i = startLine - 1; i < end; i++) {
    const b = byteLength(lines[i]!) + 1;
    if (bytes + b > MAX_SLICE_BYTES && out.length) break;
    out.push(lines[i]!); bytes += b; last = i + 1;
  }
  return { text: out.join('\n'), startLine, endLine: last, totalLines: lines.length, truncated: last < end };
}

export type PatchResult = { ok: true; content: string } | { ok: false; error: 'not_found' | 'ambiguous' | 'bad_range'; matches?: number };

export function patchFind(content: string, find: string, replace: string): PatchResult {
  if (!find) return { ok: false, error: 'not_found' };
  const first = content.indexOf(find);
  if (first < 0) return { ok: false, error: 'not_found', matches: 0 };
  if (content.indexOf(find, first + 1) >= 0) return { ok: false, error: 'ambiguous', matches: content.split(find).length - 1 };
  return { ok: true, content: content.slice(0, first) + replace + content.slice(first + find.length) };
}

export function patchLines(content: string, startLine: number, endLine: number, replace: string): PatchResult {
  const lines = content.split('\n');
  if (!(startLine >= 1 && endLine >= startLine - 1 && endLine <= lines.length)) return { ok: false, error: 'bad_range' };
  // endLine = startLine - 1 inserts before startLine without removing anything.
  lines.splice(startLine - 1, endLine - startLine + 1, ...(replace === '' ? [] : replace.split('\n')));
  return { ok: true, content: lines.join('\n') };
}

/** Unified diff (LCS over lines). Very large pairs fall back to one remove-all/add-all hunk. */
export function unifiedDiff(a: string, b: string, labelA: string, labelB: string, context = 3): string {
  const x = a.split('\n'), y = b.split('\n');
  type Op = { t: ' ' | '-' | '+'; s: string; ai: number; bi: number };
  const ops: Op[] = [];
  if (x.length * y.length > 4_000_000) {
    x.forEach((s, i) => ops.push({ t: '-', s, ai: i, bi: 0 }));
    y.forEach((s, i) => ops.push({ t: '+', s, ai: x.length, bi: i }));
  } else {
    const w = y.length + 1;
    const L = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        L[i * w + j] = x[i] === y[j] ? L[(i + 1) * w + j + 1]! + 1 : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { ops.push({ t: ' ', s: x[i]!, ai: i, bi: j }); i++; j++; }
      // Removals before additions on a tie, so a changed line reads "-old" then "+new".
      else if (i < x.length && (j === y.length || L[(i + 1) * w + j]! >= L[i * w + j + 1]!)) { ops.push({ t: '-', s: x[i]!, ai: i, bi: j }); i++; }
      else { ops.push({ t: '+', s: y[j]!, ai: i, bi: j }); j++; }
    }
  }
  const changed = ops.map((o, k) => (o.t !== ' ' ? k : -1)).filter((k) => k >= 0);
  if (!changed.length) return '';
  const out = [`--- ${labelA}`, `+++ ${labelB}`];
  let k = 0;
  while (k < changed.length) {
    const start = Math.max(0, changed[k]! - context);
    let end = Math.min(ops.length - 1, changed[k]! + context);
    while (k + 1 < changed.length && changed[k + 1]! - context <= end + 1) { k++; end = Math.min(ops.length - 1, changed[k]! + context); }
    const hunk = ops.slice(start, end + 1);
    const aLen = hunk.filter((o) => o.t !== '+').length, bLen = hunk.filter((o) => o.t !== '-').length;
    out.push(`@@ -${hunk[0]!.ai + (aLen ? 1 : 0)},${aLen} +${hunk[0]!.bi + (bLen ? 1 : 0)},${bLen} @@`, ...hunk.map((o) => o.t + o.s));
    k++;
  }
  return out.join('\n');
}

const meta = (d: Doc): DocMeta => { const { content: _c, ...m } = d; return m; };
const withSizes = (d: Omit<Doc, 'bytes' | 'lines'>): Doc => ({ ...d, bytes: byteLength(d.content), lines: lineCount(d.content) });

// ---------------------------------------------------------------- memory

interface MemDoc { doc: Doc; revisions: (DocRevision & { content: string; idempotencyKey: string | null })[] }

export class MemoryDocStore implements DocStore {
  private docs = new Map<string, Map<string, MemDoc>>();
  private group(tenantId: string, groupId: string) {
    const key = `${tenantId}\u0000${groupId}`;
    let g = this.docs.get(key);
    if (!g) this.docs.set(key, (g = new Map()));
    return g;
  }
  async list(tenantId: string, groupId: string, includeArchived: boolean) {
    return [...this.group(tenantId, groupId).values()].map((m) => meta(m.doc)).filter((d) => includeArchived || !d.archived)
      .sort((p, q) => q.updatedAt.localeCompare(p.updatedAt));
  }
  async get(tenantId: string, groupId: string, slug: string) {
    const m = this.group(tenantId, groupId).get(slug);
    return m ? { ...m.doc } : null;
  }
  async save(tenantId: string, groupId: string, w: DocWrite): Promise<SaveResult> {
    const g = this.group(tenantId, groupId);
    const m = g.get(w.slug);
    const again = w.idempotencyKey && m?.revisions.find((r) => r.idempotencyKey === w.idempotencyKey);
    if (again) return { ok: true, doc: { ...m!.doc }, duplicate: true, created: again.rev === 1 };
    if (m?.doc.archived) return { ok: false, error: 'archived' };
    if (m?.doc.frozen) return { ok: false, error: 'frozen' };
    if ((m ? m.doc.rev : null) !== w.expectedRev) return { ok: false, error: 'conflict', currentRev: m?.doc.rev ?? null };
    if (!m && [...g.values()].filter((d) => !d.doc.archived).length >= MAX_DOCS) return { ok: false, error: 'doc_limit' };
    const now = new Date().toISOString();
    const rev = (m?.doc.rev ?? 0) + 1;
    const doc = withSizes({
      slug: w.slug, title: w.title, rev, content: w.content, frozen: false, archived: false,
      createdBySeatId: m?.doc.createdBySeatId ?? w.authorSeatId, updatedBySeatId: w.authorSeatId, createdAt: m?.doc.createdAt ?? now, updatedAt: now,
    });
    const entry = m ?? { doc, revisions: [] };
    entry.doc = doc;
    entry.revisions.push({ rev, title: w.title, summary: w.summary, authorSeatId: w.authorSeatId, bytes: doc.bytes, createdAt: now, content: w.content, idempotencyKey: w.idempotencyKey });
    g.set(w.slug, entry);
    return { ok: true, doc: { ...doc }, duplicate: false, created: !m };
  }
  async setFlags(tenantId: string, groupId: string, slug: string, flags: { frozen?: boolean; archived?: true }) {
    const m = this.group(tenantId, groupId).get(slug);
    if (!m) return null;
    if (flags.frozen !== undefined) m.doc.frozen = flags.frozen;
    if (flags.archived) m.doc.archived = true;
    m.doc.updatedAt = new Date().toISOString();
    return { ...m.doc };
  }
  async history(tenantId: string, groupId: string, slug: string, limit: number) {
    const m = this.group(tenantId, groupId).get(slug);
    return (m?.revisions ?? []).slice(-limit).reverse().map(({ content: _c, idempotencyKey: _k, ...r }) => r);
  }
  async revision(tenantId: string, groupId: string, slug: string, rev: number) {
    return this.group(tenantId, groupId).get(slug)?.revisions.find((r) => r.rev === rev)?.content ?? null;
  }
}

// ---------------------------------------------------------------- postgres

const DOC_COLS = `slug, title, rev, content, frozen, archived_at, created_by_seat_id, updated_by_seat_id, created_at, updated_at`;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
const docRow = (r: Record<string, unknown>): Doc => withSizes({
  slug: r.slug as string, title: r.title as string, rev: r.rev as number, content: r.content as string, frozen: r.frozen as boolean,
  archived: r.archived_at !== null, createdBySeatId: (r.created_by_seat_id as string) ?? null, updatedBySeatId: (r.updated_by_seat_id as string) ?? null,
  createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});

export class PgDocStore implements DocStore {
  constructor(private readonly pool: pg.Pool) {}

  async list(tenantId: string, groupId: string, includeArchived: boolean) {
    const r = await this.pool.query(
      `SELECT ${DOC_COLS} FROM group_docs WHERE tenant_id = $1 AND group_id = $2 ${includeArchived ? '' : 'AND archived_at IS NULL'} ORDER BY updated_at DESC, slug`,
      [tenantId, groupId]);
    return r.rows.map((row) => meta(docRow(row)));
  }
  async get(tenantId: string, groupId: string, slug: string) {
    const r = await this.pool.query(`SELECT ${DOC_COLS} FROM group_docs WHERE tenant_id = $1 AND group_id = $2 AND slug = $3`, [tenantId, groupId, slug]);
    return r.rows[0] ? docRow(r.rows[0]) : null;
  }
  async save(tenantId: string, groupId: string, w: DocWrite): Promise<SaveResult> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      // The group row lock serialises creates (doc limit) and same-slug races within one group.
      const g = await c.query(`SELECT 1 FROM groups WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL AND deleted_at IS NULL FOR UPDATE`, [tenantId, groupId]);
      if (!g.rowCount) { await c.query('ROLLBACK'); return { ok: false, error: 'archived' }; }
      const cur = await c.query(`SELECT ${DOC_COLS} FROM group_docs WHERE tenant_id = $1 AND group_id = $2 AND slug = $3`, [tenantId, groupId, w.slug]);
      const m = cur.rows[0] ? docRow(cur.rows[0]) : null;
      if (m && w.idempotencyKey) {
        const again = await c.query(`SELECT rev FROM group_doc_revisions WHERE tenant_id = $1 AND group_id = $2 AND slug = $3 AND idempotency_key = $4`,
          [tenantId, groupId, w.slug, w.idempotencyKey]);
        if (again.rowCount) { await c.query('COMMIT'); return { ok: true, doc: m, duplicate: true, created: again.rows[0].rev === 1 }; }
      }
      const refuse = async (res: SaveResult) => { await c.query('ROLLBACK'); return res; };
      if (m?.archived) return refuse({ ok: false, error: 'archived' });
      if (m?.frozen) return refuse({ ok: false, error: 'frozen' });
      if ((m ? m.rev : null) !== w.expectedRev) return refuse({ ok: false, error: 'conflict', currentRev: m?.rev ?? null });
      if (!m) {
        const n = await c.query(`SELECT count(*)::int AS n FROM group_docs WHERE tenant_id = $1 AND group_id = $2 AND archived_at IS NULL`, [tenantId, groupId]);
        if (n.rows[0].n >= MAX_DOCS) return refuse({ ok: false, error: 'doc_limit' });
      }
      const saved = m
        ? await c.query(`UPDATE group_docs SET title = $4, content = $5, rev = rev + 1, updated_by_seat_id = $6, updated_at = now()
            WHERE tenant_id = $1 AND group_id = $2 AND slug = $3 RETURNING ${DOC_COLS}`, [tenantId, groupId, w.slug, w.title, w.content, w.authorSeatId])
        : await c.query(`INSERT INTO group_docs (tenant_id, group_id, slug, title, rev, content, created_by_seat_id, updated_by_seat_id)
            VALUES ($1, $2, $3, $4, 1, $5, $6, $6) RETURNING ${DOC_COLS}`, [tenantId, groupId, w.slug, w.title, w.content, w.authorSeatId]);
      const doc = docRow(saved.rows[0]);
      await c.query(`INSERT INTO group_doc_revisions (tenant_id, group_id, slug, rev, title, content, summary, author_seat_id, idempotency_key)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [tenantId, groupId, w.slug, doc.rev, w.title, w.content, w.summary, w.authorSeatId, w.idempotencyKey]);
      await c.query('COMMIT');
      return { ok: true, doc, duplicate: false, created: !m };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }
  async setFlags(tenantId: string, groupId: string, slug: string, flags: { frozen?: boolean; archived?: true }) {
    const r = await this.pool.query(
      `UPDATE group_docs SET frozen = COALESCE($4, frozen), archived_at = CASE WHEN $5 THEN COALESCE(archived_at, now()) ELSE archived_at END, updated_at = now()
       WHERE tenant_id = $1 AND group_id = $2 AND slug = $3 RETURNING ${DOC_COLS}`,
      [tenantId, groupId, slug, flags.frozen ?? null, flags.archived === true]);
    return r.rows[0] ? docRow(r.rows[0]) : null;
  }
  async history(tenantId: string, groupId: string, slug: string, limit: number) {
    const r = await this.pool.query(
      `SELECT rev, title, summary, author_seat_id, octet_length(content) AS bytes, created_at FROM group_doc_revisions
       WHERE tenant_id = $1 AND group_id = $2 AND slug = $3 ORDER BY rev DESC LIMIT $4`, [tenantId, groupId, slug, limit]);
    return r.rows.map((row) => ({
      rev: row.rev as number, title: row.title as string, summary: row.summary as string, authorSeatId: (row.author_seat_id as string) ?? null,
      bytes: Number(row.bytes), createdAt: iso(row.created_at),
    }));
  }
  async revision(tenantId: string, groupId: string, slug: string, rev: number) {
    const r = await this.pool.query(`SELECT content FROM group_doc_revisions WHERE tenant_id = $1 AND group_id = $2 AND slug = $3 AND rev = $4`,
      [tenantId, groupId, slug, rev]);
    return r.rows[0] ? (r.rows[0].content as string) : null;
  }
}

let docStore: DocStore = new MemoryDocStore();
/** Production binds the PostgreSQL store at start-up (src/index.ts); tests may bind their own. */
export function bindDocStore(next: DocStore): void { docStore = next; }
export function groupDocStore(): DocStore { return docStore; }
