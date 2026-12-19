/**
 * v2 groups store (refactor plan §5): groups, seats and permanent messages. Every call names its tenant explicitly
 * and every statement filters on it, so one company's rows can never be reached from another company's request.
 * PostgreSQL is the source of truth (PgGroupStore); MemoryGroupStore has the same contract for dev and unit tests.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Discussion } from '@superagent/room-protocol';

export type GroupKind = 'project' | 'topic' | 'direct';
export type GroupMode = 'open' | 'sequential' | 'deliver';
export type Visibility = 'private' | 'tenant';
export type SeatKind = 'human' | 'agent';
export type SeatRole = 'manager' | 'member' | 'guest';
export type PermissionMode = 'strict' | 'standard' | 'full';
export type MessageKind = 'message' | 'status' | 'system' | 'plan';
/** The group action a message carried (plan §9.2): only assign creates a task. */
export type MessageAction = 'plain' | 'ask' | 'assign' | 'discuss';
export type TaskState = 'todo' | 'in_progress' | 'blocked' | 'awaiting_review' | 'done' | 'rejected' | 'cancelled';

export interface Group {
  id: string;
  kind: GroupKind;
  name: string;
  purpose: string;
  mode: GroupMode;
  leadSeatId: string | null;
  visibility: Visibility;
  retentionDays: number | null;
  createdBy: string;
  createdAt: string;
  archivedAt: string | null;
  /** deliver mode: when the Lead / a manager issued plan-start (null = not yet). */
  planStartedAt: string | null;
}

export interface Seat {
  employeeId?: string | null;
  id: string;
  groupId: string;
  kind: SeatKind;
  userId: string | null;
  ownerUserId: string | null;
  deviceId: string | null;
  adapter: string | null;
  workspacePath: string | null;
  displayName: string;
  role: SeatRole;
  wakeRules: Record<string, unknown>;
  permissionMode: PermissionMode | null;
  createdAt: string;
}

/** Name-book entry for a removed seat that still authored messages — id + displayName only. */
export type AuthorSeatName = { id: string; displayName: string };

/** File carried on a group message (inline dataUrl for small images / chips). */
export type MessageAttachment = { id: string; name: string; size: number; mimeType: string; dataUrl?: string };

export interface Message {
  id: string;
  groupId: string;
  seq: number;
  authorSeatId: string | null;
  /** Display name resolved even when the author seat is historical (removed_at set). */
  authorDisplayName?: string | null;
  kind: MessageKind;
  body: string;
  mentions: string[];
  tags: string[];
  replyToSeq: number | null;
  clientMessageId: string;
  action: MessageAction;
  attachments?: MessageAttachment[];
  createdAt: string;
}

export interface TaskEvidence { fileListing: string; fileExcerpt: string; runOutput?: string; exitCode?: number; checks?: string; submittedBySeatId?: string; at?: string }
export interface TaskVerdict { verdict: 'done' | 'rejected'; note?: string; bySeatId: string; at: string }

