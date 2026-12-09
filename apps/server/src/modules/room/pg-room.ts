import type { ResultEvidence, ResultHold, ResultVerification } from './result-gate.js';
import { cleanBrief, type AwaitingAnswer, type McpShare, type Milestone, type MessageAttachment, type MessageKind, type PromptSnapshot, type RoomInfo, type RoomSnapshot, type RoomTask, type TaskBrief, type TaskContract } from './room.js';
import type { Topic } from './topics.js';
import {
  LOAD_MEMBERS_SQL, LOAD_ROOM_TENANTS_SQL, LOAD_ROOMS_SQL, UPSERT_ROOM_SQL,
  LOAD_MESSAGES_SQL,
  LOAD_TASKS_SQL,
  UPSERT_MEMBER_SQL,
  UPSERT_MESSAGE_SQL,
  UPSERT_TASK_SQL,
} from './sql.js';

export interface Queryable {
  query<T>(sql: string, params: readonly unknown[]): Promise<{ rows: T[] }>;
}

interface MessageRow {
  id: string;
  seq: number;
  tenant_id: string;
  room_id: string;
  author: string;
  body: string;
  client_message_id: string;
  mentions: unknown;
  task_ids: unknown;
  kind?: string | null;
  attachments?: unknown;
  sent_at?: Date | string | null;
  awaiting?: unknown;
}

interface TaskRow {
  id: string;
  tenant_id: string;
  room_id: string;
  project_id: string | null;
  message_id: string;
  assignee_user_id: string;
  employee_id: string;
  title: string;
  status: RoomTask['status'];
  waiting_reason: string | null;
  context?: unknown;
}

/** Everything about a task that is not a column of its own (migration 0006). */
interface TaskContext {
  createdByUserId?: string;
  followupTo?: string | null;
  promptSnapshot?: PromptSnapshot | null;
  approval?: RoomTask['approval'];
  reviewedByUserId?: string | null;
  evidence?: ResultEvidence | null;
  verification?: ResultVerification;
  inputSupplement?: string | null;
  hold?: ResultHold | null;
  contract?: TaskContract | null;
  runId?: string | null;
  watch?: RoomTask['watch'];
  brief?: TaskBrief | null;
  completedAt?: string | null;
  no?: number | null;
  turn?: 'chat' | null;
  doneWhen?: string | null;
  notes?: string[] | null;
  after?: string | null;
  block?: RoomTask['block'];
  progress?: RoomTask['progress'];
  external?: RoomTask['external'];
  relatedTo?: string | null;
  duplicateOf?: string | null;
  topic?: RoomTask['topic'];
}

const KINDS = new Set<MessageKind>(['message', 'reply', 'report', 'review', 'cancel', 'hold', 'resume', 'contract', 'nudge']);

function asContext(value: unknown): TaskContext {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  return parsed && typeof parsed === 'object' ? (parsed as TaskContext) : {};
}

interface MemberRow {
  room_id: string;
  user_id: string;
}

interface RoomRow {
  id: string;
  name: string;
  purpose: string | null;
  employee_ids: unknown;
  member_user_ids: unknown;
  created_by: string;
  created_at: Date | string;
  archived_at: Date | string | null;
  milestones?: unknown;
  mcp_shares?: unknown;
  folder?: string | null;
  direct_employee_id?: string | null;
  topics?: unknown;
}

function jsonList<T>(value: unknown): T[] {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Files a message carries (migration 0028). Rows from before it have none. */
function attachmentsOf(value: unknown): { attachments?: MessageAttachment[] } {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  if (!Array.isArray(parsed) || parsed.length === 0) return {};
  const files = parsed
    .filter((item): item is MessageAttachment => !!item && typeof item === 'object' && typeof (item as MessageAttachment).id === 'string')
    .map((item) => ({ id: item.id, name: String(item.name ?? ''), size: Number(item.size ?? 0), mimeType: String(item.mimeType ?? 'application/octet-stream') }));
  return files.length ? { attachments: files } : {};
}

function asStrings(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === 'string') return JSON.parse(value) as string[];
  return [];
}

/** Who said a message Super Agent had not answered yet (migration 0037). */
function awaitingOf(messageId: string, value: unknown): AwaitingAnswer[] {
  const parsed = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  if (!parsed || typeof parsed !== 'object') return [];
  const item = parsed as { roles?: unknown; projectScopes?: unknown; projectId?: unknown };
  const strings = (list: unknown) => Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : [];
  return [{
    messageId,
    roles: strings(item.roles) as AwaitingAnswer['roles'],
    projectScopes: strings(item.projectScopes),
    projectId: typeof item.projectId === 'string' ? item.projectId : null,
  }];
}

/** One row to write: `key` names the row, so that a row written once is not written again until it changes. */
export interface RoomWrite { key: string; sql: string; params: unknown[] }

