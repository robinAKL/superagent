import fs from 'node:fs';
import type { FastifyPluginAsync } from 'fastify';
import { loadRoomRows, loadRoomTenants, markWritten, saveRoomRows, type Queryable, type WrittenRows } from './pg-room.js';
import { currentTenant, forEachTenant, tenantScoped } from '../../tenancy.js';
import { employeesState } from '../employees/index.js';
import { bindClaimStore, claimStore } from './claims.js';
import { queueRoomDispatch, resolveRoomDispatch, retryRoomDispatch, sendStarted, stopRoomRun, withdrawRoomDispatch, workersState } from '../workers/index.js';
import { linkIdleSince, linkMayBeOnline, linkOnline } from '../workers/presence.js';
import { knowledgeHooks } from '../knowledge/domain.js';
import type { PlatformSource, RoomBrain, RoomBrainInput } from './brain.js';
import { roomScheduling } from './scheduling.js';
import { isGreeting, smallTalkReply, asksBoard, asksRetry, asksRetryLast, askedTaskNumber, asksToDistribute, complainsNotDone } from './intent.js';
import {
  bindDocumentStore, attachmentHeader, documentBytes, documentStore, DocumentError, findDocument, readPage, saveDocument, MAX_DOCUMENT_BYTES,
  type RoomDocument,
} from './documents.js';
import { type MessageAttachment } from './room.js';
import {
  bindSecretStore, cleanLabel, cleanNote, cleanUsername, cleanValue, countOpenRequests, employeeView, isKind, MAX_OPEN_REQUESTS, newSecret,
  personView, revoke, seal, secretStatus, secretStore, unseal, type RoomSecret, type SecretKind,
} from './secrets.js';
import { takeOverHooks } from '../workers/own-employee.js';
import {
  CommandRoom, DEFAULT_ROOM_ID, roomHooks, stateText, taskCode, taskForViewer,
  type EmployeeRef, type EmployeeSource, type KnowledgeNote, type RoomInfo, type RoomSnapshot, type Viewer,
} from './room.js';

roomHooks.linkMayBeOnline = (employeeId) => linkMayBeOnline(employeeId, workersState.now());
roomHooks.linkIdleSince = (employeeId) => linkIdleSince(employeeId);

/**
 * The knowledge base reads group knowledge as the groups a person is in now: an owner is in every group, anyone else
 * in the ones they were added to or answer for an employee in. Adding to a group's knowledge needs an open group.
 */
const knowledgeViewer = (ctx: { userId: string; roles: readonly string[]; projectScopes: readonly string[] }): Viewer => ({
  userId: ctx.userId,
  roles: ctx.roles.filter((role): role is Viewer['roles'][number] => ROLES.has(role as Viewer['roles'][number])),
  projectScopes: [...ctx.projectScopes],
});
knowledgeHooks.roomsOf = (ctx) => roomState.of(ctx.tenantId).listRooms(knowledgeViewer(ctx)).map((room) => room.id);
// The company room's knowledge is everyone's, so only an owner adds to it there; any other group's people add to theirs.
knowledgeHooks.managesRoom = (ctx, roomId) => roomState.of(ctx.tenantId).canManageRoom(roomId, knowledgeViewer(ctx));
knowledgeHooks.inRoom = (ctx, roomId) => roomState.of(ctx.tenantId).isOpenRoom(roomId) && !roomState.of(ctx.tenantId).isDirect(roomId)
  && roomState.of(ctx.tenantId).canSee(roomId, knowledgeViewer(ctx))
  && (roomId !== DEFAULT_ROOM_ID || ctx.roles.includes('owner') || ctx.roles.includes('admin'));

const ROLES: ReadonlySet<string> = new Set<Viewer['roles'][number]>(['admin', 'owner', 'employee', 'reviewer']);

/**
 * The room names the digital employees that exist in the employee module, as they are now: the person answering
 * for each one, whether it can take work, and the prompt version it would run with. Nothing here is a sample.
 */
export function registryEmployees(): EmployeeRef[] {
  const registry = employeesState.current;
  return registry.list().map((employee) => ({
    id: employee.id,
    name: employee.name,
    ownerUserId: employee.owner,
    duty: employee.duty,
    // A bound Link computer that is online makes the employee reachable even though the registry never hears from it.
    status: employee.status === 'paused'
      ? 'paused'
      : employee.status === 'online' || employee.status === 'busy' || linkOnline(employee.id, workersState.now())
        ? 'active'
        : employee.status === 'unconnected' ? 'unconnected' : 'offline',
    ...(employee.retired ? { retired: { ...employee.retired } } : {}),
    promptVersion: registry.currentPrompt(employee.id).version,
    modelTier: employee.modelTier,
  }));
}

let employeeSource: EmployeeSource = registryEmployees;

/** A fresh room. Tests pass a fixed list; the running app reads the employee module. */
export function createCommandRoom(employees: EmployeeSource = registryEmployees): CommandRoom {
  employeeSource = employees;
  return new CommandRoom(employees);
}

/** One room per company, in process memory. Postgres rows are the restart contract; the JSON file remains a fallback. */
export const roomState = tenantScoped(() => new CommandRoom(employeeSource));

let roomStore: Queryable | null = null;

/** Super Agent's model reading of messages that name nobody. Without one the room keeps its fixed wording rules. */
let roomBrain: RoomBrain | null = null;

/**
 * The person's own platform sources (live MCP connections) and a read-only lookup through one of them, and the
 * company knowledge this person may read, searched for what bears on a task.
 */
export interface RoomLookups {
  sources(user: NonNullable<import('fastify').FastifyRequest['user']>): Promise<PlatformSource[]>;
  ask(user: NonNullable<import('fastify').FastifyRequest['user']>, sourceId: string, question: string): Promise<{ answer: string }>;
  /** Knowledge as `reader` may read it: a person, or a digital employee reading as its owner within its groups. */
  knowledge?(reader: KnowledgeReader, query: string): Promise<KnowledgeNote[]>;
  /** The same search with each passage's document id and version, for the employee to read further. */
  knowledgeSearch?(reader: KnowledgeReader, query: string): Promise<KnowledgeHit[]>;
  /** One document's text as `reader` may read it. */
  knowledgeRead?(reader: KnowledgeReader, id: string, version: string): Promise<{ title: string; text: string; truncated: boolean }>;
}

export type KnowledgeHit = KnowledgeNote & { id: string; version: string };

/**
 * The knowledge base as the digital employee working this task may read it (its owner's own knowledge, the task's
 * group, company sources open to its owner), for Link's knowledge_search / knowledge_read tools.
 */
export async function taskKnowledgeSearch(task: import('./room.js').RoomTask, query: string): Promise<KnowledgeHit[] | null> {
  if (!roomLookups?.knowledgeSearch) return null;
  const text = query.replace(/\s+/g, ' ').trim().slice(0, 200);
  return text ? roomLookups.knowledgeSearch(employeeReader(task), text) : [];
}

export async function taskKnowledgeRead(task: import('./room.js').RoomTask, id: string, version: string): Promise<{ title: string; text: string; truncated: boolean } | null> {
  if (!roomLookups?.knowledgeRead) return null;
  return roomLookups.knowledgeRead(employeeReader(task), id, version);
}

/** Someone reading the knowledge base: as themselves, or as a digital employee (its owner, within `knowledgeRooms`). */
export type KnowledgeReader = import('@superagent/shared').UserContext & { knowledgeRooms?: readonly string[] };

/**
 * The digital employee working a task reads as the person responsible for it: that person's own knowledge, the
 * knowledge of the group the task is in, and company sources open to that person. Never someone else's personal
 * knowledge, whoever asked for the work.
 */
export function employeeReader(task: Pick<import('./room.js').RoomTask, 'tenantId' | 'assigneeUserId' | 'roomId'>): KnowledgeReader {
  return { tenantId: task.tenantId, userId: task.assigneeUserId, roles: ['employee'], projectScopes: [], knowledgeRooms: [task.roomId] };
}

/** Knowledge search for a task does not hold up sending it for longer than this. */
const KNOWLEDGE_WAIT_MS = 4_000;

/** A knowledge search that gives up quietly: nothing found, failing or slow is an empty answer. */
async function searchKnowledge(reader: KnowledgeReader, query: string, waitMs = KNOWLEDGE_WAIT_MS): Promise<KnowledgeNote[]> {
  if (!roomLookups?.knowledge) return [];
  const text = query.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!text) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const notes = await Promise.race([
      roomLookups.knowledge(reader, text),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); }),
    ]);
    return notes ?? [];
  } catch (error) {
    console.warn(`room knowledge search failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Super Agent explains the company's knowledge to the employee: before a new task goes to a computer, it looks up
 * what the employee may know about the work (its owner's knowledge, the group's, company sources open to its owner)
 * and puts the passages in the task's brief. Nothing found, or the search failing or slow, sends the task as it is.
 */
async function briefWithKnowledge(task: import('./room.js').RoomTask): Promise<void> {
  if (task.brief?.knowledge.length) return;
  const notes = await searchKnowledge(employeeReader(task), task.title);
  if (notes.length) roomState.current.addBrief(task.id, task.tenantId, { knowledge: notes });
}

/**
 * Background for Super Agent before it decides: what the person asking may read (theirs and this group's), and what
 * the people answering for the group's employees know (their personal knowledge), so it can tell who knows the
 * matter best. It reads these to understand and to choose; it does not hand one person's notes to someone else.
 */
async function backgroundFor(user: KnowledgeReader, roomId: string, roster: EmployeeRef[], query: string): Promise<import('./brain.js').BackgroundNote[]> {
  if (!roomLookups?.knowledge) return [];
  const owners = [...new Set(roster.map((employee) => employee.ownerUserId).filter((owner) => owner && owner !== user.userId))].slice(0, 5);
  const searches = [
    searchKnowledge({ ...user, knowledgeRooms: [roomId] }, query, 3_000).then((notes) => notes.map((note) => ({ ...note, from: 'asker_or_group' as const }))),
    ...owners.map((owner) => searchKnowledge({ tenantId: user.tenantId, userId: owner, roles: ['employee'], projectScopes: [], knowledgeRooms: [] }, query, 3_000)
      .then((notes) => notes.map((note) => ({
        ...note, from: 'employee_owner' as const,
        employees: roster.filter((employee) => employee.ownerUserId === owner).map((employee) => employee.name),
      })))),
  ];
  const seen = new Set<string>();
  return (await Promise.all(searches)).flat().filter((note) => {
    const key = `${note.title}|${note.locator}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 6).map((note) => ({ ...note, quote: note.quote.slice(0, 400) }));
}

/** The group a message is in, as Super Agent reads it. */
function roomContext(roomId: string): import('./brain.js').RoomContext | undefined {
  const info = roomState.current.roomInfo(roomId);
  if (!info) return undefined;
  const milestones = roomState.current.openMilestones(roomId).slice(0, 10).map(({ title, due }) => ({ title, due }));
  return {
    name: info.name, purpose: info.purpose, company: info.id === DEFAULT_ROOM_ID, ...(milestones.length ? { milestones } : {}),
    ...(info.direct ? { direct: true } : {}),
  };
}