export interface GroupTask {
  id: string;
  groupId: string;
  title: string;
  doneWhen: string;
  ownerSeatId: string | null;
  verifierSeatId: string | null;
  state: TaskState;
  evidence: TaskEvidence | null;
  verdict: TaskVerdict | null;
  requiresPlanStart: boolean;
  createdBySeatId: string | null;
  sourceMessageSeq: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewTask { title: string; doneWhen: string; ownerSeatId: string | null; verifierSeatId: string | null; requiresPlanStart?: boolean; createdBySeatId: string | null }
export type TaskEventKind = 'create' | 'claim' | 'submit' | 'verify' | 'plan_start';
/** eventId is a per-group monotonic seq (PG: group_task_events.id) for group_wait afterWork. */
export interface TaskEvent { eventId: number; taskId: string; kind: TaskEventKind; actorSeatId: string | null; fromState: string | null; toState: string | null; detail: Record<string, unknown>; createdAt: string }
/** A board change applied only if the task is still in `from` (refused or raced attempts change nothing). */
export interface TaskTransition { from: TaskState; to: TaskState; kind: TaskEventKind; actorSeatId: string; ownerSeatId?: string; evidence?: TaskEvidence; verdict?: TaskVerdict }

/** The protocol's discussion document (@superagent/room-protocol Discussion), stored as-is. */
export type DiscussionState = Discussion;
export type DiscussionEventKind = 'start' | 'speak' | 'advance' | 'summary' | 'timeout' | 'decide';
export interface GroupDiscussion { id: string; groupId: string; version: number; state: DiscussionState; sourceMessageSeq: number; createdAt: string; updatedAt: string }
/** eventId increases with every event a store writes (PG: bigserial), so a waiter can keep a cursor over them. */
export interface DiscussionEvent { eventId: number; discussionId: string; kind: DiscussionEventKind; actorSeatId: string | null; fromStage: string | null; toStage: string | null; round: number | null; version: number; final: boolean; detail: Record<string, unknown>; createdAt: string }
export interface DiscussionWrite { kind: DiscussionEventKind; actorSeatId: string | null; detail?: Record<string, unknown> }
export interface StartResult { message: Message; duplicate: boolean; /** null when the clientMessageId was already used by a message that is not a discussion start. */ discussion: GroupDiscussion | null }

export interface NewGroup { kind?: GroupKind; name: string; purpose?: string; mode?: GroupMode; visibility?: Visibility; retentionDays?: number | null; createdBy: string }
export type NewSeat = Omit<Seat, 'id' | 'groupId' | 'createdAt' | 'role' | 'wakeRules' | 'permissionMode' | 'deviceId' | 'workspacePath' | 'userId' | 'ownerUserId' | 'adapter'> & Partial<Pick<Seat, 'role' | 'wakeRules' | 'permissionMode' | 'deviceId' | 'workspacePath' | 'userId' | 'ownerUserId' | 'adapter'>>;
export interface NewMessage { authorSeatId: string | null; kind?: MessageKind; action?: MessageAction; body: string; mentions: string[]; tags: string[]; replyToSeq: number | null; clientMessageId: string; attachments?: MessageAttachment[] }
export interface AppendResult { message: Message; duplicate: boolean; task: GroupTask | null }
export type GroupPatch = Partial<Pick<Group, 'name' | 'purpose' | 'mode' | 'leadSeatId' | 'visibility' | 'retentionDays'>>;

function modeChange(from: GroupMode, to: GroupMode): NewMessage {
  return {
    kind: 'system', authorSeatId: null, body: `Group mode: ${from} → ${to}`,
    tags: ['MODE_CHANGE', from, to], mentions: [], replyToSeq: null, clientMessageId: randomUUID(),
  };
}

export interface GroupStore {
  createGroup(tenantId: string, input: NewGroup, creatorSeat: NewSeat, agents?: NewSeat[]): Promise<{ group: Group; seat: Seat }>;
  getGroup(tenantId: string, groupId: string): Promise<Group | null>;
  /** Groups the user created or has a seat in (as a person or as an agent's owner), plus tenant-visible ones. Admins see all. */
  listGroups(tenantId: string, userId: string, all: boolean): Promise<Group[]>;
  updateGroup(tenantId: string, groupId: string, patch: GroupPatch): Promise<Group | null>;
  archiveGroup(tenantId: string, groupId: string): Promise<boolean>;
  /** Soft-deletes the group: getGroup/listGroups stop returning it and every write refuses it. False if already gone. */
  deleteGroup(tenantId: string, groupId: string, by: string): Promise<boolean>;
  listSeats(tenantId: string, groupId: string): Promise<Seat[]>;
  /** Removed seats that authored a message — {id, displayName} only (no device/workspace/owner leak). */
  listAuthorSeats(tenantId: string, groupId: string): Promise<AuthorSeatName[]>;
  addSeat(tenantId: string, groupId: string, seat: NewSeat): Promise<Seat>;
  removeSeat(tenantId: string, groupId: string, seatId: string): Promise<boolean>;
  /** Appends a message; a repeated clientMessageId returns the stored one with duplicate = true. Null if the group is gone or archived. */
  appendMessage(tenantId: string, groupId: string, input: NewMessage): Promise<{ message: Message; duplicate: boolean } | null>;
  /**
   * Appends a message and, for an assign, its task in the same transaction. A repeated clientMessageId returns the
   * stored message and the task that message created (never a second card). Null if the group is gone or archived.
   */
  appendWithTask(tenantId: string, groupId: string, input: NewMessage, task: NewTask | null): Promise<AppendResult | null>;
  listTasks(tenantId: string, groupId: string): Promise<GroupTask[]>;
  getTask(tenantId: string, groupId: string, taskId: string): Promise<GroupTask | null>;
  /** Applies the transition only if the task is still in t.from; null when it moved (state left unchanged). */
  transitionTask(tenantId: string, groupId: string, taskId: string, t: TaskTransition): Promise<GroupTask | null>;
  /** Marks plan-start once; returns the group (unchanged if it was already started). */
  startPlan(tenantId: string, groupId: string, seatId: string): Promise<Group | null>;
  listTaskEvents(tenantId: string, groupId: string): Promise<TaskEvent[]>;
  listMessages(tenantId: string, groupId: string, afterSeq: number, limit: number): Promise<Message[]>;
  getMessage(tenantId: string, groupId: string, seq: number): Promise<Message | null>;
  /**
   * Appends the start message (action 'discuss') and opens the discussion in one transaction. `build` receives the new
   * discussion id and returns the protocol state. A repeated clientMessageId returns the stored message and the
   * discussion it opened (never a second one). Null if the group is gone or archived.
   */
  startDiscussion(tenantId: string, groupId: string, input: NewMessage, build: (id: string) => DiscussionState, by: string): Promise<StartResult | null>;
  listDiscussions(tenantId: string, groupId: string): Promise<GroupDiscussion[]>;
  getDiscussion(tenantId: string, groupId: string, id: string): Promise<GroupDiscussion | null>;
  /** Writes `next` only if the stored version is still `version` (then version+1, plus one event row); null on a race. */
  saveDiscussion(tenantId: string, groupId: string, id: string, version: number, next: DiscussionState, w: DiscussionWrite): Promise<GroupDiscussion | null>;
  listDiscussionEvents(tenantId: string, groupId: string, id: string): Promise<DiscussionEvent[]>;
}

const outcomeOf = (d: DiscussionState) => (d.stage === 'closed' ? (d.conclusion?.kind ?? 'options') : null);
const isFinal = (prev: DiscussionState, next: DiscussionState) => prev.conclusion?.kind !== 'conclusion' && next.conclusion?.kind === 'conclusion';
const cloneState = (d: DiscussionState): DiscussionState => JSON.parse(JSON.stringify(d));
const discussionNo = (n: number) => `D-${String(n).padStart(2, '0')}`;

export class SeatConflictError extends Error {
  constructor(message = 'seat_conflict') { super(message); }
}

const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

// ---------------------------------------------------------------- memory

interface MemGroup {
  deleted?: boolean;
  group: Group; seats: Map<string, Seat & { removed: boolean }>; messages: Message[]; tasks: GroupTask[]; events: TaskEvent[]; nextTaskNo: number; nextTaskEventId: number; tenantId: string;
  discussions: GroupDiscussion[]; discussionEvents: DiscussionEvent[]; nextDiscussionNo: number;
}

export class MemoryGroupStore implements GroupStore {
  private groups = new Map<string, MemGroup>();
  private nextEventId = 0;
  private key =(tenantId: string, groupId: string) => `${tenantId}\u0000${groupId}`;
  private get(tenantId: string, groupId: string) { const g = this.groups.get(this.key(tenantId, groupId)); return g && !g.deleted ? g : undefined; }