/**
 * Rows already in the database as this process last wrote or loaded them (key -> its values). With it, a save
 * writes only what changed: a row this process did not touch is never written over (another process may have
 * changed it meanwhile), and a save costs a few statements, not one for every message and task there ever was.
 */
export type WrittenRows = Map<string, string>;

/** Writes the in-memory snapshot. Re-saving the same client message id updates the task link and does not insert a second row. */
export async function saveRoomRows(db: Queryable, snapshot: RoomSnapshot, tenantId: string, written?: WrittenRows): Promise<void> {
  for (const write of roomWrites(snapshot, tenantId)) {
    const values = JSON.stringify(write.params);
    if (written?.get(write.key) === values) continue;
    await db.query(write.sql, write.params);
    written?.set(write.key, values);
  }
}

/** Marks these rows of the snapshot (all of them when no ids are given) as being in the database as they are. */
export function markWritten(written: WrittenRows, snapshot: RoomSnapshot, tenantId: string, only?: { messages: string[]; tasks: string[] }): void {
  const keys = only ? new Set([...only.messages.map((id) => `m:${id}`), ...only.tasks.map((id) => `t:${id}`)]) : null;
  for (const write of roomWrites(snapshot, tenantId)) if (!keys || keys.has(write.key)) written.set(write.key, JSON.stringify(write.params));
}

/** Every row of the snapshot, in the order they are written. */
export function roomWrites(snapshot: RoomSnapshot, tenantId: string): RoomWrite[] {
  const writes: RoomWrite[] = [];
  const db = { query: (sql: string, params: unknown[], key: string) => { writes.push({ key, sql, params }); } };
  const awaiting = new Map((snapshot.awaiting ?? []).map((item) => [item.messageId, item]));
  for (const message of snapshot.messages) {
    const waiting = awaiting.get(message.id);
    db.query(UPSERT_MESSAGE_SQL, [
      message.id,
      message.seq,
      message.tenantId,
      message.roomId,
      message.authorUserId,
      message.body,
      message.clientMessageId,
      JSON.stringify(message.mentions),
      JSON.stringify(message.taskIds),
      message.kind,
      JSON.stringify(message.attachments ?? []),
      message.at ?? null,
      waiting ? JSON.stringify({ roles: waiting.roles, projectScopes: waiting.projectScopes, projectId: waiting.projectId }) : null,
    ], `m:${message.id}`);
  }
  for (const task of snapshot.tasks) {
    db.query(UPSERT_TASK_SQL, [
      task.id,
      task.tenantId,
      task.roomId,
      task.projectId,
      task.messageId,
      task.assigneeUserId,
      task.employeeId,
      task.title,
      task.status,
      task.waitingReason,
      JSON.stringify({
        createdByUserId: task.createdByUserId,
        followupTo: task.followupTo,
        promptSnapshot: task.promptSnapshot,
        approval: task.approval,
        reviewedByUserId: task.reviewedByUserId,
        evidence: task.evidence,
        verification: task.verification,
        inputSupplement: task.inputSupplement,
        hold: task.hold,
        contract: task.contract,
        runId: task.runId,
        watch: task.watch ?? null,
        brief: task.brief ?? null,
        completedAt: task.completedAt ?? null,
        no: task.no ?? null,
        turn: task.turn ?? null,
        doneWhen: task.doneWhen ?? null,
        notes: task.notes?.length ? task.notes : null,
        after: task.after ?? null,
        block: task.block ?? null,
        progress: task.progress ?? null,
        external: task.external ?? null,
        relatedTo: task.relatedTo ?? null,
        duplicateOf: task.duplicateOf ?? null,
        topic: task.topic ?? null,
      } satisfies TaskContext),
    ], `t:${task.id}`);
  }
  const rooms = snapshot.rooms ?? [];
  for (const room of rooms) {
    // A group's people are kept on its own row, so taking someone out of the group is kept too.
    const people = snapshot.members.find((member) => member.roomId === room.id)?.userIds ?? [];
    db.query(UPSERT_ROOM_SQL, [
      tenantId, room.id, room.name, room.purpose,
      room.employeeIds === null ? null : JSON.stringify(room.employeeIds), JSON.stringify(people),
      room.createdByUserId, room.createdAt, room.archivedAt,
      JSON.stringify(room.milestones ?? []), JSON.stringify(room.mcpShares ?? []), room.folder ?? null,
      room.direct?.employeeId ?? null, JSON.stringify(room.topics ?? []),
    ], `r:${room.id}`);
  }
  for (const member of snapshot.members) {
    if (rooms.some((room) => room.id === member.roomId)) continue;
    for (const userId of member.userIds) {
      db.query(UPSERT_MEMBER_SQL, [tenantId, member.roomId, userId], `u:${member.roomId}:${userId}`);
    }
  }
  return writes;
}

/** Every company with saved command-room rows. */
export async function loadRoomTenants(db: Queryable): Promise<string[]> {
  return (await db.query<{ tenant_id: string }>(LOAD_ROOM_TENANTS_SQL, [])).rows.map((row) => row.tenant_id);
}

