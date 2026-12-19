/**
 * v2 group tools over MCP (Streamable HTTP, JSON responses): POST /api/v1/groups/mcp.
 * Identity comes from the signed-in caller (req.user); the seat an agent acts through must be one the caller holds
 * (access.ts). The collaboration rules — which action a message is, who it wakes, the board gates and nextAction —
 * come from @superagent/room-protocol; this file only resolves names to seats, persists, and reports.
 *
 *   group_send   say something: plain chat, @ask (no task) or assign (exactly one task, idempotent on clientMessageId)
 *   group_inbox  what is addressed to my seat after a cursor, my taskInbox and my nextAction
 *   group_task   list | plan_start | claim | submit | verify
 *   group_doc    shared Markdown documents: list | outline | read | write | patch | history | diff | freeze | unfreeze | archive
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { UserContext } from '@superagent/shared';
import {
  assertCanSubmit, assertCanVerify, assertCreateTask, assertDeliverClaim, assertEvidenceComplete, classifyGroupAction,
  nextActionFor, taskInboxFor, whoWakes,
  advanceDiscussion, decideDiscussionOption, recordDiscussionSpeech, startDiscussion, submitDiscussionSummary,
  type Group as PGroup, type Message as PMessage, type Seat as PSeat, type Task as PTask, type WakeDecision,
} from '@superagent/room-protocol';
import { groupAccess, speakingSeat, type GroupAccess } from './access.js';
import { groupDocStore } from './docs.js';
import { DocError, docTool } from './doc-tool.js';
import { groupEventHub } from './listen.js';
import type { DiscussionState, GroupDiscussion, GroupStore, GroupTask, Message, MessageAttachment, NewTask, Seat, TaskEvidence } from './store.js';

/** Server clock. Discussions advance on this time only; callers never supply a timestamp. Tests swap it. */
let clock: () => number = () => Date.now();
export function setGroupClock(fn?: () => number): void { clock = fn ?? (() => Date.now()); }

const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MAX_BODY = 32_000;
const MAX_ATTACHMENTS = 5;
const MAX_DATA_URL = 180_000;
const TAG_RE = /^\s*\[(DECISION|TODO|STATUS|RESULT|PLAN|BLOCKER)\]/gm;

/** Inline attachments for group_send: max 5 files, each dataUrl capped. */
function parseAttachments(raw: unknown): MessageAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: MessageAttachment[] = [];
  for (const item of raw.slice(0, MAX_ATTACHMENTS)) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.slice(0, 128) : '';
    const name = typeof row.name === 'string' ? row.name.slice(0, 200) : '';
    const size = typeof row.size === 'number' && Number.isFinite(row.size) ? Math.max(0, Math.floor(row.size)) : NaN;
    const mimeType = typeof row.mimeType === 'string' ? row.mimeType.slice(0, 120) : '';
    if (!id || !name || !mimeType || !Number.isFinite(size)) continue;
    const dataUrl = typeof row.dataUrl === 'string' ? row.dataUrl : undefined;
    if (dataUrl !== undefined && dataUrl.length > MAX_DATA_URL) continue;
    out.push(dataUrl !== undefined ? { id, name, size, mimeType, dataUrl } : { id, name, size, mimeType });
  }
  return out;
}