/**
 * Scheduled work for a whole group, when its time comes: Super Agent divides this run among the group's employees,
 * as it does with a person's request that splits into pieces. Null when it could not (no model, or no assignment).
 */
export async function planGroupWork(tenantId: string, roomId: string, job: { title: string; work: string; doneWhen?: string; last?: string }): Promise<import('./brain.js').Assignment | { team: import('./brain.js').Assignment[] } | null> {
  if (!roomBrain) return null;
  const roster = roomState.current.roster({ userId: 'super-agent', roles: ['owner'], projectScopes: [] }, roomId).filter((employee) => employee.status !== 'paused');
  const body = [
    `日历到点了：定时工作「${job.title}」现在要做一次。把这一次分给群里合适的数字员工（"assign"）：每人只拿自己的那部分，写清楚各自要做什么；有先后的用 "after" 接力；一位就能做完时只交给那一位。不要回复、提问，也不要再建定时任务。`,
    `要做的事：\n${job.work}`,
    job.doneWhen ? `完成标准：${job.doneWhen}` : '',
    job.last ? `上一次的结果（这次接着做，不要重复）：\n${job.last}` : '',
  ].filter(Boolean).join('\n\n');
  const decision = await roomBrain.understand({ tenantId, body, room: roomContext(roomId), roster, tasks: [], history: [], named: [] }).catch(() => null);
  if (!decision) return null;
  if ('team' in decision) return decision;
  return 'work' in decision && !decision.chat && decision.work.trim() ? decision : null;
}

/**
 * The platform sources Super Agent may look things up in for this person in this group: their own, and the ones
 * other people in the group shared with it. A shared source is read through its owner's connection, read-only; its
 * id is kept apart from the person's own so the answer goes back through the right connection.
 */
async function lookupSources(user: NonNullable<import('fastify').FastifyRequest['user']>, roomId: string): Promise<Array<PlatformSource & { via: { userId: string; sourceId: string } }>> {
  if (!roomLookups) return [];
  const own = (await roomLookups.sources(user).catch(() => [])).map((source) => ({ ...source, via: { userId: user.userId, sourceId: source.id } }));
  const shared = roomState.current.mcpSharesOf(roomId).filter((share) => share.ownerUserId !== user.userId)
    .map((share) => ({ id: `shared:${share.ownerUserId}:${share.sourceId}`, name: `${share.name}（群共享）`, endpoint: '', via: { userId: share.ownerUserId, sourceId: share.sourceId } }));
  return [...own, ...shared];
}
let roomLookups: RoomLookups | null = null;

/**
 * One pass of Super Agent managing the board: resume tasks whose computer is back, retry failed or unclaimed ones,
 * remind people of what waits on them. Runs on a timer and before Super Agent answers a question about progress.
 */
/** The pass running for each company. */
const supervising = new Map<string, Promise<number>>();
async function supervisePass(): Promise<number> {
  const room = roomState.current;
  room.holdDisconnected();
  const { messages, retry, start } = room.supervise();
  // Saved every time: why each task waits and when it is looked at next is kept too. Only changed rows are written.
  await flushRoom();
  await sendStarted(currentTenant(), start);
  return messages.length + await sendAgain(retry);
}

/** Sends each task to its computer again; the room is told only what actually happened. Returns messages posted. */
async function sendAgain(retry: import('./room.js').RetryRequest[]): Promise<number> {
  let said = 0;
  for (const request of retry) {
    const task = request.task;
    if (task.waitingReason === '等待派发') {
      // Replay the first dispatch key, since the worker event may have committed before its response was lost.
      const viewer: Viewer = { userId: task.createdByUserId, roles: ['owner'], projectScopes: [] };
      await dispatchCreated(task, viewer, { ...viewer, tenantId: task.tenantId }, true);
    } else if (roomState.current.retried(request, await dispatchAgain(request))) said++;
  }
  if (retry.length) await flushRoom();
  return said;
}

/**
 * Retries the given open tasks (or all) and says, in one reply, what happened to each. Null when none of them is an
 * open task this person may retry.
 */
async function retryAndSay(viewer: Viewer, roomId: string, numbers: number[] | 'all' | { taskId: string }): Promise<string | null> {
  const { retry, skipped } = roomState.current.retryRequested(viewer, roomId, numbers);
  if (!retry.length) return null;
  // Told once, in the reply under the person's message, not as separate lines posted before it.
  const notes: string[] = [];
  for (const request of retry) notes.push(roomState.current.retriedForReply(request, await dispatchAgain(request)));
  return [
    `好的，开始重试 ${retry.length} 个任务（原任务，不新建）：`,
    ...notes.map((note) => `- ${note}`),
    ...(skipped.length ? [`${skipped.join('、')} 不在未完成的任务里，没有重试。`] : []),
  ].join('\n');
}

async function dispatchAgain(request: import('./room.js').RetryRequest): Promise<boolean> {
  try { return await retryRoomDispatch(request.task); } catch (error) { console.warn(`room retry dispatch failed: ${error instanceof Error ? error.message : String(error)}`); return false; }
}
/** One pass at a time: a call while a pass runs shares it. The timer's pass covers every company in turn. */
export function superviseRoom(): Promise<number> {
  const tenantId = currentTenant();
  let pass = supervising.get(tenantId);
  if (!pass) {
    const running = supervisePass();
    pass = running;
    supervising.set(tenantId, running);
    const clear = () => { if (supervising.get(tenantId) === running) supervising.delete(tenantId); };
    running.then(clear, clear);
  }
  return pass;
}

