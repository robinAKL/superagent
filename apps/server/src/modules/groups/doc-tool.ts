/**
 * group_doc: the shared-document actions behind the MCP tool and the browser's /:id/actions/doc. Reading needs a seat
 * in the group; writing needs a non-guest seat in a live group; freeze / unfreeze / archive need a group manager.
 * Each accepted write leaves a short status line in the group so people see the document moved.
 */
import type { GroupAccess } from './access.js';
import {
  MAX_DOC_BYTES, byteLength, isSlug, outline, patchFind, patchLines, slice, unifiedDiff,
  type Doc, type DocStore, type SaveResult,
} from './docs.js';
import type { GroupStore, Seat } from './store.js';

export class DocError extends Error { constructor(readonly code: string, message: string) { super(message); } }

type Args = Record<string, unknown>;
const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : undefined);
const text = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : undefined);

function view(d: Doc, seats: Seat[]) {
  const who = (id: string | null) => seats.find((s) => s.id === id)?.displayName ?? null;
  const { content: _c, ...meta } = d;
  return { ...meta, createdBy: who(d.createdBySeatId), updatedBy: who(d.updatedBySeatId) };
}

export async function docTool(groups: GroupStore, docs: DocStore, tenantId: string, access: GroupAccess, me: Seat, args: Args) {
  const groupId = access.group.id;
  const act = args.action;
  const seats = access.seats;
  if (act === 'list') return { documents: (await docs.list(tenantId, groupId, args.includeArchived === true)).map((d) => ({ ...d, ...view(d as Doc, seats) })) };

  const slug = args.slug;
  if (!isSlug(slug)) throw new DocError('invalid', 'slug must be 1–64 lowercase letters, digits or dashes, starting with a letter or digit');
  const current = await docs.get(tenantId, groupId, slug);
  const need = () => { if (!current) throw new DocError('not_found', `No document "${slug}"`); return current; };

  if (act === 'outline') { const d = need(); return { slug, rev: d.rev, title: d.title, totalLines: d.lines, headings: outline(d.content) }; }
  if (act === 'read') {
    const d = need();
    const start = int(args.startLine) ?? 1, end = int(args.endLine);
    if (start < 1 || (end !== undefined && end < start)) throw new DocError('invalid', 'startLine must be ≥ 1 and endLine ≥ startLine');
    return { ...view(d, seats), ...slice(d.content, start, end) };
  }
  if (act === 'history') {
    const limit = Math.min(50, Math.max(1, int(args.limit) ?? 20));
    need();
    const revisions = await docs.history(tenantId, groupId, slug, limit);
    return { slug, revisions: revisions.map((r) => ({ ...r, author: seats.find((s) => s.id === r.authorSeatId)?.displayName ?? null })) };
  }
  if (act === 'diff') {
    const d = need();
    const from = int(args.fromRev), to = int(args.toRev) ?? d.rev;
    if (!from) throw new DocError('invalid', 'fromRev is required');
    const [a, b] = await Promise.all([docs.revision(tenantId, groupId, slug, from), to === d.rev ? d.content : docs.revision(tenantId, groupId, slug, to)]);
    if (a === null || b === null) throw new DocError('not_found', 'No such revision');
    const diff = unifiedDiff(a, b, `${slug}@r${from}`, `${slug}@r${to}`);
    const cap = 16 * 1024;
    return { slug, fromRev: from, toRev: to, diff: diff.length > cap ? diff.slice(0, cap) : diff, truncated: diff.length > cap };
  }

  if (act === 'freeze' || act === 'unfreeze' || act === 'archive') {
    if (!access.manage) throw new DocError('forbidden', 'Only a group manager may freeze, unfreeze or archive a document');
    need();
    const d = await docs.setFlags(tenantId, groupId, slug, act === 'archive' ? { archived: true } : { frozen: act === 'freeze' });
    return { document: view(d!, seats) };
  }

  if (act !== 'write' && act !== 'patch') throw new DocError('invalid', 'unknown action');
  if (access.group.archivedAt) throw new DocError('archived', 'The group is archived');
  if (me.role === 'guest') throw new DocError('forbidden', 'Guests may read documents but not change them');
  const idempotencyKey = text(args.idempotencyKey, 128) ?? null;
  const summary = (text(args.summary, 200) ?? '').trim();
  const expectedRev = int(args.expectedRev);
  if (current?.archived) throw new DocError('archived', 'The document is archived');
  if (current?.frozen) throw new DocError('frozen', 'The document is frozen');
  let content: string, title: string;

  if (act === 'write') {
    const body = text(args.content, MAX_DOC_BYTES * 4);
    if (body === undefined) throw new DocError('invalid', 'content is required');
    content = body;
    const heading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
    title = (text(args.title, 120)?.trim() || current?.title || heading || slug).slice(0, 120);
  } else {
    const d = need();
    const replace = typeof args.replace === 'string' ? args.replace : undefined;
    if (replace === undefined) throw new DocError('invalid', 'replace is required (may be empty to delete)');
    let r;
    if (typeof args.find === 'string' && args.find) {
      r = patchFind(d.content, args.find, replace);
      if (!r.ok) throw new DocError('patch_failed', r.error === 'ambiguous' ? `find matches ${r.matches} times; add context so it matches once` : 'find text not found');
    } else {
      const start = int(args.startLine), end = int(args.endLine);
      if (start === undefined || end === undefined) throw new DocError('invalid', 'patch needs find, or startLine + endLine');
      if (expectedRev === undefined) throw new DocError('invalid', 'a line-range patch needs expectedRev');
      r = patchLines(d.content, start, end, replace);
      if (!r.ok) throw new DocError('patch_failed', `line range ${start}..${end} is outside 1..${d.lines}`);
    }
    content = r.content;
    title = d.title;
  }
  if (byteLength(content) > MAX_DOC_BYTES) throw new DocError('too_large', 'A document may hold at most 128 KB');
  // A find-patch applies to the text it just read, so it targets that revision unless the caller named one.
  const base = expectedRev ?? (act === 'patch' ? current!.rev : null);
  const res: SaveResult = await docs.save(tenantId, groupId, { slug, title, content, summary, authorSeatId: me.id, expectedRev: base, idempotencyKey });
  if (!res.ok) {
    if (res.error === 'conflict') throw new DocError('conflict', res.currentRev === null ? `"${slug}" does not exist yet: write it without expectedRev` : `"${slug}" is at r${res.currentRev}: read it and pass expectedRev ${res.currentRev} to replace it`);
    if (res.error === 'doc_limit') throw new DocError('doc_limit', 'This group already holds 50 documents: archive one first');
    throw new DocError(res.error, res.error === 'frozen' ? 'The document is frozen' : 'The document is archived');
  }
  if (!res.duplicate) {
    const line = `📄 ${res.created ? '新建' : '更新'}文档《${res.doc.title}》(${slug} · r${res.doc.rev})${summary ? '：' + summary : ''}`;
    await groups.appendMessage(tenantId, groupId, {
      authorSeatId: me.id, kind: 'status', body: line, mentions: [], tags: [], replyToSeq: null, clientMessageId: `doc:${slug}:r${res.doc.rev}`,
    });
  }
  return { duplicate: res.duplicate, document: view(res.doc, seats) };
}