  async createGroup(tenantId: string, input: NewGroup, creatorSeat: NewSeat, agents: NewSeat[] = []) {
    const group: Group = {
      id: newId('g'), kind: input.kind ?? 'project', name: input.name, purpose: input.purpose ?? '', mode: input.mode ?? 'open',
      leadSeatId: null, visibility: input.visibility ?? 'private', retentionDays: input.retentionDays ?? null,
      createdBy: input.createdBy, createdAt: new Date().toISOString(), archivedAt: null, planStartedAt: null,
    };
    this.groups.set(this.key(tenantId, group.id), { group, seats: new Map(), messages: [], tasks: [], events: [], nextTaskNo: 0, nextTaskEventId: 0, tenantId, discussions: [], discussionEvents: [], nextDiscussionNo: 0 });
    try {
      const seat = await this.addSeat(tenantId, group.id, creatorSeat);
      for (const agent of agents) await this.addSeat(tenantId, group.id, agent);
      return { group: { ...group }, seat };
    } catch (error) {
      this.groups.delete(this.key(tenantId, group.id));
      throw error;
    }
  }
  async getGroup(tenantId: string, groupId: string) { const g = this.get(tenantId, groupId); return g ? { ...g.group } : null; }
  async listGroups(tenantId: string, userId: string, all: boolean) {
    return [...this.groups.values()].filter((g) => g.tenantId === tenantId && !g.deleted && !g.group.archivedAt && (all || g.group.visibility === 'tenant' || g.group.createdBy === userId
      || [...g.seats.values()].some((s) => !s.removed && (s.userId === userId || s.ownerUserId === userId))))
      .map((g) => ({ ...g.group }));
  }
  async updateGroup(tenantId: string, groupId: string, patch: GroupPatch) {
    const g = this.get(tenantId, groupId); if (!g) return null;
    const previous = g.group.mode;
    if (patch.mode && g.group.archivedAt) return null;
    Object.assign(g.group, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    if (previous !== g.group.mode) await this.appendMessage(tenantId, groupId, modeChange(previous, g.group.mode));
    return { ...g.group };
  }
  async archiveGroup(tenantId: string, groupId: string) {
    const g = this.get(tenantId, groupId); if (!g || g.group.archivedAt) return false;
    g.group.archivedAt = new Date().toISOString(); return true;
  }
  async deleteGroup(tenantId: string, groupId: string, _by: string) {
    const g = this.get(tenantId, groupId); if (!g) return false;
    g.group.archivedAt ??= new Date().toISOString();
    g.deleted = true; return true;
  }
  async listSeats(tenantId: string, groupId: string) {
    const g = this.get(tenantId, groupId); if (!g) return [];
    return [...g.seats.values()].filter((s) => !s.removed).map(({ removed: _r, ...s }) => ({ ...s }));
  }
  async listAuthorSeats(tenantId: string, groupId: string): Promise<AuthorSeatName[]> {
    const g = this.get(tenantId, groupId); if (!g) return [];
    const authorIds = new Set(g.messages.filter((m) => m.authorSeatId).map((m) => m.authorSeatId!));
    return [...g.seats.values()]
      .filter((s) => s.removed && authorIds.has(s.id))
      .map((s) => ({ id: s.id, displayName: s.displayName }));
  }
  async addSeat(tenantId: string, groupId: string, input: NewSeat) {
    const g = this.get(tenantId, groupId); if (!g) throw new Error('group_not_found');
    const live = [...g.seats.values()].filter((s) => !s.removed);
    if (input.employeeId && live.some((s) => s.employeeId === input.employeeId)) throw new SeatConflictError('already_member');
    if (live.some((s) => s.displayName.toLowerCase() === input.displayName.toLowerCase())) throw new SeatConflictError('display_name_taken');
    if (input.kind === 'human' && live.some((s) => s.kind === 'human' && s.userId === input.userId)) throw new SeatConflictError('already_member');
    const seat: Seat = { ...seatDefaults(input), id: newId('s'), groupId, createdAt: new Date().toISOString() };
    g.seats.set(seat.id, { ...seat, removed: false });
    return { ...seat };
  }
  async removeSeat(tenantId: string, groupId: string, seatId: string) {
    const s = this.get(tenantId, groupId)?.seats.get(seatId); if (!s || s.removed) return false;
    s.removed = true; return true;
  }
  async appendMessage(tenantId: string, groupId: string, input: NewMessage) {
    const g = this.get(tenantId, groupId); if (!g || g.group.archivedAt) return null;
    const existing = g.messages.find((m) => m.clientMessageId === input.clientMessageId);
    if (existing) return { message: { ...existing }, duplicate: true };
    const message: Message = {
      ...input,
      kind: input.kind ?? 'message',
      action: input.action ?? 'plain',
      attachments: input.attachments ? input.attachments.map((a) => ({ ...a })) : [],
      id: newId('m'),
      groupId,
      seq: g.messages.length + 1,
      createdAt: new Date().toISOString(),
    };
    g.messages.push(message);
    return { message: { ...message, attachments: message.attachments?.map((a) => ({ ...a })) }, duplicate: false };
  }
  async appendWithTask(tenantId: string, groupId: string, input: NewMessage, task: NewTask | null) {
    const g = this.get(tenantId, groupId); if (!g || g.group.archivedAt) return null;
    const saved = await this.appendMessage(tenantId, groupId, input);
    if (!saved) return null;
    if (saved.duplicate || !task) {
      const t = g.tasks.find((x) => x.sourceMessageSeq === saved.message.seq);
      return { ...saved, task: t ? { ...t } : null };
    }
    const now = new Date().toISOString();
    const created: GroupTask = {
      id: taskId(++g.nextTaskNo), groupId, title: task.title, doneWhen: task.doneWhen, ownerSeatId: task.ownerSeatId, verifierSeatId: task.verifierSeatId,
      state: 'todo', evidence: null, verdict: null, requiresPlanStart: task.requiresPlanStart ?? true, createdBySeatId: task.createdBySeatId,
      sourceMessageSeq: saved.message.seq, createdAt: now, updatedAt: now,
    };
    g.tasks.push(created);
    g.events.push({ eventId: ++g.nextTaskEventId, taskId: created.id, kind: 'create', actorSeatId: task.createdBySeatId, fromState: null, toState: 'todo', detail: { sourceMessageSeq: saved.message.seq }, createdAt: now });
    return { ...saved, task: { ...created } };
  }
  async listTasks(tenantId: string, groupId: string) { return (this.get(tenantId, groupId)?.tasks ?? []).map((t) => ({ ...t })); }
  async getTask(tenantId: string, groupId: string, id: string) { const t = this.get(tenantId, groupId)?.tasks.find((x) => x.id === id); return t ? { ...t } : null; }
  async transitionTask(tenantId: string, groupId: string, id: string, tr: TaskTransition) {
    const g = this.get(tenantId, groupId); const t = g?.tasks.find((x) => x.id === id);
    if (!g || !t || t.state !== tr.from) return null;
    const now = new Date().toISOString();
    t.state = tr.to; t.updatedAt = now;
    if (tr.ownerSeatId) t.ownerSeatId = tr.ownerSeatId;
    if (tr.evidence) t.evidence = tr.evidence;
    if (tr.verdict) t.verdict = tr.verdict;
    g.events.push({ eventId: ++g.nextTaskEventId, taskId: id, kind: tr.kind, actorSeatId: tr.actorSeatId, fromState: tr.from, toState: tr.to, detail: eventDetail(tr), createdAt: now });
    return { ...t };
  }
  async startPlan(tenantId: string, groupId: string, seatId: string) {
    const g = this.get(tenantId, groupId); if (!g || g.group.archivedAt) return null;
    if (!g.group.planStartedAt) {
      g.group.planStartedAt = new Date().toISOString();
      g.events.push({ eventId: ++g.nextTaskEventId, taskId: '-', kind: 'plan_start', actorSeatId: seatId, fromState: null, toState: null, detail: {}, createdAt: g.group.planStartedAt });
    }
    return { ...g.group };
  }
  async listTaskEvents(tenantId: string, groupId: string) { return (this.get(tenantId, groupId)?.events ?? []).map((e) => ({ ...e })); }
  async listMessages(tenantId: string, groupId: string, afterSeq: number, limit: number) {
    const g = this.get(tenantId, groupId);
    if (!g) return [];
    return g.messages.filter((m) => m.seq > afterSeq).slice(0, limit).map((m) => ({
      ...m,
      authorDisplayName: m.authorSeatId ? (g.seats.get(m.authorSeatId)?.displayName ?? null) : null,
    }));
  }
  async getMessage(tenantId: string, groupId: string, seq: number) {
    const m = this.get(tenantId, groupId)?.messages.find((x) => x.seq === seq); return m ? { ...m } : null;
  }
  async startDiscussion(tenantId: string, groupId: string, input: NewMessage, build: (id: string) => DiscussionState, by: string) {
    const g = this.get(tenantId, groupId); if (!g || g.group.archivedAt) return null;
    const prior = g.messages.find((m) => m.clientMessageId === input.clientMessageId);
    if (prior) {
      const existing = g.discussions.find((d) => d.sourceMessageSeq === prior.seq);
      return { message: { ...prior }, duplicate: true, discussion: existing ? memCopy(existing) : null };
    }
    // build may refuse (throw); nothing is written before it succeeds, like the rolled-back PG transaction.
    const state = cloneState(build(discussionNo(g.nextDiscussionNo + 1)));
    g.nextDiscussionNo += 1;
    const saved = (await this.appendMessage(tenantId, groupId, { ...input, action: 'discuss' }))!;
    const now = new Date().toISOString();
    const d: GroupDiscussion = { id: state.id, groupId, version: 1, state, sourceMessageSeq: saved.message.seq, createdAt: now, updatedAt: now };
    g.discussions.push(d);
    g.discussionEvents.push({ eventId: ++this.nextEventId, discussionId: d.id, kind: 'start', actorSeatId: by, fromStage: null, toStage: state.stage, round: state.round, version: 1, final: false, detail: { sourceMessageSeq: saved.message.seq }, createdAt: now });
    return { ...saved, discussion: memCopy(d) };
  }
  async listDiscussions(tenantId: string, groupId: string) { return (this.get(tenantId, groupId)?.discussions ?? []).map(memCopy); }
  async getDiscussion(tenantId: string, groupId: string, id: string) { const d = this.get(tenantId, groupId)?.discussions.find((x) => x.id === id); return d ? memCopy(d) : null; }
  async saveDiscussion(tenantId: string, groupId: string, id: string, version: number, next: DiscussionState, w: DiscussionWrite) {
    const g = this.get(tenantId, groupId); const d = g?.discussions.find((x) => x.id === id);
    if (!g || !d || d.version !== version) return null;
    const final = isFinal(d.state, next);
    if (final && g.discussionEvents.some((e) => e.discussionId === id && e.final)) return null;
    const now = new Date().toISOString();
    const prev = d.state;
    d.state = cloneState(next); d.version += 1; d.updatedAt = now;
    g.discussionEvents.push({ eventId: ++this.nextEventId, discussionId: id, kind: w.kind, actorSeatId: w.actorSeatId, fromStage: prev.stage, toStage: next.stage, round: next.round, version: d.version, final, detail: w.detail ?? {}, createdAt: now });
    return memCopy(d);
  }
  async listDiscussionEvents(tenantId: string, groupId: string, id: string) {
    return (this.get(tenantId, groupId)?.discussionEvents ?? []).filter((e) => e.discussionId === id).map((e) => ({ ...e, detail: { ...e.detail } }));
  }
}

const memCopy = (d: GroupDiscussion): GroupDiscussion => ({ ...d, state: cloneState(d.state) });

const taskId = (n: number) => `T-${String(n).padStart(2, '0')}`;
const eventDetail = (tr: TaskTransition): Record<string, unknown> =>
  tr.verdict ? { verdict: tr.verdict.verdict, note: tr.verdict.note ?? '' } : tr.evidence ? { exitCode: tr.evidence.exitCode ?? null, hasChecks: Boolean(tr.evidence.checks) } : {};

function seatDefaults(input: NewSeat): Omit<Seat, 'id' | 'groupId' | 'createdAt'> {
  return {
    kind: input.kind, employeeId: input.employeeId ?? null, displayName: input.displayName.trim(), role: input.role ?? 'member', wakeRules: input.wakeRules ?? {},
    permissionMode: input.permissionMode ?? null, userId: input.userId ?? null, ownerUserId: input.ownerUserId ?? null,
    deviceId: input.deviceId ?? null, adapter: input.adapter ?? null, workspacePath: input.workspacePath ?? null,
  };
}

// ---------------------------------------------------------------- PostgreSQL

const GROUP_COLS = `id, kind, name, purpose, mode, lead_seat_id, visibility, retention_days, created_by, created_at, archived_at, plan_started_at`;
const SEAT_COLS = `id, group_id, kind, user_id, owner_user_id, device_id, adapter, workspace_path, display_name, role, wake_rules, permission_mode, legacy_employee_id, created_at`;
const MSG_COLS = `id, group_id, seq, author_seat_id, kind, body, mentions, tags, reply_to_seq, client_message_id, action, attachments, created_at`;
const MSG_COLS_NAMED = `m.id, m.group_id, m.seq, m.author_seat_id, m.kind, m.body, m.mentions, m.tags, m.reply_to_seq, m.client_message_id, m.action, m.attachments, m.created_at, s.display_name AS author_display_name`;
const TASK_COLS = `id, group_id, title, done_when, owner_seat_id, verifier_seat_id, state, evidence, verdict, requires_plan_start, created_by_seat_id, source_message_seq, created_at, updated_at`;

/* eslint-disable @typescript-eslint/no-explicit-any */
const iso = (v: any) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const toGroup = (r: any): Group => ({
  id: r.id, kind: r.kind, name: r.name, purpose: r.purpose, mode: r.mode, leadSeatId: r.lead_seat_id, visibility: r.visibility,
  retentionDays: r.retention_days, createdBy: r.created_by, createdAt: iso(r.created_at)!, archivedAt: iso(r.archived_at), planStartedAt: iso(r.plan_started_at),
});
const toSeat = (r: any): Seat => ({
  employeeId: r.legacy_employee_id,
  id: r.id, groupId: r.group_id, kind: r.kind, userId: r.user_id, ownerUserId: r.owner_user_id, deviceId: r.device_id, adapter: r.adapter,
  workspacePath: r.workspace_path, displayName: r.display_name, role: r.role, wakeRules: r.wake_rules, permissionMode: r.permission_mode, createdAt: iso(r.created_at)!,
});
const toAttachments = (value: unknown): MessageAttachment[] => {
  if (!Array.isArray(value)) return [];
  return value.filter((a): a is MessageAttachment => !!a && typeof a === 'object' && typeof (a as MessageAttachment).id === 'string'
    && typeof (a as MessageAttachment).name === 'string' && typeof (a as MessageAttachment).size === 'number'
    && typeof (a as MessageAttachment).mimeType === 'string');
};
const toMessage = (r: any): Message => ({
  id: r.id, groupId: r.group_id, seq: Number(r.seq), authorSeatId: r.author_seat_id,
  authorDisplayName: r.author_display_name ?? null,
  kind: r.kind, body: r.body, mentions: r.mentions, tags: r.tags,
  replyToSeq: r.reply_to_seq == null ? null : Number(r.reply_to_seq), clientMessageId: r.client_message_id, action: r.action,
  attachments: toAttachments(r.attachments),
  createdAt: iso(r.created_at)!,
});
const toTask = (r: any): GroupTask => ({
  id: r.id, groupId: r.group_id, title: r.title, doneWhen: r.done_when, ownerSeatId: r.owner_seat_id, verifierSeatId: r.verifier_seat_id, state: r.state,
  evidence: r.evidence, verdict: r.verdict, requiresPlanStart: r.requires_plan_start, createdBySeatId: r.created_by_seat_id,
  sourceMessageSeq: r.source_message_seq == null ? null : Number(r.source_message_seq), createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!,
});
const toEvent = (r: any): TaskEvent => ({
  eventId: Number(r.id), taskId: r.task_id, kind: r.kind, actorSeatId: r.actor_seat_id, fromState: r.from_state, toState: r.to_state,
  detail: r.detail ?? {}, createdAt: iso(r.created_at)!,
});
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Channel other replicas LISTEN on (room_listen long-poll, plan §3). Payload: {"t":tenant,"g":group,"s":seq}. */
export const GROUP_EVENTS_CHANNEL = 'group_events';

export class PgGroupStore implements GroupStore {
  constructor(private readonly pool: pg.Pool) {}