/** Super Agent checks the board every minute (unref: never keeps the process alive). */
export function startRoomSupervisor(everyMs = 60_000): () => void {
  const timer = setInterval(() => {
    void forEachTenant(roomState.tenants(), () => superviseRoom(), (tenantId, error) => console.warn(`room supervisor failed for ${tenantId}: ${error instanceof Error ? error.message : String(error)}`));
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function bindRoomBrain(brain: RoomBrain | null, lookups: RoomLookups | null = null, deadlineMs = BRAIN_DEADLINE_MS): void {
  roomBrain = brain;
  roomLookups = lookups;
  brainDeadlineMs = deadlineMs;
}

/** Per company: the rows as this process last wrote or loaded them, so a save writes only what changed. */
const writtenRows = new Map<string, WrittenRows>();
function writtenFor(tenantId: string): WrittenRows {
  let rows = writtenRows.get(tenantId);
  if (!rows) { rows = new Map(); writtenRows.set(tenantId, rows); }
  return rows;
}

export function bindRoomStore(db: Queryable | null): void {
  roomStore = db;
  writtenRows.clear();
  bindDocumentStore(db);
  bindSecretStore(db);
  bindClaimStore(db);
}

export function reloadRoom(saved: RoomSnapshot): void {
  roomState.current = CommandRoom.restore(employeeSource, saved);
}

/** Gap-fill cursor. Missing means the start of the room. A bad value must not look like an empty catch-up. */
export function messageCursor(value: string | undefined): number | null {
  if (value === undefined || value === '') return 0;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

takeOverHooks.set('credentials', async (tenantId, from, to) => ({ credentials: await secretStore().moveEmployee(tenantId, from, to) }));

export async function flushRoom(): Promise<void> {
  if (roomStore) await saveRoomRows(roomStore, roomState.current.snapshot(), currentTenant(), writtenFor(currentTenant()));
}

/**
 * How far a process that has just loaded the rows numbers ahead. A deploy starts the new server while the old one
 * still runs for a moment and still takes what employees' computers report; both number messages from what they
 * loaded. Without the gap the two gave the same number to different messages, and the database then refused every
 * save of the new server: sending failed, and nothing said after that was kept.
 */
export const NUMBER_AHEAD = 1000;

/** Replaces the process-local room when the database already has messages or tasks. */
export async function hydrateRoom(): Promise<void> {
  if (!roomStore) return;
  for (const tenantId of await loadRoomTenants(roomStore)) {
    const saved = await loadRoomRows(roomStore, tenantId);
    if (saved.messages.length === 0 && saved.tasks.length === 0 && (saved.rooms ?? []).length === 0) continue;
    const room = CommandRoom.restore(employeeSource, saved);
    room.skipAhead(NUMBER_AHEAD);
    roomState.set(tenantId, room);
    const rows = writtenFor(tenantId);
    rows.clear();
    markWritten(rows, room.snapshot(), tenantId);
  }
}

/**
 * Some time after start: take in what the server this one replaced still saved after this one had loaded the rows
 * (an employee's report, a person's message), so it shows here too and its task is not seen as still running.
 * Returns how many messages and tasks were taken in.
 */
export async function catchUpRoom(): Promise<number> {
  const store = roomStore;
  if (!store) return 0;
  let taken = 0;
  await forEachTenant(roomState.tenants(), async (tenantId) => {
    const room = roomState.current;
    const got = room.adopt(await loadRoomRows(store, tenantId));
    taken += got.messages.length + got.tasks.length;
    if (got.messages.length || got.tasks.length) markWritten(writtenFor(tenantId), room.snapshot(), tenantId, got);
  }, (tenantId, error) => console.warn(`room catch-up failed for ${tenantId}: ${error instanceof Error ? error.message : String(error)}`));
  return taken;
}

export function saveRoom(file: string): void {
  fs.writeFileSync(file, JSON.stringify(roomState.current.snapshot()));
}

export function loadRoom(file: string): void {
  reloadRoom(JSON.parse(fs.readFileSync(file, 'utf8')) as RoomSnapshot);
}

function header(headers: Record<string, unknown>, name: string): string {
  const value = headers[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return '';
}

/**
 * Who is acting. Under /api/v1 the auth hook has verified the user (Entra or dev identity) and that identity is
 * always used; client-supplied x-user-id / x-roles headers are ignored. The header form exists only for unit tests
 * that mount this plugin without the auth hook, and is refused in production.
 */
export function viewerFrom(headers: Record<string, unknown>, user?: { userId: string; roles: readonly string[]; projectScopes: readonly string[] }): Viewer {
  if (user) {
    const roles = user.roles.filter((r): r is Viewer['roles'][number] => ROLES.has(r as Viewer['roles'][number]));
    return { userId: user.userId, roles, projectScopes: [...user.projectScopes] };
  }
  if (process.env.NODE_ENV === 'production') throw new Error('unauthenticated');
  const roles = header(headers, 'x-roles')
    .split(',')
    .map((role) => role.trim())
    .filter((role): role is Viewer['roles'][number] => ROLES.has(role as Viewer['roles'][number]));
  return {
    userId: header(headers, 'x-user-id') || 'user-owner',
    roles: roles.length > 0 ? roles : ['owner'],
    projectScopes: header(headers, 'x-projects').split(',').map((scope) => scope.trim()).filter(Boolean),
  };
}

interface MessageBody {
  roomId?: string;
  projectId?: string | null;
  body?: string;
  clientMessageId?: string;
  followupTo?: string | null;
  replyTo?: string;
  /** Ids of room documents this person uploaded and sends with the message (POST /documents first). */
  attachments?: unknown;
}

/** At most this many files in one message. */
export const MAX_ATTACHMENTS = 10;

const STATUS: Record<string, number> = {
  task_not_found: 404,
  forbidden: 403,
  not_assignee: 403,
  task_closed: 409,
  task_reported: 409,
  not_reported: 409,
  evidence_failed: 409,
  empty_supplement: 400,
  empty_report: 400,
  not_held: 409,
  hold_not_satisfied: 409,
  missing_tool: 400,
  not_waiting: 409,
  employee_offline: 409,
  run_already_linked: 409,
  contract_unchanged: 409,
  invalid_contract: 400,
  room_not_found: 404,
  invalid_room: 400,
  invalid_milestone: 400,
  too_many_milestones: 409,
  milestone_not_found: 404,
  share_not_found: 404,
  too_many_shares: 409,
  employee_not_found: 400,
  default_room: 409,
  dependency_cycle: 409,
  task_running: 409,
  task_waiting: 409,
  topic_not_found: 404,
  topic_closed: 409,
  invalid_topic: 400,
  too_many_topics: 409,
};

function refusal(error: unknown): { code: number; body: { error: string } } {
  const name = error instanceof Error ? error.message : 'forbidden';
  return { code: STATUS[name] ?? 403, body: { error: STATUS[name] ? name : 'forbidden' } };
}

/** Command room HTTP surface (PRD §5.6). Under /api/v1 the caller is always the signed-in user. */
/** The parts of a request posting a room message: an HTTP request, or mail Super Agent reads on a person's behalf. */
export interface RoomMessageRequest { body: unknown; headers: Record<string, unknown>; user?: import('@superagent/shared').UserContext }
interface RoomMessageReply { code(status: number): { send(payload: unknown): unknown } }

/** POST /room/messages: a person's message, read by Super Agent (and the model, when it is bound). */
export async function receiveRoomMessage(req: RoomMessageRequest, reply: RoomMessageReply) {
  const body = (req.body ?? {}) as MessageBody;
  const fileIds = Array.isArray(body.attachments) ? [...new Set(body.attachments.filter((id): id is string => typeof id === 'string'))] : [];
  if (Array.isArray(body.attachments) && fileIds.length > MAX_ATTACHMENTS) return reply.code(400).send({ error: 'too_many_attachments' });
  if (typeof body.body !== 'string') body.body = '';
  if (!body.roomId || (!body.body.trim() && fileIds.length === 0) || !body.clientMessageId) return reply.code(400).send({ error: 'missing_fields' });
  const viewer = viewerFrom(req.headers, req.user);
  // The company is the signed-in user's (or the current context's), never one named in the request body.
  const tenantId = req.user?.tenantId ?? currentTenant();
  const room = roomState.current;
  // Only a group this person is in, and one that is not archived, takes messages (a resend still gets its answer).
  if (!room.hasClientMessage(body.roomId, body.clientMessageId) && (!room.isOpenRoom(body.roomId) || !room.canSee(body.roomId, viewer))) {
    return reply.code(404).send({ error: 'room_not_found' });
  }
  // Files this person uploaded to this room and has not sent yet. A resend of the same message keeps its files.
  let attachments: MessageAttachment[] = [];
  if (fileIds.length && !room.hasClientMessage(body.roomId, body.clientMessageId)) {
    if (!room.canSee(body.roomId, viewer)) return reply.code(404).send({ error: 'room_not_found' });
    for (const id of fileIds) {
      const doc = await documentStore().get(tenantId, id).catch(() => null);
      if (!doc || doc.roomId !== body.roomId || doc.uploaderKind !== 'user' || doc.uploadedBy !== viewer.userId || doc.messageId !== null) {
        return reply.code(400).send({ error: 'bad_attachment' });
      }
      attachments.push(attachmentOf(doc));
    }
  }
  // Only files: shared in the conversation, nothing for Super Agent to read or answer.
  if (!body.body.trim()) {
    const posted = room.post({
      roomId: body.roomId, tenantId, authorUserId: viewer.userId, authorRoles: viewer.roles, authorProjectScopes: viewer.projectScopes,
      body: '', clientMessageId: body.clientMessageId, attachments,
    });
    if (!posted.duplicate) await documentStore().attach(tenantId, attachments.map((file) => file.id), posted.message.id);
    await flushRoom();
    return posted;
  }
  // The person a digital employee stands for, answering in someone's chat with it: their words, nothing to read.
  if (room.isOwnerReply(body.roomId, viewer.userId)) {
    const posted = room.post({
      roomId: body.roomId, tenantId, authorUserId: viewer.userId, authorRoles: viewer.roles, authorProjectScopes: viewer.projectScopes,
      body: body.body, clientMessageId: body.clientMessageId, attachments,
    });
    if (!posted.duplicate && attachments.length) await documentStore().attach(tenantId, attachments.map((file) => file.id), posted.message.id);
    await flushRoom();
    return posted;
  }
  // A question about a numbered task is answered from the task, not read by the model.
  const roomId = body.roomId;
  // A one-to-one chat with an employee: everything said goes to the employee, who answers it; Super Agent does not
  // answer questions about tasks, greetings or the board there. ("重试 T-5" still works: the person asked for it.)
  const oneToOne = room.isDirect(roomId);
  const names = (text: string) => oneToOne || room.namesEmployee(text, roomId);
  if (room.namedIn(body.body, roomId).length > 1) body.followupTo = null;
  let aboutTask = !body.followupTo && !names(body.body) ? room.answerAboutTask(body.body, viewer, body.roomId) : null;
  // "任务t296啊 你没有完成啊", or "怎么还没好" as a follow-up on a task: a nudge about work already given, never new work.
  // Super Agent answers with the task's state and, when the task is open but not being worked, sends it again.
  const nudgedId = names(body.body) || !complainsNotDone(body.body) ? null
    : aboutTask !== null ? room.taskByNumber(viewer, body.roomId, askedTaskNumber(body.body) ?? -1)?.id ?? null
      : typeof body.followupTo === 'string' && body.followupTo ? body.followupTo : null;
  if (nudgedId && !room.hasClientMessage(body.roomId, body.clientMessageId)) {
    aboutTask ??= room.answerTask(nudgedId, viewer, body.roomId);
    const nudged = room.listTasks(viewer, body.roomId).find((task) => task.id === nudgedId);
    if (nudged && (nudged.status === 'assigned' || nudged.status === 'waiting') && !nudged.hold) {
      const again = await retryAndSay(viewer, body.roomId, [Number(/(\d+)$/.exec(nudgedId)?.[1])]);
      if (again) aboutTask = `${aboutTask}\n\n${again}`;
    }
    // Answered about that task: the message is not a follow-up that makes a new one.
    body.followupTo = null;
  }
  // "重试 T-5", "全部重试": a person tells Super Agent to start tasks over; it does, and says what happened.
  const retryAsk = !body.followupTo && !room.namesEmployee(body.body, roomId) ? asksRetry(body.body) : null;
  if (aboutTask === null && retryAsk && !room.hasClientMessage(body.roomId, body.clientMessageId)) {
    aboutTask = (await retryAndSay(viewer, body.roomId, retryAsk)) ?? '没有可以重试的未完成任务。';
  }
  // "再试一次" with no number means the task that just failed: that task is sent again, no new one is made. In a
  // one-to-one chat it is the employee's latest stuck task, and nothing is said (the task card shows it).
  let continued: string | null | undefined;
  const fresh = !room.hasClientMessage(body.roomId, body.clientMessageId);
  // Super Agent reads the message itself (with the conversation around it) whenever its model can be reached.
  const canThink = roomBrain !== null && header(req.headers, 'x-model-available') !== 'false' && !oneToOne;
  if (aboutTask === null && !body.followupTo && fresh && asksRetryLast(room.workOf(body.body, roomId))) {
    const last = room.latestStuck(viewer, roomId, body.body);
    const said = last ? await retryAndSay(viewer, roomId, { taskId: last.id }) : null;
    if (last && said) { body.followupTo = last.id; continued = said; }
    // Nothing is stuck: "继续" then goes on with what was just discussed (a plan, a proposal), which Super Agent
    // reads from the conversation. Only without a model is it answered from the board alone.
    else if (!names(body.body) && !canThink) aboutTask = '没有可以重试的未完成任务。';
  }
  // In a one-to-one chat the person talks to the employee as they would to someone at work: what they say while it is
  // busy is for the work in hand. It is added to that task, the run stops and starts again with it, so the employee
  // reacts now instead of after the task ends (and after everything queued behind it).
  if (oneToOne && aboutTask === null && continued === undefined && !body.followupTo && fresh) {
    const busy = room.inFlight(viewer, roomId, body.body);
    if (busy) {
      room.addNote(busy, body.body);
      if (await retryAndSay(viewer, roomId, { taskId: busy.id })) { body.followupTo = busy.id; continued = null; }
    }
  }
  // A follow-up that adds to a task still open ("加上上个月的数据", "密码是…，再登录"): the same task takes it and is
  // sent again with it. A question about the task is conversation, answered by its employee.
  if (aboutTask === null && continued === undefined && typeof body.followupTo === 'string' && body.followupTo && fresh) {
    const open = room.continuable(viewer, roomId, body.followupTo, body.body);
    // "继续啊", "再试一次" on a task: that task is sent again as it is. Nothing is added to it, and nothing new is made.
    const again = !open && asksRetryLast(room.workOf(body.body, roomId)) ? await retryAndSay(viewer, roomId, { taskId: body.followupTo }) : null;
    if (again) continued = oneToOne ? null : again;
    else if (open) {
      room.addNote(open, body.body);
      const said = await retryAndSay(viewer, roomId, { taskId: open.id });
      continued = said ? `已把你的补充加到原任务，没有新建任务。\n${said}` : '已把你的补充记到原任务上；它现在没有电脑能接，接上后会带着补充一起做。';
    }
  }
  // "进行中的任务怎么还没完成", "看板": Super Agent acts on the board first, then answers from it. Without a model
  // the board is read out as it is.
  if (aboutTask === null && !body.followupTo && !names(body.body) && !room.hasClientMessage(body.roomId, body.clientMessageId) && asksBoard(body.body)) {
    await superviseRoom();
    if (!canThink) aboutTask = roomState.current.boardSummary(viewer, body.roomId);
  }
  // Greetings, thanks, "好" and "测试，请忽略" are read like any other message: "好" right after a plan approves that
  // plan, which only the conversation can tell. The fixed short replies are for when no model can be reached.
  const smallTalk = !canThink && (isGreeting(body.body) || smallTalkReply(body.body) !== null);
  // A message that @mentions an employee goes straight to that employee, who answers it themselves: Super Agent does
  // not answer in an employee's place. Super Agent reads only the messages that name nobody.
  // It also reads a message that names an employee but may not be all theirs (see namesButMayBeShared): it tells
  // whether to stay out, or to give each employee its own part.
  const shared = !oneToOne && room.namesButMayBeShared(viewer, roomId, body.body);
  const routed = !aboutTask && !smallTalk && !body.followupTo && !names(body.body)
    ? room.routingByContext(body.body, roomId, viewer, typeof body.replyTo === 'string' ? body.replyTo : undefined) : null;
  const think = !routed && aboutTask === null && !smallTalk && header(req.headers, 'x-model-available') !== 'false' && roomBrain !== null && !body.followupTo && !room.hasClientMessage(body.roomId, body.clientMessageId) && (!names(body.body) || shared)
    // In a one-to-one chat every message is for its employee, as if it @mentioned it.
    && !room.isDirect(body.roomId);

  const dispatch = (task: import('./room.js').RoomTask | null) => dispatchCreated(task, viewer, req.user);

  const posted = room.post({
    roomId: body.roomId,
    // The signed-in user's tenant wins; the body value is only read where no auth hook is mounted (unit tests).
    tenantId,
    projectId: body.projectId ?? null,
    authorUserId: viewer.userId,
    authorRoles: viewer.roles,
    authorProjectScopes: viewer.projectScopes,
    modelAvailable: !routed && header(req.headers, 'x-model-available') === 'false' ? false : undefined,
    body: body.body,
    clientMessageId: body.clientMessageId,
    followupTo: typeof body.followupTo === 'string' && body.followupTo ? body.followupTo : null,
    attachments,
    // Super Agent may take a while (a model call, perhaps a lookup): the message is stored and confirmed now.
    defer: think && continued === undefined,
    ...(aboutTask ? { understood: { answer: aboutTask } } : routed ? { understood: routed } : {}),
    ...(continued !== undefined ? { continued } : {}),
  });
  if (!posted.duplicate && attachments.length) await documentStore().attach(tenantId, attachments.map((file) => file.id), posted.message.id);
  await flushRoom();
  if (room.isAwaitingAnswer(posted.message.id) && posted.message.authorUserId === viewer.userId) {
    startMessageAnswer({ viewer, user: req.user, tenantId, roomId, posted: posted.message, text: posted.message.body, timezone: header(req.headers, 'x-timezone').slice(0, 64) || undefined });
    return { ...posted, received: true, awaiting: true };
  }
  for (const task of posted.tasks ?? [posted.task]) await dispatch(task);
  return {
    ...posted,
    received: true,
    task: posted.task && taskForViewer(posted.task, viewer.userId),
    ...(posted.tasks ? { tasks: posted.tasks.map((task) => taskForViewer(task, viewer.userId)) } : {}),
  };
}

const answersByRoom = new WeakMap<CommandRoom, Set<string>>();
function startMessageAnswer(input: Parameters<typeof answerWithBrain>[0]): void {
  const room = roomState.current;
  const activeAnswers = answersByRoom.get(room) ?? new Set<string>();
  answersByRoom.set(room, activeAnswers);
  const key = input.posted.id;
  if (activeAnswers.has(key)) return;
  activeAnswers.add(key);
  void answerWithBrain(input)
    .catch((error: unknown) => console.error('room deferred answer failed:', error instanceof Error ? error.message : String(error)))
    .finally(() => activeAnswers.delete(key));
}

/**
 * Super Agent reads a message that names no one (or may be shared) and answers it: with the model, then through
 * answerDeferred(), with the same checks as an immediate answer. Also used after a restart for the messages it was
 * still reading when the process stopped (answerAwaiting).
 */
async function answerWithBrain({ viewer, user, tenantId, roomId, posted, text, timezone }: {
  viewer: Viewer; user: import('@superagent/shared').UserContext | undefined; tenantId: string; roomId: string;
  posted: import('./room.js').RoomMessage; text: string;
  /** The person's own time zone, as their browser gave it; none after a restart (the calendar's default then). */
  timezone?: string;
}): Promise<void> {
  const room = roomState.current;
  const req = { user };
  const dispatch = (task: import('./room.js').RoomTask | null) => dispatchCreated(task, viewer, user);
  // Reports and progress from a computer are posted under the employee's owner; they are the employee speaking.
  // Which employee spoke is read from the task its message is on: Super Agent needs it to tell whose work a
  // message goes on with ("这个视频" after one employee's report is that employee's).
  const speaker = (message: { taskIds: string[] }): string | undefined => {
    const task = message.taskIds.length ? room.listTasks(viewer, roomId).find((item) => item.id === message.taskIds.at(-1)) : undefined;
    return task ? room.roster(viewer, roomId).find((employee) => employee.id === task.employeeId)?.name : undefined;
  };
  const history: RoomBrainInput['history'] = room.eventsAfter(roomId, 0, viewer).filter((message) => message.seq < posted.seq).slice(-30).map((message) => {
    const from = message.authorUserId === 'super-agent' ? 'super-agent' as const
      : message.kind === 'report' || message.clientMessageId.startsWith('worker-') || message.authorUserId !== viewer.userId ? 'employee' as const : 'user' as const;
    const name = from === 'employee' ? speaker(message) : undefined;
    return { from, ...(name ? { name } : {}), text: message.body.slice(0, 1500) };
  });
  const named = room.namedIn(text, roomId);
  const divide = named.length === 0 && asksToDistribute(text);
  await (async () => {
    let understood: import('./brain.js').Understood | null = null;
    try {
      // This group's Super Agent: it reads and assigns within the group's own employees.
      const roster = room.roster(viewer, roomId);
      const now = Date.now();
      const tasks = room.boardTasks(viewer, roomId).map((task) => ({
        code: taskCode(task),
        title: task.title.slice(0, 200),
        status: stateText(task),
        employee: roster.find((employee) => employee.id === task.employeeId)?.name ?? '',
        ...(task.watch ? { minutesInState: Math.max(0, Math.round((now - new Date(task.watch.since).getTime()) / 60_000)), retries: task.watch.attempts } : {}),
      }));
      const [sources, background, schedules] = await Promise.all([
        req.user && roomLookups ? routingDeadline(lookupSources(req.user, roomId)).then((value) => value ?? []) : [],
        req.user ? routingDeadline(backgroundFor(req.user, roomId, roster, text)).then((value) => value ?? []) : [],
        roomScheduling.list ? routingDeadline(roomScheduling.list(tenantId, roomId).catch(() => [])).then((value) => value ?? []) : [],
      ]);
      const ask = (body: string) => roomBrain!.understand({
        // Employees whose computer was removed take no new work.
        tenantId, body, room: roomContext(roomId), roster: roster.filter((employee) => !employee.retired), sources: sources.map(({ id, name, endpoint }) => ({ id, name, endpoint })), tasks, history, background,
        named, schedules, divide, ...(timezone ? { timezone } : {}),
      });
      let decision = await routingDeadline(ask(text), brainDeadlineMs);
      // "你拆分下任务，分配给员工": the person asks Super Agent itself to divide the work. Staying out ("pass" with no one
      // named, "silent") needs a visible clarification, without spending a second model call.
      const stayedOut = (value: typeof decision) => Boolean(value && ('pass' in value || 'silent' in value));
      if (divide && (!decision || stayedOut(decision))) {
        decision = { answer: '待确认分派：这次没能拆出来。请补充各部分的范围，或直接 @ 员工。' };
      }
      // "pass" means "for the employees this message names": with no one named it would reach no one.
      if (!named.length && decision && 'pass' in decision) decision = null;
      if (roomState.current !== room || !room.isAwaitingAnswer(posted.id)) return;
      if (named.length > 1) {
        // Explicit recipients own the message. The model can only propose how to divide it.
        understood = decision && 'team' in decision ? decision : null;
      } else if (decision && 'ask' in decision) {
        // Super Agent looks it up itself through the person's own connection, then answers in the room.
        const source = sources.find((item) => item.id === decision.ask.sourceId);
        try {
          // A source shared with the group is read through the connection of the person who shared it.
          const via = source?.via ?? { userId: req.user!.userId, sourceId: decision.ask.sourceId };
          const asker = via.userId === req.user!.userId ? req.user! : { ...req.user!, userId: via.userId, roles: ['employee' as const], projectScopes: [] };
          const found = await roomLookups!.ask(asker, via.sourceId, decision.ask.question);
          understood = { answer: found.answer.trim()
            ? `${found.answer.trim()}

（来自 ${source?.name ?? 'MCP'}）`
            : `我查了 ${source?.name ?? 'MCP'}，没有找到能回答这个问题的数据。` };
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          const code = (error as { code?: unknown } | null)?.code;
          console.warn(`room lookup failed (${typeof code === 'string' ? code : 'error'}): ${reason}`);
          understood = { answer: `我去 ${source?.name ?? 'MCP'} 查了，但这次没有拿到结果（${reason.slice(0, 120)}）。可以再问一次，或到「企业知识 → 知识来源」检查连接。` };
        }
      } else if (decision && 'schedule' in decision) {
        // Repeating work goes on the calendar, which starts it at each time. In a one-to-one chat Super Agent does
        // not speak: the words go to the employee as they are, and it sets the schedule up with its own tool.
        understood = room.isDirect(roomId) || !roomScheduling.handle ? null
          : { answer: (await roomScheduling.handle({ tenantId, roomId, person: { userId: viewer.userId, roles: viewer.roles }, ask: decision.schedule, ...(timezone ? { timezone } : {}) })).text };
      } else if (decision && 'follow' in decision) {
        // The message adds to a task on the board: that task takes the note and is sent again; no new task.
        const open = roomState.current.taskByNumber(viewer, roomId, decision.follow.task);
        const target = open && roomState.current.mayRetry(viewer, open) ? open : null;
        if (target && decision.follow.note) roomState.current.addNote(target, decision.follow.note);
        const said = target ? await retryAndSay(viewer, roomId, { taskId: target.id }) : null;
        // A task that is finished cannot be sent again, and its old report is not an answer to "还有封面和文案呢，也填好":
        // the person wants more done on it. The same employee goes on from where it stopped, with their words.
        const ended = !said && open && !['assigned', 'running', 'waiting'].includes(open.status)
          && roster.some((employee) => employee.id === open.employeeId && employee.status !== 'paused');
        understood = ended ? {
          employeeId: open!.employeeId, work: text.slice(0, 2000),
          brief: `这是接着 T-${decision.follow.task}「${open!.title.slice(0, 120)}」说的：那件事还没有做到位，在它已经做到的地方继续，不要从头重做。`,
        } : { answer: said
          ? (decision.follow.note ? `已把你的补充加到 T-${decision.follow.task}，没有新建任务。\n${said}` : said)
          : open ? roomState.current.answerTask(open.id, viewer, roomId) ?? `T-${decision.follow.task} 现在不能重试。`
            : `我在看板上没有找到 T-${decision.follow.task}。` };
      } else {
        understood = decision;
      }
      // The model may "assign" a new task whose work is to do an open one (「去完成 T-16」). That would leave T-16
      // open beside a duplicate: Super Agent retries T-16 itself instead.
      const works = understood && 'work' in understood ? [understood.work] : understood && 'team' in understood ? understood.team.map((item) => item.work) : [];
      if (named.length <= 1 && works.length) {
        const codes = [...works.join(' ').matchAll(/(?:^|[^A-Za-z0-9])[Tt]-(\d{1,6})(?!\d)/gu)].map((match) => Number(match[1]));
        const said = codes.length ? await retryAndSay(viewer, roomId, [...new Set(codes)]) : null;
        if (said) understood = { answer: said };
      }
    } catch (error) {
      console.warn(`room brain failed; using fixed rules: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The room in effect now (it may have been reloaded meanwhile) gives the answer, with the same checks as ever.
    if (roomState.current !== room) return;
    // Nothing came of reading it (the model was slow, or only had an answer of its own): words said right after an
    // employee spoke are for that employee, instead of "待确认分派：我还没读懂要交给谁".
    if (!understood && !named.length && !divide && !room.isDirect(roomId)) understood = room.routingToLastSpeaker(text, roomId, viewer, posted.id);
    const answered = room.answerDeferred(posted.id, understood);
    // Work for several employees is several tasks: each goes to its own employee's computer.
    if (answered) for (const task of answered.tasks ?? [answered.task]) await dispatch(task);
  })();
}

/**
 * How long Super Agent's own reading of a message may take. The lookups around it (sources, knowledge, schedules) keep
 * the short deadline: they only add to what it reads. Five seconds for the model itself cut off most answers of a
 * reasoning model, and the person got the fixed "待确认分派" instead of an answer.
 */
const BRAIN_DEADLINE_MS = 45_000;
let brainDeadlineMs = BRAIN_DEADLINE_MS;

async function routingDeadline<T>(promise: Promise<T>, ms = 5_000): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Send a task Super Agent created to the employee's computer, as an @mention would. */
async function dispatchCreated(task: import('./room.js').RoomTask | null, viewer: Viewer, user: import('@superagent/shared').UserContext | undefined, recover = false): Promise<void> {
  // The computer is the employee's administrator-granted binding, not the author's choice: a member's project scopes
  // do not pick it. (A message that names a project outside them was already refused: outsideProject.) Scoping it
  // here found no computer for any member's message, which then waited for Link's next heartbeat: 30 to 90 seconds
  // before the employee even started.
  try {
    const target = user && task && task.tenantId === user.tenantId && task.createdByUserId === viewer.userId
      && roomState.current.roster(viewer, task.roomId).some((employee) => employee.id === task.employeeId && employee.status !== 'paused')
      ? await resolveRoomDispatch(task, null)
      : undefined;
    if (task && target) task.projectId = target.projectId;
    if (task && user && !recover && task.createdByUserId === viewer.userId) await briefWithKnowledge(task);
    await flushRoom();
    if (task && target) {
      await queueRoomDispatch(task, target);
      if (task.waitingReason === '等待派发') {
        task.status = 'assigned';
        task.waitingReason = null;
        await flushRoom();
      }
    }
  } catch (error) {
    if (!task || (task.status !== 'assigned' && task.status !== 'waiting') || task.approval !== 'none') throw error;
    task.status = 'waiting';
    task.waitingReason = '等待派发';
    await flushRoom();
    console.warn('Room dispatch postponed:', error instanceof Error ? error.message : String(error));
  }
}

/** Messages older than this when the server comes back are not answered any more: the moment has passed. */
const AWAITING_MAX_MS = 60 * 60_000;

/**
 * After a restart (a deploy, a crash): the messages Super Agent was still reading are read again and answered, so a
 * person who spoke just before is not left without any answer.
 */
export async function answerAwaiting(now = Date.now()): Promise<number> {
  let answered = 0;
  await forEachTenant(roomState.tenants(), async (tenantId) => {
    const room = roomState.current;
    for (const { message, input } of room.awaitingAnswers()) {
      const said = message.at ? Date.parse(message.at) : NaN;
      if (Number.isFinite(said) && now - said > AWAITING_MAX_MS) { room.answerDeferred(message.id, null); continue; }
      const viewer: Viewer = { userId: input.authorUserId, roles: input.authorRoles ?? [], projectScopes: input.authorProjectScopes ?? [] };
      const user = { tenantId, userId: input.authorUserId, roles: [...(input.authorRoles ?? [])], projectScopes: [...(input.authorProjectScopes ?? [])] };
      answered += 1;
      if (!roomBrain) {
        const result = room.answerDeferred(message.id, null);
        for (const task of result?.tasks ?? [result?.task ?? null]) await dispatchCreated(task, viewer, user);
        continue;
      }
      await answerWithBrain({ viewer, user, tenantId, roomId: message.roomId, posted: message, text: message.body });
    }
    await flushRoom();
  }, (tenantId, error) => console.warn(`room awaiting answers failed for ${tenantId}: ${error instanceof Error ? error.message : String(error)}`));
  return answered;
}

export const roomModule: FastifyPluginAsync = async (app) => {
  app.get('/status', async () => ({ module: 'room', implemented: true }));

  // An employee paused or disconnected in the employee module holds its open tasks before anything is read or done.
  app.addHook('preHandler', async () => {
    if (roomState.current.holdDisconnected().length > 0) await flushRoom();
  });

  app.post('/messages', async (req, reply) => receiveRoomMessage(req, reply));
  app.post<{ Params: { id: string }; Body: { roomId?: string; employeeId?: string } }>('/messages/:id/route', async (req, reply) => {
    const viewer = viewerFrom(req.headers, req.user);
    const { roomId, employeeId } = req.body ?? {};
    if (typeof roomId !== 'string' || typeof employeeId !== 'string') return reply.code(400).send({ error: 'missing_fields' });
    let task;
    try {
      task = roomState.current.correctMessageRouting(roomId, req.params.id, employeeId, viewer);
    } catch (error) {
      const code = error instanceof Error ? error.message : 'forbidden';
      return reply.code(code === 'forbidden' ? 403 : 409).send({ error: code });
    }
    await flushRoom();
    await dispatchCreated(task, viewer, req.user);
    return { task: taskForViewer(task, viewer.userId) };
  });

  registerRoomRoutes(app);
  registerDocumentRoutes(app);
  registerSecretRoutes(app);

  /**
   * Who is looking, and which digital employees they may name (in this group, when one is given). Read from the
   * employee module on every call.
   */
  app.get('/roster', async (req) => {
    const viewer = viewerFrom(req.headers, req.user);
    const roomId = (req.query as { roomId?: string }).roomId;
    return {
      viewer: { userId: viewer.userId, roles: viewer.roles, owner: viewer.roles.includes('owner') || viewer.roles.includes('admin') },
      // In a group, an employee whose computer was removed is gone from the members and the @ list (its history stays);
      // the company-wide list (the console) still names it, to be taken over.
      employees: roomState.current.roster(viewer, roomId || undefined).filter((employee) => !roomId || !employee.retired).map((employee) => ({
        id: employee.id,
        name: employee.name,
        duty: employee.duty ?? '',
        status: employee.status,
        ownerUserId: employee.ownerUserId,
        ...(employee.retired ? { retired: employee.retired } : {}),
      })),
    };
  });

  app.get('/messages', async (req, reply) => {
    const query = req.query as { roomId?: string; after?: string };
    const after = messageCursor(query.after);
    if (after === null) return reply.code(400).send({ error: 'bad_cursor' });
    return { messages: roomState.current.eventsAfter(query.roomId ?? DEFAULT_ROOM_ID, after, viewerFrom(req.headers, req.user)) };
  });

  app.get('/stream', async (req, reply) => {
    const query = req.query as { roomId?: string; after?: string };
    const after = messageCursor(query.after);
    if (after === null) return reply.code(400).send({ error: 'bad_cursor' });
    const messages = roomState.current.eventsAfter(query.roomId ?? DEFAULT_ROOM_ID, after, viewerFrom(req.headers, req.user));
    const payload = messages.map((message) => `id: ${message.seq}\ndata: ${JSON.stringify(message)}\n\n`).join('');
    return reply.type('text/event-stream').send(payload);
  });

  app.get('/tasks', async (req) => {
    const query = req.query as { roomId?: string };
    const viewer = viewerFrom(req.headers, req.user);
    return { tasks: roomState.current.listTasks(viewer, query.roomId || undefined).map((task) => taskForViewer(task, viewer.userId)) };
  });

  app.get('/summary', async (req) => {
    const view = roomState.current.summary(viewerFrom(req.headers, req.user));
    return {
      label: view.label,
      tasks: view.tasks.map((task) => ({ id: task.id, title: task.title, messageId: task.messageId, employeeId: task.employeeId })),
    };
  });

  app.post('/tasks/:id/report', async (req, reply) => {
    const params = req.params as { id: string };
    const body = (req.body ?? {}) as { body?: string; clientMessageId?: string };
    if (!body.body || !body.clientMessageId) return reply.code(400).send({ error: 'missing_fields' });
    try {
      const message = roomState.current.report(params.id, viewerFrom(req.headers, req.user).userId, body.body, body.clientMessageId);
      const next = roomState.current.startAfter(params.id);
      await flushRoom();
      await sendStarted(message.tenantId, next);
      return message;
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  /** Link the execution run that carries this task's external action. The run must exist for this tenant. */
  app.post('/tasks/:id/run', async (req, reply) => {
    const params = req.params as { id: string };
    const body = (req.body ?? {}) as { runId?: string };
    if (typeof body.runId !== 'string' || !body.runId) return reply.code(400).send({ error: 'missing_fields' });
    const viewer = viewerFrom(req.headers, req.user);
    try {
      const task = roomState.current.task(params.id, viewer);
      const { findRun } = await import('./outcome.js');
      const run = findRun(task.tenantId, body.runId);
      // Someone else's run reads as missing: linking it would expose its event and results through this task.
      const owner = viewer.roles.includes('owner') || viewer.roles.includes('admin');
      if (!run || (!owner && run.startedBy !== viewer.userId)) return reply.code(404).send({ error: 'run_not_found' });
      const linked = roomState.current.linkRun(params.id, viewer, body.runId);
      await flushRoom();
      return taskForViewer(linked, viewer.userId);
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  /** Set or revise the acceptance contract. A revision retires the linked run's approvals; it never re-executes. */
  app.post('/tasks/:id/contract', async (req, reply) => {
    const params = req.params as { id: string };
    const body = (req.body ?? {}) as { criteria?: string; clientMessageId?: string };
    if (typeof body.criteria !== 'string' || !body.clientMessageId) return reply.code(400).send({ error: 'missing_fields' });
    try {
      const result = roomState.current.reviseContract(params.id, viewerFrom(req.headers, req.user), body.criteria, body.clientMessageId);
      let retired: string[] = [];
      if (result.revised && result.task.runId) {
        const { retireApprovals } = await import('./outcome.js');
        retired = await retireApprovals(result.task.tenantId, result.task.runId);
      }
      await flushRoom();
      return { message: result.message, task: taskForViewer(result.task, viewerFrom(req.headers, req.user).userId), retiredApprovals: retired };
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  /** The linked run's state, approvals and external attempts, for whoever can see the task. */
  app.get('/tasks/:id/outcome', async (req, reply) => {
    const params = req.params as { id: string };
    try {
      const task = roomState.current.task(params.id, viewerFrom(req.headers, req.user));
      const { outcomeOf } = await import('./outcome.js');
      return { contract: task.contract, outcome: task.runId ? outcomeOf(task.tenantId, task.runId) : null };
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  for (const action of ['cancel', 'review', 'resume'] as const) {
    app.post(`/tasks/:id/${action}`, async (req, reply) => {
      const params = req.params as { id: string };
      const body = (req.body ?? {}) as { clientMessageId?: string };
      if (!body.clientMessageId) return reply.code(400).send({ error: 'missing_fields' });
      try {
        const viewer = viewerFrom(req.headers, req.user);
        // A cancelled task stops on the employee's computer too: otherwise it runs on and what is sent next waits.
        const stopping = action === 'cancel' ? roomState.current.listTasks(viewer).find((task) => task.id === params.id) : undefined;
        const message = roomState.current[action](params.id, viewer, body.clientMessageId);
        // What was waiting for a cancelled step is blocked, and whoever asked decides; a discussion goes on without it.
        const next = action === 'cancel' ? roomState.current.startAfter(params.id) : [];
        await flushRoom();
        await sendStarted(message.tenantId, next);
        if (stopping && stopping.status === 'cancelled') {
          await stopRoomRun(stopping).catch((error: unknown) => console.warn(`room cancel could not stop the run: ${error instanceof Error ? error.message : String(error)}`));
        }
        return message;
      } catch (error) {
        const refused = refusal(error);
        return reply.code(refused.code).send(refused.body);
      }
    });
  }

  /** The group's board as this person may see it: who has what, how far it is, what blocks it, what is next, the result. */
  app.get('/board', async (req, reply) => {
    const { roomId = DEFAULT_ROOM_ID } = req.query as { roomId?: string };
    const viewer = viewerFrom(req.headers, req.user);
    if (!roomState.current.canSee(roomId, viewer)) return reply.code(404).send({ error: 'room_not_found' });
    const objects = await claimStore().objects(req.user?.tenantId ?? currentTenant(), roomId);
    return { now: new Date().toISOString(), tasks: roomState.current.board(viewer, roomId, objects) };
  });

  /** Puts a task behind another one of its group ({ after: taskId }), or lets it start without waiting ({ after: null }). */
  app.post<{ Params: { id: string } }>('/tasks/:id/after', async (req, reply) => {
    const { after } = (req.body ?? {}) as { after?: unknown };
    if (after !== null && (typeof after !== 'string' || !after)) return reply.code(400).send({ error: 'missing_fields' });
    try {
      const viewer = viewerFrom(req.headers, req.user);
      const { task, start } = roomState.current.setAfter(req.params.id, viewer, after);
      // It may be with a computer already, not started: it is taken back there.
      if (roomState.current.waitsFor(task)) await withdrawRoomDispatch(task);
      await flushRoom();
      await sendStarted(task.tenantId, start);
      return { task: taskForViewer(task, viewer.userId) };
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  app.post<{ Params: { id: string }; Body: { clientMessageId?: string } }>('/tasks/:id/start-anyway', async (req, reply) => {
    if (!req.body?.clientMessageId) return reply.code(400).send({ error: 'missing_fields' });
    try {
      const { message, start } = roomState.current.startAnyway(req.params.id, viewerFrom(req.headers, req.user), req.body.clientMessageId);
      await flushRoom();
      await sendStarted(message.tenantId, start);
      return message;
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  /** A person checked an outside action nobody was sure of: it did take effect, the task is done. */
  app.post<{ Params: { id: string }; Body: { clientMessageId?: string } }>('/tasks/:id/took-effect', async (req, reply) => {
    if (!req.body?.clientMessageId) return reply.code(400).send({ error: 'missing_fields' });
    try {
      const message = roomState.current.tookEffect(req.params.id, viewerFrom(req.headers, req.user), req.body.clientMessageId);
      const next = roomState.current.startAfter(req.params.id);
      await flushRoom();
      await sendStarted(message.tenantId, next);
      return message;
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  app.post<{ Params: { id: string } }>('/tasks/:id/verify', async (req, reply) => {
    try {
      const viewer = viewerFrom(req.headers, req.user);
      const current = roomState.current.task(req.params.id, viewer);
      let mismatch = false;
      if (current.runId) {
        const { readbackMismatch } = await import('./outcome.js');
        mismatch = readbackMismatch(current.tenantId, current.runId);
      }
      const task = roomState.current.verifyEvidence(req.params.id, viewer, { readbackMismatch: mismatch });
      await flushRoom();
      return { task: taskForViewer(task, viewer.userId), overview: roomState.current.overview(task.id, viewer) };
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  app.post<{ Params: { id: string } }>('/tasks/:id/ask-input', async (req, reply) => {
    try {
      const task = roomState.current.askInput(req.params.id, viewerFrom(req.headers, req.user));
      await flushRoom();
      return { task: taskForViewer(task, viewerFrom(req.headers, req.user).userId) };
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  app.post<{ Params: { id: string }; Body: { text?: string; clientMessageId?: string } }>('/tasks/:id/supplement', async (req, reply) => {
    const body = req.body ?? {};
    if (typeof body.text !== 'string' || !body.clientMessageId) return reply.code(400).send({ error: 'missing_fields' });
    try {
      const viewer = viewerFrom(req.headers, req.user);
      const result = roomState.current.supplement(req.params.id, viewer, body.text, body.clientMessageId);
      await flushRoom();
      return { ...result, task: taskForViewer(result.task, viewer.userId) };
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  app.post<{ Params: { id: string }; Body: { toolId?: string } }>('/tasks/:id/hold', async (req, reply) => {
    const toolId = req.body?.toolId;
    if (!toolId?.trim()) return reply.code(400).send({ error: 'missing_fields' });
    try {
      const task = roomState.current.holdForPermission(req.params.id, viewerFrom(req.headers, req.user), toolId);
      await flushRoom();
      return { task: taskForViewer(task, viewerFrom(req.headers, req.user).userId) };
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  app.post<{ Params: { id: string }; Body: { clientMessageId?: string } }>('/tasks/:id/release-hold', async (req, reply) => {
    const body = req.body ?? {};
    if (!body.clientMessageId) return reply.code(400).send({ error: 'missing_fields' });
    try {
      const viewer = viewerFrom(req.headers, req.user);
      const current = roomState.current.task(req.params.id, viewer);
      const { toolsState } = await import('../tools/index.js');
      const toolUsable = !!current.hold && toolsState.current.callable(current.employeeId).some((row) => row.toolId === current.hold?.toolId);
      const result = roomState.current.releaseHold(req.params.id, viewer, body.clientMessageId, { toolUsable });
      await flushRoom();
      return { ...result, task: taskForViewer(result.task, viewer.userId) };
    } catch (error) {
      const refused = refusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });
};

/** A group as the page shows it: who is in it and what this person may do with it. */
export function roomView(info: RoomInfo, viewer: Viewer) {
  const room = roomState.current;
  return {
    id: info.id,
    name: info.name,
    purpose: info.purpose,
    isDefault: info.id === DEFAULT_ROOM_ID,
    allEmployees: info.employeeIds === null,
    employees: room.roomEmployees(info.id).map((employee) => ({
      id: employee.id, name: employee.name, status: employee.status, ownerUserId: employee.ownerUserId,
      ...(employee.retired ? { retired: employee.retired } : {}),
    })),
    memberUserIds: room.roomMembers(info.id),
    createdByUserId: info.createdByUserId,
    createdAt: info.createdAt,
    archivedAt: info.archivedAt,
    // The group's folder name on its employees' computers (Link's groups\<folder>).
    folder: info.id === DEFAULT_ROOM_ID ? null : info.folder ?? info.id,
    canManage: room.canManageRoom(info.id, viewer),
    // A one-to-one chat with this digital employee (see CommandRoom.openDirect), or null for a group.
    direct: info.direct ? { employeeId: info.direct.employeeId } : null,
    // For the group list: the newest message this person can see (preview, and its seq for order and unread).
    last: room.lastMessage(info.id, viewer),
  };
}

/**
 * Groups: one conversation per project or line of work, each with its own digital employees, people and Super Agent.
 * Every company has the company room (room-1). Owners and the people who answer for a digital employee start groups.
 */
function registerRoomRoutes(app: import('fastify').FastifyInstance): void {
  const tenantOf = (req: import('fastify').FastifyRequest) => req.user?.tenantId ?? currentTenant();
  const send = (reply: import('fastify').FastifyReply, error: unknown) => {
    const refused = refusal(error);
    return reply.code(refused.code).send(refused.body);
  };

  app.get('/rooms', async (req) => {
    const viewer = viewerFrom(req.headers, req.user);
    const room = roomState.current;
    return { rooms: room.listRooms(viewer).map((info) => roomView(info, viewer)), canCreate: room.canCreateRoom(viewer) };
  });

  /**
   * The digital employees this person can talk to one-to-one (every one in the company, as in the company room), each
   * with their chat when there is one: its id and newest message, for the list down the left of the command room.
   */
  app.get('/direct', async (req) => {
    const viewer = viewerFrom(req.headers, req.user);
    const room = roomState.current;
    const chats = room.directChats(viewer);
    return {
      // An employee whose computer was removed leaves the chat list; its chats are kept, and the employee that took
      // it over carries on in its groups.
      chats: room.roster(viewer).filter((employee) => !employee.retired).map((employee) => {
        const chat = chats.get(employee.id);
        return {
          employee: { id: employee.id, name: employee.name, duty: employee.duty ?? '', status: employee.status, ownerUserId: employee.ownerUserId, ...(employee.retired ? { retired: employee.retired } : {}) },
          roomId: chat?.id ?? null,
          last: chat ? room.lastMessage(chat.id, viewer) : null,
          // The page counts what is newer than it last showed (its own seen mark), as for groups.
          others: chat ? room.othersSeqs(chat.id, viewer) : [],
        };
      }),
      // Chats other people started with a digital employee this person stands for: someone is talking to them.
      incoming: room.incomingChats(viewer).map((chat) => {
        const employee = room.roomEmployees(chat.id)[0];
        return {
          roomId: chat.id,
          fromUserId: chat.createdByUserId,
          employee: employee ? { id: employee.id, name: employee.name, duty: employee.duty ?? '', status: employee.status, ownerUserId: employee.ownerUserId, ...(employee.retired ? { retired: employee.retired } : {}) } : null,
          // What someone said there (Super Agent's notes left out): the notice shows their words.
          last: room.lastMessage(chat.id, viewer, true),
          others: room.othersSeqs(chat.id, viewer),
        };
      }).filter((chat) => chat.employee !== null && !chat.employee.retired),
    };
  });

  /** Opens (the first time: makes) this person's one-to-one chat with a digital employee. */
  app.post('/direct', async (req, reply) => {
    const viewer = viewerFrom(req.headers, req.user);
    try {
      const before = roomState.current.directChats(viewer).has(String((req.body as { employeeId?: unknown } | null)?.employeeId ?? ''));
      const info = roomState.current.openDirect(viewer, (req.body as { employeeId?: unknown } | null)?.employeeId);
      if (!before) await flushRoom();
      return reply.code(before ? 200 : 201).send({ room: roomView(info, viewer) });
    } catch (error) {
      return send(reply, error);
    }
  });

  app.get('/rooms/:id', async (req, reply) => {
    const viewer = viewerFrom(req.headers, req.user);
    const info = roomState.current.roomInfo((req.params as { id: string }).id);
    if (!info || !roomState.current.canSee(info.id, viewer)) return reply.code(404).send({ error: 'room_not_found' });
    return { room: roomView(info, viewer) };
  });

  app.post('/rooms', async (req, reply) => {
    const viewer = viewerFrom(req.headers, req.user);
    try {
      const created = roomState.current.createRoom(viewer, (req.body ?? {}) as import('./room.js').RoomInput, tenantOf(req));
      await flushRoom();
      return reply.code(201).send({ room: roomView(created.room, viewer), message: created.message });
    } catch (error) {
      return send(reply, error);
    }
  });

  app.patch('/rooms/:id', async (req, reply) => {
    const viewer = viewerFrom(req.headers, req.user);
    try {
      const updated = roomState.current.updateRoom(viewer, (req.params as { id: string }).id, (req.body ?? {}) as import('./room.js').RoomInput);
      await flushRoom();
      return { room: roomView(updated, viewer) };
    } catch (error) {
      return send(reply, error);
    }
  });

  /** The workflows in effect for this group (its own, then the company-wide ones), for anyone who can see it. */
  app.get('/rooms/:id/workflows', async (req, reply) => {
    const roomId = (req.params as { id: string }).id;
    if (!roomState.current.canSee(roomId, viewerFrom(req.headers, req.user))) return reply.code(404).send({ error: 'room_not_found' });
    const { publishedWorkflows } = await import('../sop/index.js');
    return { workflows: await publishedWorkflows(tenantOf(req), roomId) };
  });

  /** The group's discussions ("一起讨论"): start one, read them, and decide one that ended with options. */
  app.get('/rooms/:id/topics', async (req, reply) => {
    const viewer = viewerFrom(req.headers, req.user);
    const roomId = (req.params as { id: string }).id;
    if (!roomState.current.canSee(roomId, viewer)) return reply.code(404).send({ error: 'room_not_found' });
    return { topics: roomState.current.listTopics(viewer, roomId) };
  });

  app.post('/rooms/:id/topics', async (req, reply) => {
    const body = (req.body ?? {}) as { question?: unknown; participants?: unknown; summarizer?: unknown; minutes?: unknown; rounds?: unknown; clientMessageId?: unknown };
    if (typeof body.clientMessageId !== 'string' || !body.clientMessageId || typeof body.question !== 'string' || !Array.isArray(body.participants)) return reply.code(400).send({ error: 'missing_fields' });
    try {
      const { topic, start } = roomState.current.startTopic({
        roomId: (req.params as { id: string }).id, tenantId: tenantOf(req), viewer: viewerFrom(req.headers, req.user), question: body.question,
        participants: body.participants.filter((id): id is string => typeof id === 'string'), clientMessageId: body.clientMessageId,
        ...(typeof body.summarizer === 'string' ? { summarizer: body.summarizer } : {}),
        ...(typeof body.minutes === 'number' ? { minutes: body.minutes } : {}), ...(typeof body.rounds === 'number' ? { rounds: body.rounds } : {}),
      });
      await flushRoom();
      await sendStarted(tenantOf(req), start);
      return reply.code(201).send({ topic });
    } catch (error) {
      return send(reply, error);
    }
  });

  app.post('/rooms/:id/topics/:topicId/decide', async (req, reply) => {
    const { id, topicId } = req.params as { id: string; topicId: string };
    const { text } = (req.body ?? {}) as { text?: unknown };
    try {
      const topic = roomState.current.decideTopic(viewerFrom(req.headers, req.user), id, topicId, typeof text === 'string' ? text : '');
      await flushRoom();
      return { topic };
    } catch (error) {
      return send(reply, error);
    }
  });

  /** The group's timeline: milestones by date and the tasks this person can see, with when each started and finished. */
  app.get('/rooms/:id/timeline', async (req, reply) => {
    try {
      return roomState.current.timeline(viewerFrom(req.headers, req.user), (req.params as { id: string }).id);
    } catch (error) {
      return send(reply, error);
    }
  });

  app.post('/rooms/:id/milestones', async (req, reply) => {
    try {
      const result = roomState.current.addMilestone(viewerFrom(req.headers, req.user), (req.params as { id: string }).id, (req.body ?? {}) as { title?: unknown; due?: unknown }, tenantOf(req));
      await flushRoom();
      return reply.code(201).send(result);
    } catch (error) {
      return send(reply, error);
    }
  });

  app.patch('/rooms/:id/milestones/:milestoneId', async (req, reply) => {
    const params = req.params as { id: string; milestoneId: string };
    try {
      const milestone = roomState.current.updateMilestone(viewerFrom(req.headers, req.user), params.id, params.milestoneId, (req.body ?? {}) as { title?: unknown; due?: unknown; done?: unknown });
      await flushRoom();
      return { milestone };
    } catch (error) {
      return send(reply, error);
    }
  });

  app.delete('/rooms/:id/milestones/:milestoneId', async (req, reply) => {
    const params = req.params as { id: string; milestoneId: string };
    try {
      roomState.current.removeMilestone(viewerFrom(req.headers, req.user), params.id, params.milestoneId);
      await flushRoom();
      return { removed: params.milestoneId };
    } catch (error) {
      return send(reply, error);
    }
  });

  /**
   * MCP sources shared with the group, and this person's own sources they could share (signed-in people only: the
   * sources are their live connections).
   */
  app.get('/rooms/:id/mcp', async (req, reply) => {
    const viewer = viewerFrom(req.headers, req.user);
    const roomId = (req.params as { id: string }).id;
    if (!roomState.current.canSee(roomId, viewer)) return reply.code(404).send({ error: 'room_not_found' });
    const mine = req.user && roomLookups ? await roomLookups.sources(req.user).catch(() => []) : [];
    return {
      shared: roomState.current.mcpSharesOf(roomId).map((share) => ({ ...share, mine: share.ownerUserId === viewer.userId })),
      mine: mine.map(({ id, name }) => ({ id, name })),
    };
  });

  app.post('/rooms/:id/mcp', async (req, reply) => {
    const viewer = viewerFrom(req.headers, req.user);
    const roomId = (req.params as { id: string }).id;
    const { sourceId } = (req.body ?? {}) as { sourceId?: unknown };
    if (typeof sourceId !== 'string' || !sourceId) return reply.code(400).send({ error: 'missing_fields' });
    // Only a source that is this person's own live connection can be shared.
    const mine = req.user && roomLookups ? await roomLookups.sources(req.user).catch(() => []) : [];
    const source = mine.find((item) => item.id === sourceId);
    if (!source) return reply.code(404).send({ error: 'source_not_found' });
    try {
      const share = roomState.current.shareMcp(viewer, roomId, { sourceId: source.id, name: source.name });
      await flushRoom();
      return reply.code(201).send({ share });
    } catch (error) {
      return send(reply, error);
    }
  });

  app.delete('/rooms/:id/mcp/:ownerUserId/:sourceId', async (req, reply) => {
    const params = req.params as { id: string; ownerUserId: string; sourceId: string };
    try {
      roomState.current.unshareMcp(viewerFrom(req.headers, req.user), params.id, params.ownerUserId, params.sourceId);
      await flushRoom();
      return { removed: true };
    } catch (error) {
      return send(reply, error);
    }
  });

  app.post('/rooms/:id/archive', async (req, reply) => {
    const viewer = viewerFrom(req.headers, req.user);
    try {
      const archived = roomState.current.archiveRoom(viewer, (req.params as { id: string }).id);
      await flushRoom();
      return { room: roomView(archived, viewer) };
    } catch (error) {
      return send(reply, error);
    }
  });
}

/** What the page shows for one document. The bytes come from /documents/:id/content. */
export function documentView(doc: RoomDocument) {
  return {
    id: doc.id, roomId: doc.roomId, name: doc.name, mimeType: doc.mimeType, size: doc.size, sha256: doc.sha256,
    uploaderKind: doc.uploaderKind, uploadedBy: doc.uploadedBy, uploaderName: doc.uploaderName, taskId: doc.taskId,
    messageId: doc.messageId, createdAt: doc.createdAt,
  };
}

export function attachmentOf(doc: RoomDocument): MessageAttachment {
  return { id: doc.id, name: doc.name, size: doc.size, mimeType: doc.mimeType };
}

/** A file an employee uploaded while working a task: it appears in the conversation as the employee's message. */
export async function shareWorkerFile(task: import('./room.js').RoomTask, doc: RoomDocument): Promise<void> {
  const message = roomState.current.fileFromWorker(task, attachmentOf(doc), `worker-file:${doc.id}`);
  await documentStore().attach(doc.tenantId, [doc.id], message.id);
  doc.messageId = message.id;
  await flushRoom();
}

function documentRefusal(error: unknown): { code: number; body: { error: string } } {
  if (error instanceof DocumentError) return { code: error.status, body: { error: error.code } };
  throw error;
}

/** Room documents for people: list, upload, read as text, download, delete. Only people who can see the room. */
function registerDocumentRoutes(app: import('fastify').FastifyInstance): void {
  const tenantOf = (req: import('fastify').FastifyRequest) => req.user?.tenantId ?? currentTenant();
  const roomOf = (value: unknown) => (typeof value === 'string' && /^[\w-]{1,64}$/.test(value) ? value : DEFAULT_ROOM_ID);

  app.get('/documents', async (req, reply) => {
    const roomId = roomOf((req.query as { roomId?: string }).roomId);
    if (!roomState.current.canSee(roomId, viewerFrom(req.headers, req.user))) {
      // Every company has the company room and its page asks for the room's files: someone not in it sees none (not an
      // error the page shows). Any other room someone is not in reads as missing.
      if (roomId === DEFAULT_ROOM_ID) return { documents: [], maxBytes: MAX_DOCUMENT_BYTES };
      return reply.code(404).send({ error: 'room_not_found' });
    }
    // The room's files are the ones shared in the conversation; an upload not sent yet is only in its author's composer.
    const viewer = viewerFrom(req.headers, req.user);
    const files = (await documentStore().list(tenantOf(req), roomId)).filter((doc) => doc.messageId !== null && roomState.current.canSeeDocument(doc, viewer));
    return { documents: files.map(documentView), maxBytes: MAX_DOCUMENT_BYTES };
  });

  app.post('/documents', { bodyLimit: Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4 + 64 * 1024 }, async (req, reply) => {
    const body = (req.body ?? {}) as { roomId?: unknown; name?: unknown; mimeType?: unknown; base64?: unknown };
    const roomId = roomOf(body.roomId);
    const viewer = viewerFrom(req.headers, req.user);
    if (!roomState.current.canSee(roomId, viewer)) return reply.code(404).send({ error: 'room_not_found' });
    try {
      const doc = await saveDocument({
        tenantId: tenantOf(req), roomId, name: body.name, mimeType: body.mimeType, base64: body.base64,
        uploaderKind: 'user', uploadedBy: viewer.userId, uploaderName: viewer.userId,
      });
      return reply.code(201).send({ document: documentView(doc) });
    } catch (error) {
      const refused = documentRefusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  /** The document if this person may see its room; otherwise it reads as missing. */
  async function visible(req: import('fastify').FastifyRequest): Promise<RoomDocument> {
    const doc = await findDocument(tenantOf(req), null, (req.params as { id?: string }).id);
    if (!roomState.current.canSeeDocument(doc, viewerFrom(req.headers, req.user))) throw new DocumentError('document_not_found', 404);
    return doc;
  }

  app.get('/documents/:id', async (req, reply) => {
    try { return { document: documentView(await visible(req)) }; } catch (error) {
      const refused = documentRefusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  app.get('/documents/:id/text', async (req, reply) => {
    try {
      const doc = await visible(req);
      const offset = Number((req.query as { offset?: string }).offset ?? 0);
      return { document: documentView(doc), ...readPage(doc, await documentBytes(doc), Number.isFinite(offset) ? offset : 0) };
    } catch (error) {
      const refused = documentRefusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  app.get('/documents/:id/content', async (req, reply) => {
    try {
      const doc = await visible(req);
      const bytes = await documentBytes(doc);
      const inline = (req.query as { inline?: string }).inline === '1' && /^(image\/(png|jpeg|gif|webp)|application\/pdf)$/.test(doc.mimeType);
      return reply
        .header('content-type', doc.mimeType)
        .header('content-disposition', attachmentHeader(doc.name, inline))
        .header('x-content-type-options', 'nosniff')
        .header('cache-control', 'private, no-store')
        .send(bytes);
    } catch (error) {
      const refused = documentRefusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });

  /** The person who uploaded it, or an owner. A document an employee shared is removed by an owner. */
  app.delete('/documents/:id', async (req, reply) => {
    try {
      const doc = await visible(req);
      const viewer = viewerFrom(req.headers, req.user);
      const owner = viewer.roles.includes('owner') || viewer.roles.includes('admin');
      if (!owner && !(doc.uploaderKind === 'user' && doc.uploadedBy === viewer.userId)) return reply.code(403).send({ error: 'forbidden' });
      await documentStore().remove(doc.tenantId, doc.id);
      return { removed: doc.id };
    } catch (error) {
      const refused = documentRefusal(error);
      return reply.code(refused.code).send(refused.body);
    }
  });
}

const SECRET_KIND_ZH: Record<SecretKind, string> = { login: '账号密码', password: '密码', token: '密钥（Token）', code: '验证码', other: '内容' };

/** The card's conversation line when an employee asks. Never the value. */
function secretAskBody(secret: RoomSecret): string {
  const what = secret.kind === 'login' ? '账号和密码' : SECRET_KIND_ZH[secret.kind];
  return `🔒 需要你提供${what}：${secret.label}${secret.note ? `（${secret.note}）` : ''}。请在下面的密文框里填写，内容加密保存，只有我在执行任务时能用，对话里不会显示。`;
}

/** Sealed credentials in the room (secrets.ts): list the cards one may see, fill in an employee's request, take one back. */
function registerSecretRoutes(app: import('fastify').FastifyInstance): void {
  const tenantOf = (req: import('fastify').FastifyRequest) => req.user?.tenantId ?? currentTenant();
  const managerOf = (viewer: Viewer) => viewer.roles.includes('owner') || viewer.roles.includes('admin');
  const sees = (secret: RoomSecret, viewer: Viewer) => secret.messageId !== null && roomState.current.canSeeMessageId(secret.roomId, secret.messageId, viewer);
  /** Who answers for the work: a manager, whoever gave the task, or the person responsible for the employee. */
  const answersFor = (secret: RoomSecret, viewer: Viewer) => managerOf(viewer)
    || roomState.current.employeeOwnerId(secret.employeeId) === viewer.userId
    || (secret.taskId !== null && roomState.current.taskById(secret.taskId)?.createdByUserId === viewer.userId);
  const view = (secret: RoomSecret, viewer: Viewer, now: number) => {
    const status = secretStatus(secret, now);
    return personView(secret, now, {
      provide: status === 'requested' && answersFor(secret, viewer),
      revoke: (status === 'provided' || status === 'requested') && (secret.providedBy === viewer.userId || answersFor(secret, viewer)),
    });
  };
  /** The card if this person may see it; otherwise it reads as missing. */
  const visible = async (req: import('fastify').FastifyRequest) => {
    const id = (req.params as { id?: string }).id ?? '';
    const secret = /^[\w-]{1,64}$/.test(id) ? await secretStore().get(tenantOf(req), id) : null;
    return secret && sees(secret, viewerFrom(req.headers, req.user)) ? secret : null;
  };

  app.get('/secrets', async (req, reply) => {
    const roomId = (req.query as { roomId?: string }).roomId ?? DEFAULT_ROOM_ID;
    const viewer = viewerFrom(req.headers, req.user);
    if (!/^[\w-]{1,64}$/.test(roomId) || !roomState.current.canSee(roomId, viewer)) {
      return roomId === DEFAULT_ROOM_ID ? { secrets: [] } : reply.code(404).send({ error: 'room_not_found' });
    }
    const now = Date.now();
    const secrets = (await secretStore().listRoom(tenantOf(req), roomId)).filter((secret) => sees(secret, viewer));
    return { secrets: secrets.map((secret) => view(secret, viewer, now)) };
  });

  /** Filling in what an employee asked for. The first answer counts. */
  app.post('/secrets/:id/provide', async (req, reply) => {
    const secret = await visible(req);
    if (!secret) return reply.code(404).send({ error: 'secret_not_found' });
    const viewer = viewerFrom(req.headers, req.user);
    const now = Date.now();
    if (!answersFor(secret, viewer)) return reply.code(403).send({ error: 'forbidden' });
    if (secretStatus(secret, now) !== 'requested') return reply.code(409).send({ error: 'not_open', secret: view(secret, viewer, now) });
    const body = (req.body ?? {}) as { username?: unknown; value?: unknown };
    const value = cleanValue(body.value, secret.kind);
    if (!value) return reply.code(400).send({ error: 'bad_value' });
    const username = body.username === undefined || body.username === '' ? null : cleanUsername(body.username);
    if (body.username !== undefined && body.username !== '' && !username) return reply.code(400).send({ error: 'bad_username' });
    if (secret.kind === 'login' && !username) return reply.code(400).send({ error: 'missing_username' });
    const sealed = await seal(secret, { value, ...(username ? { username } : {}) }, viewer.userId, now);
    return { secret: view(sealed, viewer, now) };
  });

  /** Taking a credential back (or closing a request nobody will answer): the employee can no longer read it. */
  app.post('/secrets/:id/revoke', async (req, reply) => {
    const secret = await visible(req);
    if (!secret) return reply.code(404).send({ error: 'secret_not_found' });
    const viewer = viewerFrom(req.headers, req.user);
    const now = Date.now();
    if (!view(secret, viewer, now).canRevoke) return reply.code(403).send({ error: 'forbidden' });
    return { secret: view(await revoke(secret), viewer, now) };
  });
}

export class WorkerSecretError extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

export const SECRET_WAIT_MAX_MS = 25_000;

/**
 * The employee working `task` on its Link computer: list the credentials given to it, ask for one (a sealed card in
 * the room), wait until a person fills it in, and read one back to use. Only ever this task's own employee's.
 */
export async function workerSecretAction(
  task: import('./room.js').RoomTask,
  action: 'secret-list' | 'secret-request' | 'secret-wait' | 'secret-value',
  body: { secretId?: unknown; label?: unknown; kind?: unknown; note?: unknown; waitMs?: unknown },
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Record<string, unknown>> {
  const store = secretStore();
  const own = async () => {
    const id = typeof body.secretId === 'string' && /^[\w-]{1,64}$/.test(body.secretId) ? body.secretId : '';
    const secret = id ? await store.get(task.tenantId, id) : null;
    if (!secret || secret.employeeId !== task.employeeId) throw new WorkerSecretError('secret_not_found', 404);
    return secret;
  };
  if (action === 'secret-list') {
    const now = Date.now();
    const usable = (await store.listEmployee(task.tenantId, task.employeeId)).filter((secret) => {
      const status = secretStatus(secret, now);
      return status === 'provided' || status === 'requested';
    });
    return { secrets: usable.map((secret) => employeeView(secret, now)) };
  }
  if (action === 'secret-request') {
    const label = cleanLabel(body.label);
    if (!label) throw new WorkerSecretError('bad_label', 400);
    const kind = isKind(body.kind) ? body.kind : 'other';
    const now = Date.now();
    if (await countOpenRequests(task.tenantId, task.employeeId, now) >= MAX_OPEN_REQUESTS) throw new WorkerSecretError('too_many_requests', 429);
    let secret = newSecret({ tenantId: task.tenantId, roomId: task.roomId, employeeId: task.employeeId, taskId: task.id, label, kind, note: cleanNote(body.note), requestedBy: 'employee' }, now);
    await store.create(secret);
    const message = roomState.current.secretNote({
      roomId: task.roomId, tenantId: task.tenantId, authorUserId: task.assigneeUserId, body: secretAskBody(secret),
      clientMessageId: `worker-secret:${secret.id}`, taskIds: [task.id],
    });
    secret = { ...secret, messageId: message.id };
    await store.update(secret);
    await flushRoom();
    return { secret: employeeView(secret, now) };
  }
  if (action === 'secret-wait') {
    const waitMs = typeof body.waitMs === 'number' && Number.isFinite(body.waitMs) ? Math.min(Math.max(0, body.waitMs), SECRET_WAIT_MAX_MS) : SECRET_WAIT_MAX_MS;
    const start = Date.now();
    for (;;) {
      const secret = await own();
      const now = Date.now();
      if (secretStatus(secret, now) !== 'requested' || now - start >= waitMs) return { secret: employeeView(secret, now) };
      await sleep(Math.min(1_000, waitMs - (now - start)));
    }
  }
  const secret = await own();
  const value = await unseal(secret, Date.now());
  if (!value) throw new WorkerSecretError(secretStatus(secret, Date.now()) === 'requested' ? 'not_provided' : 'secret_unavailable', 409);
  return { value: value.value, ...(value.username ? { username: value.username } : {}) };
}