const seatArg = { type: 'string', description: 'Your seat id in the group (an agent seat you own). Omit to act as your own person seat.' };
export const groupTools = [
  {
    name: 'group_send',
    description: 'Post to a group. kind=ask: @question, wakes only the people named, creates no task. kind=assign: explicit work order, creates exactly one task for task.owner (verified by task.verifier). Reuse the same clientMessageId when retrying.',
    inputSchema: {
      type: 'object', required: ['groupId', 'text', 'clientMessageId'], additionalProperties: false,
      properties: {
        groupId: { type: 'string' }, seatId: seatArg, text: { type: 'string', minLength: 1, maxLength: MAX_BODY },
        clientMessageId: { type: 'string', minLength: 1, maxLength: 128 },
        kind: { type: 'string', enum: ['chat', 'ask', 'assign', 'status', 'plan'] },
        replyToSeq: { type: 'integer', minimum: 1 },
        task: {
          type: 'object', required: ['title', 'owner', 'verifier'], additionalProperties: false,
          properties: { title: { type: 'string', maxLength: 200 }, dod: { type: 'string', maxLength: 4000 }, owner: { type: 'string' }, verifier: { type: 'string' }, requiresPlanStart: { type: 'boolean' } },
        },
      },
    },
  },
  {
    name: 'group_inbox',
    description: 'Messages after `after` that wake your seat, work events after `afterWork`, your task inbox and the next action the room expects from you.',
    inputSchema: { type: 'object', required: ['groupId'], additionalProperties: false, properties: { groupId: { type: 'string' }, seatId: seatArg, after: { type: 'integer', minimum: 0 }, afterWork: { type: 'integer', minimum: 0 } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'group_wait',
    description: 'Hold until something wakes your seat in this group: a message addressed to you (@, reply, assignment) after `after`, a discussion turn/summary/decision for you opened after `afterEvent`, or a task/plan work event for you after `afterWork`. Returns at once if one is already there. Pass back the returned cursor as after/afterEvent/afterWork; on reconnect pass the last cursor you confirmed and everything since is returned. timeoutMs: 1000–55000 (default 25000).',
    inputSchema: {
      type: 'object', required: ['groupId'], additionalProperties: false,
      properties: { groupId: { type: 'string' }, seatId: seatArg, after: { type: 'integer', minimum: 0 }, afterEvent: { type: 'integer', minimum: 0 }, afterWork: { type: 'integer', minimum: 0 }, timeoutMs: { type: 'integer', minimum: 1000, maximum: 55000 } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'group_discuss',
    description: 'Group discussion thread (not a task; never changes the group mode). start: question + participants (names) + summarizer (one of them), optional minutes/rounds, clientMessageId. speak: your turn in the current round. summarize: the designated summarizer closes it. decide: the group host (a human manager) picks one of the options left when no summary came in time (option = 1-based index). get | list read it. Time is the server\'s; a summary after the deadline is refused.',
    inputSchema: {
      type: 'object', required: ['groupId', 'action'], additionalProperties: false,
      properties: {
        groupId: { type: 'string' }, seatId: seatArg, action: { type: 'string', enum: ['start', 'speak', 'summarize', 'decide', 'get', 'list'] }, id: { type: 'string' },
        question: { type: 'string', maxLength: 4000 }, participants: { type: 'array', items: { type: 'string' }, maxItems: 6 }, summarizer: { type: 'string' },
        minutes: { type: 'number' }, rounds: { type: 'integer' }, clientMessageId: { type: 'string', minLength: 1, maxLength: 128 },
        text: { type: 'string', maxLength: 6000 }, option: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'group_task',
    description: 'Task board. list; plan_start (deliver mode, Lead or manager); claim; submit with evidence (fileListing + fileExcerpt, and runOutput + exitCode or checks); verify (designated verifier only, verdict done|rejected + note).',
    inputSchema: {
      type: 'object', required: ['groupId', 'action'], additionalProperties: false,
      properties: {
        groupId: { type: 'string' }, seatId: seatArg, action: { type: 'string', enum: ['list', 'plan_start', 'claim', 'submit', 'verify'] }, id: { type: 'string' },
        fileListing: { type: 'string' }, fileExcerpt: { type: 'string' }, runOutput: { type: 'string' }, exitCode: { type: 'number' }, checks: { type: 'string' },
        verdict: { type: 'string', enum: ['done', 'rejected'] }, note: { type: 'string', maxLength: 8000 },
      },
    },
  },
  {
    name: 'group_doc',
    description: 'Shared Markdown documents kept in the group (specs, PRDs, contracts). Prefer outline → read (startLine/endLine) → patch over reading or rewriting whole documents. list: metadata only. outline: headings with 1-based line ranges. read: the whole document if small, or a startLine..endLine slice (16 KB cap). write: create (no expectedRev) or replace (expectedRev = the revision you read). patch: unique find + replace (preferred), or startLine + endLine + replace with expectedRev. history: revision metadata. diff: unified diff fromRev → toRev (default current). freeze / unfreeze / archive: group managers only; a frozen document refuses write and patch. Pass idempotencyKey on write/patch so a retry never makes a second revision. Max 128 KB per document, 50 documents per group.',
    inputSchema: {
      type: 'object', required: ['groupId', 'action'], additionalProperties: false,
      properties: {
        groupId: { type: 'string' }, seatId: seatArg,
        action: { type: 'string', enum: ['list', 'outline', 'read', 'write', 'patch', 'history', 'diff', 'freeze', 'unfreeze', 'archive'] },
        slug: { type: 'string', description: 'Document id: lowercase letters, digits and dashes, e.g. "prd" or "api-contract".' },
        title: { type: 'string', maxLength: 120 }, content: { type: 'string' }, summary: { type: 'string', maxLength: 200 },
        find: { type: 'string' }, replace: { type: 'string' },
        startLine: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 0 },
        expectedRev: { type: 'integer', minimum: 1 }, idempotencyKey: { type: 'string', maxLength: 128 },
        fromRev: { type: 'integer', minimum: 1 }, toRev: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 50 }, includeArchived: { type: 'boolean' },
      },
    },
  },
];

class ToolError extends Error { constructor(readonly code: string, message: string) { super(message); } }

type Args = Record<string, unknown>;
const record = (v: unknown): Args | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Args) : undefined);
const str = (v: unknown, max = 500) => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined);
const toolResult = (data: object) => ({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });
const toolError = (code: string, message: string) => ({ isError: true, structuredContent: { error: code, message }, content: [{ type: 'text', text: `${code}: ${message}` }] });

/** Seats named as `@Display Name`, longest name first, each match ending at a non-word boundary (no '@Claude' ⊂ '@Claude Code'). */
export function resolveMentions(text: string, seats: Seat[]): string[] {
  const found: string[] = [];
  let rest = text;
  for (const seat of [...seats].sort((a, b) => b.displayName.length - a.displayName.length)) {
    const name = seat.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`@${name}(?![\\p{L}\\p{N}_])`, 'giu');
    if (re.test(rest)) { found.push(seat.id); rest = rest.replace(re, ' '); }
  }
  return found;
}

const seatByName = (seats: Seat[], name: string) => seats.find((s) => s.displayName.toLowerCase() === name.trim().toLowerCase() || s.id === name.trim());
const nameOf = (seats: Seat[], id: string | null) => (id ? seats.find((s) => s.id === id)?.displayName : undefined);