  private async tx<T>(work: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await work(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally { c.release(); }
  }

  async createGroup(tenantId: string, input: NewGroup, creatorSeat: NewSeat, agents: NewSeat[] = []) {
    return this.tx(async (c) => {
      const g = await c.query(
        `INSERT INTO groups (tenant_id, id, kind, name, purpose, mode, visibility, retention_days, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${GROUP_COLS}`,
        [tenantId, newId('g'), input.kind ?? 'project', input.name, input.purpose ?? '', input.mode ?? 'open', input.visibility ?? 'private', input.retentionDays ?? null, input.createdBy],
      );
      const group = toGroup(g.rows[0]);
      const seat = await insertSeat(c, tenantId, group.id, creatorSeat);
      for (const agent of agents) await insertSeat(c, tenantId, group.id, agent);
      return { group, seat };
    });
  }
  async getGroup(tenantId: string, groupId: string) {
    const r = await this.pool.query(`SELECT ${GROUP_COLS} FROM groups WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`, [tenantId, groupId]);
    return r.rows[0] ? toGroup(r.rows[0]) : null;
  }
  async listGroups(tenantId: string, userId: string, all: boolean) {
    const r = await this.pool.query(
      `SELECT ${GROUP_COLS} FROM groups g WHERE g.tenant_id = $1 AND g.archived_at IS NULL AND g.deleted_at IS NULL AND ($3 OR g.visibility = 'tenant' OR g.created_by = $2 OR EXISTS (
         SELECT 1 FROM group_seats s WHERE s.tenant_id = g.tenant_id AND s.group_id = g.id AND s.removed_at IS NULL AND coalesce(s.user_id, s.owner_user_id) = $2))
       ORDER BY g.created_at, g.id`,
      [tenantId, userId, all],
    );
    return r.rows.map(toGroup);
  }
  async updateGroup(tenantId: string, groupId: string, patch: GroupPatch) {
    const cols: Record<keyof GroupPatch, string> = { name: 'name', purpose: 'purpose', mode: 'mode', leadSeatId: 'lead_seat_id', visibility: 'visibility', retentionDays: 'retention_days' };
    const sets: string[] = []; const params: unknown[] = [tenantId, groupId];
    for (const [k, col] of Object.entries(cols) as Array<[keyof GroupPatch, string]>) {
      if (patch[k] === undefined) continue;
      params.push(patch[k]); sets.push(`${col} = $${params.length}`);
    }
    if (!sets.length) return this.getGroup(tenantId, groupId);
    return this.tx(async c => {
      // Serialize mode changes so simultaneous saves cannot announce the same transition twice.
      const previous = patch.mode && (await c.query<{ mode: GroupMode }>(
        'SELECT mode FROM groups WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE',
        [tenantId, groupId],
      )).rows[0]?.mode;
      if (patch.mode && !previous) return null;
      const r = await c.query(`UPDATE groups SET ${sets.join(', ')}, updated_at = now() WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING ${GROUP_COLS}`, params);
      if (!r.rows[0]) return null;
      const group = toGroup(r.rows[0]);
      if (previous && previous !== group.mode) await appendIn(c, tenantId, groupId, modeChange(previous, group.mode));
      return group;
    });
  }
  async archiveGroup(tenantId: string, groupId: string) {
    const r = await this.pool.query(`UPDATE groups SET archived_at = now(), updated_at = now() WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL`, [tenantId, groupId]);
    return r.rowCount === 1;
  }
  async deleteGroup(tenantId: string, groupId: string, by: string) {
    return this.tx(async (c) => {
      const r = await c.query(
        `UPDATE groups SET deleted_at = now(), deleted_by = $3, archived_at = coalesce(archived_at, now()), updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL`, [tenantId, groupId, by]);
      // Waiting agents re-check access on any group event, so a deleted group stops waking them at once.
      if (r.rowCount === 1) await c.query('SELECT pg_notify($1, $2)', [GROUP_EVENTS_CHANNEL, JSON.stringify({ t: tenantId, g: groupId, deleted: true })]);
      return r.rowCount === 1;
    });
  }
  async listSeats(tenantId: string, groupId: string) {
    const r = await this.pool.query(`SELECT ${SEAT_COLS} FROM group_seats WHERE tenant_id = $1 AND group_id = $2 AND removed_at IS NULL ORDER BY created_at, id`, [tenantId, groupId]);
    return r.rows.map(toSeat);
  }
  async addSeat(tenantId: string, groupId: string, seat: NewSeat) {
    const c = await this.pool.connect();
    try { return await insertSeat(c, tenantId, groupId, seat); } finally { c.release(); }
  }
  async removeSeat(tenantId: string, groupId: string, seatId: string) {
    return this.tx(async (c) => {
      const r = await c.query(`UPDATE group_seats SET removed_at = now() WHERE tenant_id = $1 AND group_id = $2 AND id = $3 AND removed_at IS NULL`, [tenantId, groupId, seatId]);
      // Wake the removed seat's pending group_wait so it re-checks access and ends instead of idling to its timeout.
      if (r.rowCount === 1) await c.query('SELECT pg_notify($1, $2)', [GROUP_EVENTS_CHANNEL, JSON.stringify({ t: tenantId, g: groupId, removed: seatId })]);
      return r.rowCount === 1;
    });
  }
  async appendMessage(tenantId: string, groupId: string, input: NewMessage) {
    return this.tx((c) => appendIn(c, tenantId, groupId, input));
  }
  async appendWithTask(tenantId: string, groupId: string, input: NewMessage, task: NewTask | null): Promise<AppendResult | null> {
    return this.tx(async (c) => {
      const saved = await appendIn(c, tenantId, groupId, input);
      if (!saved) return null;
      if (saved.duplicate || !task) {
        const r = await c.query(`SELECT ${TASK_COLS} FROM group_tasks WHERE tenant_id = $1 AND group_id = $2 AND source_message_seq = $3`, [tenantId, groupId, saved.message.seq]);
        return { ...saved, task: r.rows[0] ? toTask(r.rows[0]) : null };
      }
      const no = await c.query<{ next_task_no: number }>(`UPDATE groups SET next_task_no = next_task_no + 1 WHERE tenant_id = $1 AND id = $2 RETURNING next_task_no`, [tenantId, groupId]);
      const r = await c.query(
        `INSERT INTO group_tasks (tenant_id, group_id, id, title, done_when, owner_seat_id, verifier_seat_id, requires_plan_start, created_by_seat_id, source_message_seq)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${TASK_COLS}`,
        [tenantId, groupId, taskId(no.rows[0]!.next_task_no), task.title, task.doneWhen, task.ownerSeatId, task.verifierSeatId, task.requiresPlanStart ?? true, task.createdBySeatId, saved.message.seq],
      );
      const created = toTask(r.rows[0]);
      await c.query(
        `INSERT INTO group_task_events (tenant_id, group_id, task_id, kind, actor_seat_id, from_state, to_state, detail) VALUES ($1,$2,$3,'create',$4,NULL,'todo',$5::jsonb)`,
        [tenantId, groupId, created.id, task.createdBySeatId, JSON.stringify({ sourceMessageSeq: saved.message.seq })],
      );
      return { ...saved, task: created };
    });
  }
  async listTasks(tenantId: string, groupId: string) {
    const r = await this.pool.query(`SELECT ${TASK_COLS} FROM group_tasks WHERE tenant_id = $1 AND group_id = $2 ORDER BY created_at, id`, [tenantId, groupId]);
    return r.rows.map(toTask);
  }
  async getTask(tenantId: string, groupId: string, id: string) {
    const r = await this.pool.query(`SELECT ${TASK_COLS} FROM group_tasks WHERE tenant_id = $1 AND group_id = $2 AND id = $3`, [tenantId, groupId, id]);
    return r.rows[0] ? toTask(r.rows[0]) : null;
  }
  async transitionTask(tenantId: string, groupId: string, id: string, tr: TaskTransition) {
    return this.tx(async (c) => {
      const r = await c.query(
        `UPDATE group_tasks SET state = $5, owner_seat_id = coalesce($6, owner_seat_id), evidence = coalesce($7::jsonb, evidence), verdict = coalesce($8::jsonb, verdict),
           reject_count = reject_count + (CASE WHEN $5 = 'rejected' THEN 1 ELSE 0 END), updated_at = now()
         WHERE tenant_id = $1 AND group_id = $2 AND id = $3 AND state = $4 RETURNING ${TASK_COLS}`,
        [tenantId, groupId, id, tr.from, tr.to, tr.ownerSeatId ?? null, tr.evidence ? JSON.stringify(tr.evidence) : null, tr.verdict ? JSON.stringify(tr.verdict) : null],
      );
      if (!r.rows[0]) return null;
      await c.query(
        `INSERT INTO group_task_events (tenant_id, group_id, task_id, kind, actor_seat_id, from_state, to_state, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
        [tenantId, groupId, id, tr.kind, tr.actorSeatId, tr.from, tr.to, JSON.stringify(eventDetail(tr))],
      );
      await c.query('SELECT pg_notify($1, $2)', [GROUP_EVENTS_CHANNEL, JSON.stringify({ t: tenantId, g: groupId, task: id })]);
      return toTask(r.rows[0]);
    });
  }
  async startPlan(tenantId: string, groupId: string, seatId: string) {
    return this.tx(async (c) => {
      const r = await c.query(
        `UPDATE groups SET plan_started_at = now(), plan_started_by_seat_id = $3, updated_at = now()
         WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL AND plan_started_at IS NULL RETURNING ${GROUP_COLS}`, [tenantId, groupId, seatId]);
      if (r.rows[0]) {
        await c.query(`INSERT INTO group_task_events (tenant_id, group_id, task_id, kind, actor_seat_id) VALUES ($1,$2,'-','plan_start',$3)`, [tenantId, groupId, seatId]);
        await c.query('SELECT pg_notify($1, $2)', [GROUP_EVENTS_CHANNEL, JSON.stringify({ t: tenantId, g: groupId, plan_start: true })]);
        return toGroup(r.rows[0]);
      }
      const g = await c.query(`SELECT ${GROUP_COLS} FROM groups WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL`, [tenantId, groupId]);
      return g.rows[0] ? toGroup(g.rows[0]) : null;
    });
  }
  async listTaskEvents(tenantId: string, groupId: string) {
    const r = await this.pool.query(`SELECT id, task_id, kind, actor_seat_id, from_state, to_state, detail, created_at FROM group_task_events WHERE tenant_id = $1 AND group_id = $2 ORDER BY id`, [tenantId, groupId]);
    return r.rows.map(toEvent);
  }
  async listMessages(tenantId: string, groupId: string, afterSeq: number, limit: number) {
    const r = await this.pool.query(
      `SELECT ${MSG_COLS_NAMED}
         FROM group_messages m
         LEFT JOIN group_seats s ON s.tenant_id = m.tenant_id AND s.group_id = m.group_id AND s.id = m.author_seat_id
        WHERE m.tenant_id = $1 AND m.group_id = $2 AND m.seq > $3
        ORDER BY m.seq LIMIT $4`,
      [tenantId, groupId, afterSeq, limit],
    );
    return r.rows.map(toMessage);
  }
  async listAuthorSeats(tenantId: string, groupId: string): Promise<AuthorSeatName[]> {
    // Name-book only. EXISTS avoids joining messages (ambiguous id); return id+displayName only.
    const r = await this.pool.query(
      `SELECT s.id, s.display_name AS "displayName"
         FROM group_seats s
        WHERE s.tenant_id = $1 AND s.group_id = $2 AND s.removed_at IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM group_messages m
             WHERE (m.tenant_id, m.group_id, m.author_seat_id) = (s.tenant_id, s.group_id, s.id)
          )
        ORDER BY s.id`,
      [tenantId, groupId],
    );
    return r.rows.map((row) => ({ id: row.id as string, displayName: row.displayName as string }));
  }
  async getMessage(tenantId: string, groupId: string, seq: number) {
    const r = await this.pool.query(`SELECT ${MSG_COLS} FROM group_messages WHERE tenant_id = $1 AND group_id = $2 AND seq = $3`, [tenantId, groupId, seq]);
    return r.rows[0] ? toMessage(r.rows[0]) : null;
  }
  async startDiscussion(tenantId: string, groupId: string, input: NewMessage, build: (id: string) => DiscussionState, by: string): Promise<StartResult | null> {
    return this.tx(async (c) => {
      const saved = await appendIn(c, tenantId, groupId, { ...input, action: 'discuss' });
      if (!saved) return null;
      const found = await c.query(`SELECT ${DISC_COLS} FROM group_discussions WHERE tenant_id = $1 AND group_id = $2 AND source_message_seq = $3`, [tenantId, groupId, saved.message.seq]);
      if (found.rows[0]) return { ...saved, discussion: toDiscussion(found.rows[0]) };
      if (saved.duplicate) return { ...saved, discussion: null };
      const no = await c.query<{ n: number }>(`UPDATE groups SET next_discussion_no = next_discussion_no + 1 WHERE tenant_id = $1 AND id = $2 RETURNING next_discussion_no AS n`, [tenantId, groupId]);
      const state = build(discussionNo(no.rows[0]!.n));
      const r = await c.query(
        `INSERT INTO group_discussions (tenant_id, group_id, id, stage, outcome, state, source_message_seq, created_by_seat_id, due_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,to_timestamp($9 / 1000.0)) RETURNING ${DISC_COLS}`,
        [tenantId, groupId, state.id, state.stage, outcomeOf(state), JSON.stringify(state), saved.message.seq, by, state.dueAt],
      );
      await c.query(
        `INSERT INTO group_discussion_events (tenant_id, group_id, discussion_id, kind, actor_seat_id, to_stage, round, version, detail) VALUES ($1,$2,$3,'start',$4,$5,$6,1,$7::jsonb)`,
        [tenantId, groupId, state.id, by, state.stage, state.round, JSON.stringify({ sourceMessageSeq: saved.message.seq })],
      );
      return { ...saved, discussion: toDiscussion(r.rows[0]) };
    });
  }
  async listDiscussions(tenantId: string, groupId: string) {
    const r = await this.pool.query(`SELECT ${DISC_COLS} FROM group_discussions WHERE tenant_id = $1 AND group_id = $2 ORDER BY created_at, id`, [tenantId, groupId]);
    return r.rows.map(toDiscussion);
  }
  async getDiscussion(tenantId: string, groupId: string, id: string) {
    const r = await this.pool.query(`SELECT ${DISC_COLS} FROM group_discussions WHERE tenant_id = $1 AND group_id = $2 AND id = $3`, [tenantId, groupId, id]);
    return r.rows[0] ? toDiscussion(r.rows[0]) : null;
  }
  async saveDiscussion(tenantId: string, groupId: string, id: string, version: number, next: DiscussionState, w: DiscussionWrite) {
    try {
      return await this.tx(async (c) => {
        const prev = await c.query(`SELECT state FROM group_discussions WHERE tenant_id = $1 AND group_id = $2 AND id = $3 AND version = $4 FOR UPDATE`, [tenantId, groupId, id, version]);
        if (!prev.rows[0]) return null;
        const before = prev.rows[0].state as DiscussionState;
        const final = isFinal(before, next);
        const r = await c.query(
          `UPDATE group_discussions SET state = $5::jsonb, stage = $6, outcome = $7, version = version + 1, updated_at = now(),
             concluded_at = CASE WHEN $7 = 'conclusion' THEN coalesce(concluded_at, now()) ELSE NULL END
           WHERE tenant_id = $1 AND group_id = $2 AND id = $3 AND version = $4 RETURNING ${DISC_COLS}`,
          [tenantId, groupId, id, version, JSON.stringify(next), next.stage, outcomeOf(next)],
        );
        const saved = toDiscussion(r.rows[0]);
        await c.query(
          `INSERT INTO group_discussion_events (tenant_id, group_id, discussion_id, kind, actor_seat_id, from_stage, to_stage, round, version, final, detail)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
          [tenantId, groupId, id, w.kind, w.actorSeatId, before.stage, next.stage, next.round, saved.version, final, JSON.stringify(w.detail ?? {})],
        );
        await c.query('SELECT pg_notify($1, $2)', [GROUP_EVENTS_CHANNEL, JSON.stringify({ t: tenantId, g: groupId, discussion: id })]);
        return saved;
      });
    } catch (e) {
      // A second final conclusion (group_discussion_one_final) or a raced version is a lost race, not a server error.
      if ((e as { code?: string }).code === '23505') return null;
      throw e;
    }
  }
  async listDiscussionEvents(tenantId: string, groupId: string, id: string) {
    const r = await this.pool.query(
      `SELECT id, discussion_id, kind, actor_seat_id, from_stage, to_stage, round, version, final, detail, created_at FROM group_discussion_events
       WHERE tenant_id = $1 AND group_id = $2 AND discussion_id = $3 ORDER BY id`, [tenantId, groupId, id]);
    return r.rows.map(toDiscussionEvent);
  }
}

const DISC_COLS = `id, group_id, version, state, source_message_seq, created_at, updated_at`;
/* eslint-disable @typescript-eslint/no-explicit-any */
const toDiscussion = (r: any): GroupDiscussion => ({
  id: r.id, groupId: r.group_id, version: Number(r.version), state: r.state, sourceMessageSeq: Number(r.source_message_seq), createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)!,
});
const toDiscussionEvent = (r: any): DiscussionEvent => ({
  eventId: Number(r.id), discussionId: r.discussion_id, kind: r.kind, actorSeatId: r.actor_seat_id, fromStage: r.from_stage, toStage: r.to_stage, round: r.round,
  version: Number(r.version), final: r.final, detail: r.detail, createdAt: iso(r.created_at)!,
});
/* eslint-enable @typescript-eslint/no-explicit-any */