/** Rebuilds one company's snapshot from room_messages, room_tasks, and room_members. */
export async function loadRoomRows(db: Queryable, tenantId: string): Promise<RoomSnapshot> {
  const messages = await db.query<MessageRow>(LOAD_MESSAGES_SQL, [tenantId]);
  const tasks = await db.query<TaskRow>(LOAD_TASKS_SQL, [tenantId]);
  const members = await db.query<MemberRow>(LOAD_MEMBERS_SQL, [tenantId]);
  const roomRows = await db.query<RoomRow>(LOAD_ROOMS_SQL, [tenantId]);
  const byRoom = new Map<string, string[]>();
  for (const member of members.rows) {
    const users = byRoom.get(member.room_id) ?? [];
    users.push(member.user_id);
    byRoom.set(member.room_id, users);
  }
  // A group's own row says who is in it; room_members rows from before groups count only for rooms without one.
  for (const row of roomRows.rows) byRoom.set(row.id, asStrings(row.member_user_ids));
  const rooms: RoomInfo[] = roomRows.rows.map((row) => ({
    id: row.id,
    name: row.name,
    purpose: row.purpose ?? '',
    employeeIds: row.employee_ids === null || row.employee_ids === undefined ? null : asStrings(row.employee_ids),
    createdByUserId: row.created_by,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    archivedAt: iso(row.archived_at),
    milestones: jsonList<Milestone>(row.milestones),
    mcpShares: jsonList<McpShare>(row.mcp_shares),
    topics: jsonList<Topic>(row.topics),
    ...(row.folder ? { folder: row.folder } : {}),
    ...(row.direct_employee_id ? { direct: { employeeId: row.direct_employee_id } } : {}),
  }));
  const seq = messages.rows.reduce((max, row) => Math.max(max, Number(row.seq)), 0);
  return {
    seq,
    awaiting: messages.rows.flatMap((row) => awaitingOf(row.id, row.awaiting)),
    messages: messages.rows.map((row) => ({
      id: row.id,
      seq: Number(row.seq),
      roomId: row.room_id,
      tenantId: row.tenant_id,
      authorUserId: row.author,
      body: row.body,
      clientMessageId: row.client_message_id,
      mentions: asStrings(row.mentions),
      taskIds: asStrings(row.task_ids),
      // A row from before migration 0006 has no kind; CommandRoom.restore works it out.
      kind: (KINDS.has(row.kind as MessageKind) ? row.kind : undefined) as MessageKind,
      ...attachmentsOf(row.attachments),
      ...(row.sent_at ? { at: iso(row.sent_at)! } : {}),
    })),
    tasks: tasks.rows.map((row) => {
      const context = asContext(row.context);
      return {
        id: row.id,
        tenantId: row.tenant_id,
        roomId: row.room_id,
        projectId: row.project_id,
        messageId: row.message_id,
        assigneeUserId: row.assignee_user_id,
        employeeId: row.employee_id,
        title: row.title,
        status: row.status,
        waitingReason: row.waiting_reason,
        createdByUserId: context.createdByUserId ?? '',
        followupTo: context.followupTo ?? null,
        promptSnapshot: context.promptSnapshot ?? null,
        approval: context.approval === 'required' ? 'required' : 'none',
        reviewedByUserId: context.reviewedByUserId ?? null,
        evidence: context.evidence ?? null,
        verification: context.verification === 'verified' || context.verification === 'failed' ? context.verification : 'none',
        inputSupplement: context.inputSupplement ?? null,
        hold: context.hold ?? null,
        contract: context.contract ?? null,
        runId: context.runId ?? null,
        watch: context.watch ?? null,
        brief: cleanBrief(context.brief),
        completedAt: context.completedAt ?? null,
        ...(typeof context.no === 'number' ? { no: context.no } : {}),
        ...(context.turn === 'chat' ? { turn: 'chat' as const } : {}),
        ...(typeof context.doneWhen === 'string' && context.doneWhen ? { doneWhen: context.doneWhen } : {}),
        ...(Array.isArray(context.notes) && context.notes.length ? { notes: context.notes.filter((note): note is string => typeof note === 'string') } : {}),
        ...(typeof context.after === 'string' && context.after ? { after: context.after } : {}),
        ...(context.block ? { block: context.block } : {}),
        ...(context.progress ? { progress: context.progress } : {}),
        ...(context.external ? { external: context.external } : {}),
        ...(context.relatedTo ? { relatedTo: context.relatedTo } : {}),
        ...(context.duplicateOf ? { duplicateOf: context.duplicateOf } : {}),
        ...(context.topic ? { topic: context.topic } : {}),
      };
    }),
    members: [...byRoom.entries()].map(([roomId, userIds]) => ({ roomId, userIds })),
    rooms,
  };
}