function protoGroup(access: GroupAccess): PGroup {
  const g = access.group;
  return {
    id: g.id, tenantId: '', kind: g.kind, mode: g.mode, leadSeatId: g.leadSeatId ?? undefined, planStarted: Boolean(g.planStartedAt),
    seats: access.seats.map<PSeat>((s) => ({ id: s.id, displayName: s.displayName, kind: s.kind, isLead: s.id === g.leadSeatId, wakeRules: s.wakeRules as PSeat['wakeRules'] })),
  };
}

/** The protocol view of a stored message. Mentions are the server-resolved seat ids; '@' is neutralised in the text so
 * the protocol never re-derives addressees by substring. */
function protoMessage(m: Message, seats: Seat[]): PMessage {
  const author = seats.find((s) => s.id === m.authorSeatId);
  const kind: PMessage['kind'] = m.kind === 'system' ? 'system' : m.kind === 'status' ? 'status' : m.action === 'ask' ? 'ask' : m.action === 'assign' ? 'assign' : 'chat';
  return {
    id: m.id, groupId: m.groupId, kind, text: m.body.replace(/@/g, '＠'), authorSeatId: m.authorSeatId ?? undefined, authorIsHuman: author?.kind === 'human',
    mentions: m.mentions,
  };
}

function protoTask(t: GroupTask, seats: Seat[]): PTask {
  return {
    id: t.id, title: t.title, dod: t.doneWhen, state: t.state, owner: nameOf(seats, t.ownerSeatId), ownerSeatId: t.ownerSeatId ?? undefined,
    verifier: nameOf(seats, t.verifierSeatId), verifierSeatId: t.verifierSeatId ?? undefined, requiresPlanStart: t.requiresPlanStart,
    createdBy: t.createdBySeatId ?? '', createdAt: Date.parse(t.createdAt), updatedAt: Date.parse(t.updatedAt),
  };
}

const woken = (d: WakeDecision[]) => d.filter((x) => x.wake).map(({ seatId, displayName, reason }) => ({ seatId, displayName, reason }));

function messageWakes(m: Message, task: GroupTask | null, access: GroupAccess) {
  const group = protoGroup(access);
  const out = woken(whoWakes({ type: 'message', message: protoMessage(m, access.seats) }, group));
  // An assign also wakes its owner through the task event (the verifier wakes on submit).
  if (task?.ownerSeatId && !out.some((w) => w.seatId === task.ownerSeatId)) out.push(...woken(whoWakes({ type: 'task', seatIds: [task.ownerSeatId] }, group)));
  return out;
}

const publicTask = (t: GroupTask, seats: Seat[]) => ({ ...t, owner: nameOf(seats, t.ownerSeatId) ?? null, verifier: nameOf(seats, t.verifierSeatId) ?? null });

// ---------------------------------------------------------------- discussions

const isHost = (seat: Seat) => seat.kind === 'human' && seat.role === 'manager';

function discussionView(d: GroupDiscussion, seats: Seat[]) {
  const s = d.state;
  const n = (id: string) => nameOf(seats, id) ?? id;
  return {
    id: d.id, version: d.version, sourceMessageSeq: d.sourceMessageSeq, question: s.question, stage: s.stage, round: s.round, rounds: s.rounds,
    participants: s.participantSeatIds.map(n), summarizer: n(s.summarizerSeatId), startedBy: s.createdBySeatId ? n(s.createdBySeatId) : null,
    createdAt: new Date(s.createdAt).toISOString(), dueAt: new Date(s.dueAt).toISOString(),
    turns: s.turns.map((t) => ({ round: t.round, seat: n(t.seatId), text: t.text, absent: Boolean(t.absent) })),
    conclusion: s.conclusion ? { ...s.conclusion, by: s.conclusion.by === 'system' ? 'system' : n(s.conclusion.by), at: new Date(s.conclusion.at).toISOString() } : null,
  };
}

const wakeView = (ids: string[], seats: Seat[]) => [...new Set(ids)].map((id) => ({ seatId: id, displayName: nameOf(seats, id) ?? id, reason: 'discussion' }));

/**
 * Brings a stored discussion up to the server clock: marks absentees, opens the next round, enters summing, or — once
 * dueAt passes without a summary — closes it with options (persisted, by 'system'). Every step that changes the state is
 * written with an optimistic version; a lost race re-reads and tries again.
 */
async function settle(store: GroupStore, tenantId: string, groupId: string, d: GroupDiscussion, seats: Seat[]): Promise<{ d: GroupDiscussion; wakes: string[] }> {
  const label = (id: string) => nameOf(seats, id) ?? id;
  const wakes: string[] = [];
  for (let i = 0; i < 12 && d.state.stage !== 'closed'; i++) {
    const r = advanceDiscussion(d.state, clock(), label);
    if (!r.ok) throw new ToolError(r.error.code, r.error.message);
    const next = r.value.discussion;
    if (JSON.stringify(next) === JSON.stringify(d.state)) break;
    const timedOut = r.value.closed && next.conclusion?.by === 'system';
    const saved = await store.saveDiscussion(tenantId, groupId, d.id, d.version, next, {
      kind: timedOut ? 'timeout' : 'advance', actorSeatId: null,
      detail: timedOut ? { options: next.conclusion!.options } : { round: next.round, stage: next.stage, absent: next.turns.filter((t) => t.absent).map((t) => `${t.round}:${label(t.seatId)}`) },
    });
    if (!saved) { // someone else moved it; continue from what is stored now
      const fresh = await store.getDiscussion(tenantId, groupId, d.id);
      if (!fresh) throw new ToolError('not_found', 'Discussion not found');
      d = fresh; continue;
    }
    d = saved; wakes.push(...r.value.wakeSeatIds);
  }
  return { d, wakes };
}