async function appendIn(c: pg.PoolClient, tenantId: string, groupId: string, input: NewMessage): Promise<{ message: Message; duplicate: boolean } | null> {
  // The group row lock serialises writers of one group: seq stays gap-free and the duplicate check below is exact.
  const bumped = await c.query<{ next_seq: string }>(
    `UPDATE groups SET next_seq = next_seq + 1 WHERE tenant_id = $1 AND id = $2 AND archived_at IS NULL RETURNING next_seq`, [tenantId, groupId]);
  if (!bumped.rows[0]) return null;
  const dup = await c.query(`SELECT ${MSG_COLS} FROM group_messages WHERE tenant_id = $1 AND group_id = $2 AND client_message_id = $3`, [tenantId, groupId, input.clientMessageId]);
  if (dup.rows[0]) {
    await c.query(`UPDATE groups SET next_seq = next_seq - 1 WHERE tenant_id = $1 AND id = $2`, [tenantId, groupId]);
    return { message: toMessage(dup.rows[0]), duplicate: true };
  }
  const seq = Number(bumped.rows[0].next_seq);
  const r = await c.query(
    `INSERT INTO group_messages (tenant_id, group_id, seq, id, author_seat_id, kind, body, mentions, tags, reply_to_seq, client_message_id, action, attachments)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13::jsonb) RETURNING ${MSG_COLS}`,
    [tenantId, groupId, seq, newId('m'), input.authorSeatId, input.kind ?? 'message', input.body, JSON.stringify(input.mentions), JSON.stringify(input.tags), input.replyToSeq, input.clientMessageId, input.action ?? 'plain', JSON.stringify(input.attachments ?? [])],
  );
  await c.query('SELECT pg_notify($1, $2)', [GROUP_EVENTS_CHANNEL, JSON.stringify({ t: tenantId, g: groupId, s: seq })]);
  return { message: toMessage(r.rows[0]), duplicate: false };
}

async function insertSeat(c: pg.PoolClient, tenantId: string, groupId: string, input: NewSeat): Promise<Seat> {
  const s = seatDefaults(input);
  try {
    const r = await c.query(
      `INSERT INTO group_seats (tenant_id, group_id, id, kind, user_id, owner_user_id, device_id, adapter, workspace_path, display_name, role, wake_rules, permission_mode, legacy_employee_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14) RETURNING ${SEAT_COLS}`,
      [tenantId, groupId, newId('s'), s.kind, s.userId, s.ownerUserId, s.deviceId, s.adapter, s.workspacePath, s.displayName, s.role, JSON.stringify(s.wakeRules), s.permissionMode, s.employeeId],
    );
    return toSeat(r.rows[0]);
  } catch (e) {
    const err = e as { code?: string; constraint?: string };
    if (err.code === '23505') throw new SeatConflictError(err.constraint === 'group_seats_name' ? 'display_name_taken' : 'already_member');
    throw e;
  }
}