async function save(store: GroupStore, tenantId: string, groupId: string, d: GroupDiscussion, next: DiscussionState, kind: 'speak' | 'summary' | 'decide', actor: string, detail: Record<string, unknown>) {
  const saved = await store.saveDiscussion(tenantId, groupId, d.id, d.version, next, { kind, actorSeatId: actor, detail });
  if (!saved) throw new ToolError('conflict', 'The discussion changed; read it again');
  return saved;
}

async function discussTool(store: GroupStore, tenantId: string, access: GroupAccess, me: Seat, args: Args) {
  const groupId = access.group.id;
  const seats = access.seats;
  const act = args.action;
  const refuse = (code: string, message: string): never => { throw new ToolError(code, message); };

  if (act === 'list') {
    const all = await store.listDiscussions(tenantId, groupId);
    const out: ReturnType<typeof discussionView>[] = [];
    for (const d of all) out.push(discussionView((await settle(store, tenantId, groupId, d, seats)).d, seats));
    return { mode: access.group.mode, discussions: out };
  }

  if (act === 'start') {
    if (access.group.archivedAt) refuse('archived', 'The group is archived');
    const question = typeof args.question === 'string' ? args.question.trim() : '';
    const clientMessageId = str(args.clientMessageId, 128) ?? refuse('invalid', 'clientMessageId is required');
    const names = Array.isArray(args.participants) ? args.participants : [];
    const participants = names.map((n) => (typeof n === 'string' ? seatByName(seats, n) : undefined));
    if (!participants.length || participants.some((p) => !p)) refuse('invalid', 'participants must be seats in this group');
    const summarizer = typeof args.summarizer === 'string' ? seatByName(seats, args.summarizer) : undefined;
    if (!summarizer) refuse('invalid', 'summarizer must be a seat in this group');
    // The nesting check needs every open discussion at the current server time.
    const open: DiscussionState[] = [];
    for (const d of await store.listDiscussions(tenantId, groupId)) open.push((await settle(store, tenantId, groupId, d, seats)).d.state);
    const ids = participants.map((p) => p!.id);
    const saved = await store.startDiscussion(tenantId, groupId, {
      authorSeatId: me.id, kind: 'message', action: 'discuss', body: question || '(discussion)', mentions: [...new Set(ids.filter((id) => id !== me.id))],
      tags: [], replyToSeq: null, clientMessageId,
    }, (id) => {
      const r = startDiscussion({
        id, groupId, question, participantSeatIds: ids, summarizerSeatId: summarizer!.id, starterSeatId: me.id, now: clock(),
        minutes: typeof args.minutes === 'number' ? args.minutes : undefined, rounds: typeof args.rounds === 'number' ? args.rounds : undefined,
        openDiscussions: open, groupMode: access.group.mode,
      });
      if (!r.ok) throw new ToolError(r.error.code, r.error.message);
      return r.value.discussion;
    }, me.id);
    if (!saved) refuse('archived', 'The group is archived');
    if (!saved!.discussion) refuse('invalid', 'clientMessageId was already used by a message that is not a discussion');
    const d = saved!.discussion!;
    return {
      duplicate: saved!.duplicate, message: saved!.message, discussion: discussionView(d, seats), createsTask: false, groupMode: access.group.mode,
      wakes: saved!.duplicate ? [] : wakeView(d.state.participantSeatIds, seats),
    };
  }

  const id = str(args.id, 50) ?? refuse('invalid', 'id is required');
  const stored = await store.getDiscussion(tenantId, groupId, id);
  if (!stored) refuse('not_found', 'Discussion not found');
  // Every action first brings the discussion to the server clock, so a deadline that has passed is applied before
  // anything else is accepted.
  const { d, wakes: settled } = await settle(store, tenantId, groupId, stored!, seats);
  const label = (sid: string) => nameOf(seats, sid) ?? sid;

  if (act === 'get') return { discussion: discussionView(d, seats), wakes: wakeView(settled, seats) };

  if (act === 'speak') {
    const text = typeof args.text === 'string' ? args.text : '';
    const r = recordDiscussionSpeech(d.state, me.id, text);
    if (!r.ok) refuse(r.error.code, r.error.message);
    const spoken = await save(store, tenantId, groupId, d, (r as { value: DiscussionState }).value, 'speak', me.id, { round: d.state.round, chars: text.trim().length });
    const after = await settle(store, tenantId, groupId, spoken, seats);
    return { discussion: discussionView(after.d, seats), wakes: wakeView([...settled, ...after.wakes], seats) };
  }

  if (act === 'summarize') {
    const r = submitDiscussionSummary(d.state, me.id, typeof args.text === 'string' ? args.text : '', clock(), label);
    if (!r.ok) {
      const why = d.state.conclusion?.by === 'system' ? `${r.error.message} (deadline passed; options are with the group host)` : r.error.message;
      refuse(r.error.code, why);
    }
    const next = (r as { value: DiscussionState }).value;
    const saved = await save(store, tenantId, groupId, d, next, 'summary', me.id, { kind: next.conclusion!.kind });
    return { discussion: discussionView(saved, seats) };
  }

  if (act === 'decide') {
    if (!isHost(me)) refuse('discussion_not_host', 'Only the group host (a human manager) may pick an option');
    const options = d.state.conclusion?.kind === 'options' ? d.state.conclusion.options : [];
    const pick = Number.isInteger(args.option) ? options[(args.option as number) - 1] : undefined;
    if (d.state.conclusion?.kind === 'options' && !pick) refuse('invalid', `option must be 1..${options.length}`);
    const r = decideDiscussionOption(d.state, me.id, pick ?? '', clock(), { isHost: true });
    if (!r.ok) refuse(r.error.code, r.error.message);
    const saved = await save(store, tenantId, groupId, d, (r as { value: DiscussionState }).value, 'decide', me.id, { option: args.option, text: pick });
    return { discussion: discussionView(saved, seats) };
  }
  throw new ToolError('invalid', 'unknown action');
}

/** Discussions waiting on this seat: its turn, its summary, or (for the host) options to decide. */
async function discussionInbox(store: GroupStore, tenantId: string, access: GroupAccess, me: Seat) {
  const out: Array<{ id: string; stage: string; round: number; need: 'speak' | 'summarize' | 'decide' }> = [];
  for (const stored of await store.listDiscussions(tenantId, access.group.id)) {
    const { d } = await settle(store, tenantId, access.group.id, stored, access.seats);
    const s = d.state;
    const turn = s.turns.find((t) => t.round === s.round && t.seatId === me.id && !t.text && !t.absent);
    const need = s.stage === 'discussing' && turn ? 'speak'
      : s.stage === 'summing' && s.summarizerSeatId === me.id ? 'summarize'
        : s.stage === 'closed' && s.conclusion?.kind === 'options' && isHost(me) ? 'decide' : null;
    if (need) out.push({ id: d.id, stage: s.stage, round: s.round, need });
  }
  return out;
}

/** Messages after `after` that wake `me`, with the inbox's own rules (the same filter group_inbox uses). */
async function addressedTo(store: GroupStore, tenantId: string, access: GroupAccess, me: Seat, after: number) {
  const messages = await store.listMessages(tenantId, access.group.id, after, 500);
  const tasks = messages.length ? await store.listTasks(tenantId, access.group.id) : [];
  const addressed = messages.filter((m) => {
    if (m.authorSeatId === me.id) return false;
    const t = tasks.find((x) => x.sourceMessageSeq === m.seq);
    return messageWakes(m, t ?? null, access).some((w) => w.seatId === me.id);
  }).map((m) => ({ seq: m.seq, id: m.id, action: m.action, authorSeatId: m.authorSeatId, body: m.body }));
  return { addressed, cursor: messages.length ? messages[messages.length - 1]!.seq : after };
}

/**
 * Discussions where my seat has to act and the event that opened that need (the round/stage start) is after
 * `afterEvent`. Later events inside the same round (others speaking) do not re-announce it.
 */
async function discussionWakes(store: GroupStore, tenantId: string, access: GroupAccess, me: Seat, afterEvent: number) {
  const need = await discussionInbox(store, tenantId, access, me);
  const out: Array<{ id: string; stage: string; round: number; need: string; eventId: number }> = [];
  let cursor = afterEvent;
  for (const d of await store.listDiscussions(tenantId, access.group.id)) {
    const events = await store.listDiscussionEvents(tenantId, access.group.id, d.id);
    for (const e of events) cursor = Math.max(cursor, e.eventId);
    const n = need.find((x) => x.id === d.id);
    if (!n) continue;
    const opening = events.filter((e) => e.toStage === n.stage && e.round === n.round).reduce((m, e) => Math.min(m, e.eventId), Infinity);
    if (Number.isFinite(opening) && opening > afterEvent) out.push({ ...n, eventId: opening });
  }
  return { discussions: out, cursor };
}

/**
 * Task/plan events after `afterWork` that target `me`. Cursor advances over every scanned event id
 * (same pattern as discussion afterEvent), even when the event wakes someone else.
 */
async function workWakes(store: GroupStore, tenantId: string, access: GroupAccess, me: Seat, afterWork: number) {
  const events = await store.listTaskEvents(tenantId, access.group.id);
  const tasks = await store.listTasks(tenantId, access.group.id);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  type WorkItem = {
    eventId: number; targetSeatId: string; kind: 'task' | 'plan_start';
    taskId?: string; state?: string; cause?: string; sourceMessageSeq?: number | null;
  };
  const work: WorkItem[] = [];
  let cursor = afterWork;
  for (const e of events) {
    cursor = Math.max(cursor, e.eventId);
    if (e.eventId <= afterWork) continue;
    if (e.kind === 'plan_start') {
      // Owners of plan-gated todos still waiting for plan-start.
      for (const t of tasks) {
        if (!t.requiresPlanStart || t.state !== 'todo' || !t.ownerSeatId || t.ownerSeatId !== me.id) continue;
        work.push({ eventId: e.eventId, targetSeatId: me.id, kind: 'plan_start' });
      }
      continue;
    }
    const task = e.taskId && e.taskId !== '-' ? byId.get(e.taskId) : undefined;
    let target: string | null = null;
    let cause: string | null = null;
    if (e.kind === 'create') { target = task?.ownerSeatId ?? null; cause = 'assign'; }
    else if (e.kind === 'submit') { target = task?.verifierSeatId ?? null; cause = 'submit'; }
    else if (e.kind === 'verify' && e.toState === 'rejected') { target = task?.ownerSeatId ?? null; cause = 'reject'; }
    else continue;
    if (!target || target !== me.id || !task || !cause) continue;
    work.push({
      eventId: e.eventId, targetSeatId: target, kind: 'task', taskId: task.id, state: task.state, cause,
      sourceMessageSeq: task.sourceMessageSeq,
    });
  }
  return { work, cursor };
}

async function resolveSeat(store: GroupStore, user: UserContext, groupId: string, args: Args) {
  const access = await groupAccess(store, user, groupId);
  if (!access?.read) throw new ToolError('forbidden', 'No access to this group');
  const seatId = args.seatId === undefined ? undefined : str(args.seatId, 200);
  const me = speakingSeat(access, seatId);
  if (!me) throw new ToolError('forbidden', 'You do not hold that seat in this group');
  return { access, me };
}

/** group_wait: authorisation and wake rules are re-evaluated on every check, so a seat removed mid-wait stops waking. */
async function waitTool(store: GroupStore, user: UserContext, groupId: string, args: Args, signal?: AbortSignal) {
  const tenantId = user.tenantId;
  const first = await resolveSeat(store, user, groupId, args);
  const after = Number.isInteger(args.after) ? Math.max(0, args.after as number) : 0;
  const afterEvent = Number.isInteger(args.afterEvent) ? Math.max(0, args.afterEvent as number) : 0;
  const afterWork = Number.isInteger(args.afterWork) ? Math.max(0, args.afterWork as number) : 0;
  const timeoutMs = Number.isInteger(args.timeoutMs) ? Math.min(55_000, Math.max(1_000, args.timeoutMs as number)) : 25_000;
  let cursor = { after, afterEvent, afterWork };
  const started = Date.now();
  let checks = 0;
  const check = async () => {
    checks++;
    const { access, me } = checks === 1 ? first : await resolveSeat(store, user, groupId, args);
    // Each check reads from the caller's cursor, so what was scanned but did not wake this seat is still skipped.
    const m = await addressedTo(store, tenantId, access, me, after);
    const d = await discussionWakes(store, tenantId, access, me, afterEvent);
    const w = await workWakes(store, tenantId, access, me, afterWork);
    cursor = { after: m.cursor, afterEvent: d.cursor, afterWork: w.cursor };
    return m.addressed.length || d.discussions.length || w.work.length
      ? { addressed: m.addressed, discussions: d.discussions, work: w.work }
      : null;
  };
  const r = await groupEventHub().wait(tenantId, groupId, check, { timeoutMs, signal, afterFirstCheck: waitHook });
  return {
    seat: { id: first.me.id, displayName: first.me.displayName }, woken: r.value !== null, timedOut: r.timedOut,
    addressed: r.value?.addressed ?? [], discussions: r.value?.discussions ?? [], work: r.value?.work ?? [],
    cursor, waitedMs: Date.now() - started, checks,
  };
}

let waitHook: (() => Promise<void>) | undefined;
/** Test hook: runs inside group_wait after its first (empty) read and before it starts waiting. */
export function setGroupWaitHook(fn?: () => Promise<void>): void { waitHook = fn; }

export async function callGroupTool(store: GroupStore, user: UserContext, name: string, args: Args, signal?: AbortSignal) {
  const groupId = str(args.groupId, 200);
  if (!groupId) throw new ToolError('invalid', 'groupId is required');
  if (name === 'group_wait') return waitTool(store, user, groupId, args, signal);
  const { access, me } = await resolveSeat(store, user, groupId, args);
  const tenantId = user.tenantId;
  const seats = access.seats;

  if (name === 'group_send') {
    if (access.group.archivedAt) throw new ToolError('archived', 'The group is archived');
    const body = typeof args.text === 'string' ? args.text : '';
    const attachments = parseAttachments(args.attachments);
    if (body.length > MAX_BODY) throw new ToolError('invalid', 'text must be at most 32000 characters');
    if (!body.trim() && !attachments.length) throw new ToolError('invalid', 'text or attachments required');
    const clientMessageId = str(args.clientMessageId, 128);
    if (!clientMessageId) throw new ToolError('invalid', 'clientMessageId is required');
    const kindArg = args.kind ?? 'chat';
    if (!['chat', 'ask', 'assign', 'status', 'plan'].includes(kindArg as string)) throw new ToolError('invalid', 'unknown kind');
    const taskArg = record(args.task);
    // §9.4: only kind=assign may carry task; other kinds with task are refused (do not silently create a card).
    if (taskArg && kindArg !== 'assign') throw new ToolError('invalid', 'task is only allowed with kind=assign');
    const mentions = resolveMentions(body, seats.filter((s) => s.id !== me.id));
    let replyToSeq: number | null = null;
    if (args.replyToSeq !== undefined) {
      if (!Number.isInteger(args.replyToSeq)) throw new ToolError('invalid', 'replyToSeq must be an integer');
      const target = await store.getMessage(tenantId, groupId, args.replyToSeq as number);
      if (!target) throw new ToolError('invalid', 'reply target not found');
      replyToSeq = target.seq;
      if (target.authorSeatId && target.authorSeatId !== me.id && seats.some((s) => s.id === target.authorSeatId)) mentions.push(target.authorSeatId);
    }
    const action = classifyGroupAction({ kind: kindArg === 'chat' ? undefined : (kindArg as 'ask' | 'assign'), createTask: Boolean(taskArg), mentions });
    let draft: NewTask | null = null;
    if (action.createsTask) {
      if (!taskArg) throw new ToolError('invalid', 'assign needs task {title, owner, verifier}');
      const title = str(taskArg.title, 200);
      const owner = typeof taskArg.owner === 'string' ? seatByName(seats, taskArg.owner) : undefined;
      const verifier = typeof taskArg.verifier === 'string' ? seatByName(seats, taskArg.verifier) : undefined;
      if (!title || !owner || !verifier) throw new ToolError('invalid', 'task needs a title and an owner and verifier seated in this group');
      const gate = assertCreateTask({ owner: owner.displayName, verifier: verifier.displayName });
      if (!gate.ok) throw new ToolError(gate.error.code, gate.error.message);
      if (!mentions.includes(owner.id)) mentions.push(owner.id);
      draft = {
        title, doneWhen: typeof taskArg.dod === 'string' ? taskArg.dod.slice(0, 4000) : '', ownerSeatId: owner.id, verifierSeatId: verifier.id,
        requiresPlanStart: taskArg.requiresPlanStart !== false, createdBySeatId: me.id,
      };
    }
    const kind = kindArg === 'status' ? 'status' : kindArg === 'plan' ? 'plan' : 'message';
    const saved = await store.appendWithTask(tenantId, groupId, {
      authorSeatId: me.id, kind, action: action.action === 'plain' ? 'plain' : action.action, body, mentions: [...new Set(mentions)],
      tags: [...new Set([...body.matchAll(TAG_RE)].map((m) => m[1]!))], replyToSeq, clientMessageId, attachments,
    }, draft);
    if (!saved) throw new ToolError('archived', 'The group is archived');
    if (!saved.duplicate) groupEventHub().wakeGroup(tenantId, groupId);
    return {
      duplicate: saved.duplicate, action: saved.message.action, message: saved.message,
      task: saved.task ? publicTask(saved.task, seats) : null,
      // Retries with the same clientMessageId must not look like fresh wakes.
      wakes: saved.duplicate ? [] : messageWakes(saved.message, saved.task, access),
    };
  }

  if (name === 'group_discuss') return discussTool(store, tenantId, access, me, args);
  if (name === 'group_doc') {
    try {
      return await docTool(store, groupDocStore(), tenantId, access, me, args);
    } catch (e) {
      if (e instanceof DocError) throw new ToolError(e.code, e.message);
      throw e;
    }
  }

  const tasks = await store.listTasks(tenantId, groupId);
  const board = { tasks: tasks.map((t) => protoTask(t, seats)) };
  const planStarted = Boolean(access.group.planStartedAt);

  if (name === 'group_inbox') {
    const after = Number.isInteger(args.after) ? (args.after as number) : 0;
    const afterWork = Number.isInteger(args.afterWork) ? Math.max(0, args.afterWork as number) : 0;
    const { addressed, cursor } = await addressedTo(store, tenantId, access, me, after);
    const w = await workWakes(store, tenantId, access, me, afterWork);
    const inbox = taskInboxFor(board, me.displayName);
    return {
      seat: { id: me.id, displayName: me.displayName }, mode: access.group.mode, planStarted,
      cursor, afterWork: w.cursor, addressed, work: w.work, taskInbox: inbox,
      nextAction: nextActionFor({ inbox, mode: access.group.mode, planStarted }),
      discussions: await discussionInbox(store, tenantId, access, me),
    };
  }

  if (name !== 'group_task') throw new ToolError('invalid', 'Unknown tool');
  const act = args.action;
  if (act === 'list') return { mode: access.group.mode, planStarted, tasks: tasks.map((t) => publicTask(t, seats)) };
  if (act === 'plan_start') {
    if (access.group.mode !== 'deliver') throw new ToolError('invalid', 'plan_start applies to deliver mode only');
    const allowed = me.id === access.group.leadSeatId || (me.kind === 'human' && me.role === 'manager');
    if (!allowed) throw new ToolError('forbidden', 'Only the Lead or a manager may issue plan-start');
    const g = await store.startPlan(tenantId, groupId, me.id);
    groupEventHub().wakeGroup(tenantId, groupId);
    return { mode: g!.mode, planStarted: Boolean(g!.planStartedAt), planStartedAt: g!.planStartedAt };
  }
  const id = str(args.id, 50);
  const task = id ? tasks.find((t) => t.id === id) : undefined;
  if (!task) throw new ToolError('not_found', 'Task not found');
  const pt = protoTask(task, seats);
  const refuse = (code: string, message: string): never => { throw new ToolError(code, message); };

  if (act === 'claim') {
    if (task.ownerSeatId && task.ownerSeatId !== me.id) refuse('not_owner', `Task ${task.id} is assigned to ${pt.owner}`);
    const gate = assertDeliverClaim(pt, me.displayName, { mode: access.group.mode, planStarted });
    if (!gate.ok) refuse(gate.error.code, gate.error.message);
    if (task.state === 'in_progress') return { task: publicTask(task, seats) };
    const next = await store.transitionTask(tenantId, groupId, task.id, { from: task.state, to: 'in_progress', kind: 'claim', actorSeatId: me.id, ownerSeatId: me.id });
    if (!next) refuse('conflict', 'The task changed; read it again');
    return { task: publicTask(next!, seats) };
  }
  if (act === 'submit') {
    const can = assertCanSubmit(pt, me.displayName);
    if (!can.ok) refuse(can.error.code, can.error.message);
    const ev = assertEvidenceComplete({
      fileListing: args.fileListing as string, fileExcerpt: args.fileExcerpt as string, runOutput: args.runOutput as string,
      exitCode: args.exitCode as number, checks: args.checks as string,
    });
    if (!ev.ok) return refuse(ev.error.code, ev.error.message);
    const evidence: TaskEvidence = { ...ev.value, submittedBySeatId: me.id, at: new Date().toISOString() };
    const next = await store.transitionTask(tenantId, groupId, task.id, { from: task.state, to: 'awaiting_review', kind: 'submit', actorSeatId: me.id, evidence });
    if (!next) refuse('conflict', 'The task changed; read it again');
    groupEventHub().wakeGroup(tenantId, groupId);
    return { task: publicTask(next!, seats), wakes: woken(whoWakes({ type: 'task', seatIds: next!.verifierSeatId ? [next!.verifierSeatId] : [] }, protoGroup(access))) };
  }
  if (act === 'verify') {
    const verdict = args.verdict;
    if (verdict !== 'done' && verdict !== 'rejected') refuse('invalid', 'verdict must be done or rejected');
    const note = str(args.note, 8000);
    if (!note) refuse('invalid', 'a verdict needs a note: what you re-ran or opened and what you saw');
    const can = assertCanVerify(pt, me.displayName);
    if (!can.ok) refuse(can.error.code, can.error.message);
    const next = await store.transitionTask(tenantId, groupId, task.id, {
      from: 'awaiting_review', to: verdict as 'done' | 'rejected', kind: 'verify', actorSeatId: me.id,
      verdict: { verdict: verdict as 'done' | 'rejected', note, bySeatId: me.id, at: new Date().toISOString() },
    });
    if (!next) refuse('conflict', 'The task changed; read it again');
    groupEventHub().wakeGroup(tenantId, groupId);
    return { task: publicTask(next!, seats) };
  }
  throw new ToolError('invalid', 'unknown action');
}

export function mountGroupMcp(app: FastifyInstance, store: () => GroupStore): void {
  // Browser requests use the same authenticated domain operations. The agent MCP endpoint still rejects Origin.
  app.post<{ Params: { id: string; op: string } }>('/:id/actions/:op', { bodyLimit: 256 * 1024 }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const args = record(req.body);
    if (req.headers['x-group-action'] !== '1' || !args || !['send', 'task', 'discuss', 'doc'].includes(req.params.op))
      return reply.code(400).send({ error: 'invalid_action' });
    if (!req.user) return reply.code(401).send({ error: 'unauthorized' });
    try {
      return await callGroupTool(store(), req.user, 'group_' + req.params.op, { ...args, groupId: req.params.id });
    } catch (e) {
      if (!(e instanceof ToolError)) throw e;
      return reply.code(e.code === 'forbidden' ? 403 : e.code === 'conflict' || e.code === 'frozen' ? 409 : e.code === 'not_found' ? 404 : 400).send({ error: e.code, message: e.message });
    }
  });
  app.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp',
    bodyLimit: 256 * 1024,
    onRequest: async (req, reply) => { if (req.headers.origin !== undefined) return reply.code(403).send(); },
    handler: async (req: FastifyRequest, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (req.method !== 'POST') return reply.header('Allow', 'POST').code(405).send();
      const message = record(req.body);
      const id = message?.id;
      const hasId = id === null || typeof id === 'number' || typeof id === 'string';
      const fail = (code: number, text: string, status = 200) => reply.code(status).send({ jsonrpc: '2.0', id: hasId ? id : null, error: { code, message: text } });
      const protocol = req.headers['mcp-protocol-version'];
      if (protocol !== undefined && (typeof protocol !== 'string' || !versions.includes(protocol))) return fail(-32600, 'Unsupported MCP protocol version', 400);
      if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string' || (id !== undefined && !hasId)) return fail(-32600, 'Invalid Request', 400);
      if (id === undefined) return reply.code(202).send();
      const params = record(message.params);
      const success = (result: object) => ({ jsonrpc: '2.0', id, result });
      switch (message.method) {
        case 'initialize': {
          const requested = params?.protocolVersion;
          if (typeof requested !== 'string') return fail(-32602, 'protocolVersion is required');
          return success({ protocolVersion: versions.includes(requested) ? requested : versions[0], capabilities: { tools: {} }, serverInfo: { name: 'superagent-groups', version: '0.1.0' } });
        }
        case 'ping': return success({});
        case 'tools/list': return success({ tools: groupTools });
        case 'tools/call': {
          const args = record(params?.arguments);
          const name = params?.name;
          if (!args || typeof name !== 'string') return fail(-32602, 'Tool name and arguments are required');
          if (!groupTools.some((t) => t.name === name)) return fail(-32602, 'Unknown tool');
          // A held group_wait ends (and drops its waiter) when the caller goes away.
          const gone = new AbortController();
          const onClose = () => { if (!reply.raw.writableEnded) gone.abort(); };
          reply.raw.once('close', onClose);
          try {
            return success(toolResult(await callGroupTool(store(), req.user!, name, args, gone.signal)));
          } catch (e) {
            if (e instanceof ToolError) return success(toolError(e.code, e.message));
            req.log.error({ err: e }, 'group tool failed');
            return fail(-32603, 'Group request failed');
          } finally {
            reply.raw.off('close', onClose);
          }
        }
        default: return fail(-32601, 'Method not found');
      }
    },
  });
}

