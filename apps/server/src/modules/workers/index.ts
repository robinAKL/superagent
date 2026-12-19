import { isLinkAgent } from '@superagent/shared';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { enterTenant } from '../../tenancy.js';
import { createHash } from 'node:crypto';
import { documentView, flushRoom, roomState, shareWorkerFile, taskKnowledgeRead, taskKnowledgeSearch, workerSecretAction, WorkerSecretError } from '../room/index.js';
import { claimStore, objectKey } from '../room/claims.js';
import { redactFor } from '../room/secrets.js';
import { documentBytes, documentStore, DocumentError, findDocument, MAX_DOCUMENT_BYTES, readPage, saveDocument } from '../room/documents.js';
import { DEFAULT_ROOM_ID, taskCode, type RoomTask } from '../room/room.js';
import { readScheduleAsk, roomScheduling } from '../room/scheduling.js';
import { ownEmployees, takeOverHooks } from './own-employee.js';
import { employeesState } from '../employees/index.js';
import { runtimeState } from '../runtime/index.js';
import { claimTask, deadLetterTask, heartbeatTask, releaseTask, succeedTask, type Queryable } from '../runtime/pg-queue.js';
import { PgRunEventStore, PgWorkerRegistry, type WorkersDb } from './pg-registry.js';
import { markLinkBusy, markLinkPresence, resetLinkPresence } from './presence.js';
import { cleanRunEvent, MemoryRunEventStore, refusalOf, RUN_EVENTS_BATCH, RUN_EVENTS_SHOWN, type RunEvent, type RunEventStore } from './run-events.js';
import { tenantKey, workerKey, workSignal } from './signal.js';
import { roomRunId, roomTaskOfRun } from './room-run.js';
import { MemoryApprovalStore, PgApprovalStore, registerApprovalAdminRoutes, registerApprovalLinkRoutes, type ApprovalDeps, type ApprovalStore } from './approvals.js';
import { capped, MemoryPolicyCapStore, PgPolicyCapStore, withinCap, type PolicyCapStore } from './policy-cap.js';
import {
  authenticateWorker,
  cleanCapabilities,
  cleanPolicy,
  PERMISSION_MODES,
  type PermissionMode,
  type ToolRule,
  EVENTS_PAGE,
  MemoryWorkerRegistry,
  WORKER_EVENT_KINDS,
  BROWSER_MODES,
  type BrowserMode,
  type WorkerEventKind,
  registerWorker,
  toView,
  WORKER_KINDS,
  workerMayRun,
  workerStatus,
  MODEL_NAME,
  MODEL_REFUSED,
  type WorkerKind,
  type WorkerRecord,
  type McpServerInfo,
  type WorkerRegistry,
} from './registry.js';
import {
  allowPair,
  denyPair,
  formatUserCode,
  MemoryPairStore,
  PgPairStore,
  pollPair,
  publicPairView,
  startPair,
  type PairStore,
} from './pairing.js';

export * from './registry.js';
export { PgWorkerRegistry } from './pg-registry.js';
export { startPgListener, workSignal } from './signal.js';

/** Under common proxy idle timeouts (Container Apps ingress, corporate proxies), so a held poll is not cut mid-wait. */
export const LONG_POLL_MAX_MS = 25_000;
const POLL_STEP_MS = 1_000;
const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Rescan period while LISTEN is up: notifications do the waking, this only catches a missed one. */
const NOTIFIED_SCAN_MS = 5_000;

export const workersState: {
  registry: WorkerRegistry;
  /** What Link tells admins about each run and each error on a computer (run-events.ts). */
  runEvents: RunEventStore;
  approvals: ApprovalStore;
  /** The company's limit on employees' permission modes (P4). */
  caps: PolicyCapStore;
  pairs: PairStore;
  db: Queryable | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  pollStepMs: number;
  notifiedScanMs: number;
} = {
  registry: memoryRegistry(),
  runEvents: new MemoryRunEventStore(),
  approvals: new MemoryApprovalStore(),
  caps: new MemoryPolicyCapStore(),
  pairs: new MemoryPairStore(),
  db: null,
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  pollStepMs: POLL_STEP_MS,
  notifiedScanMs: NOTIFIED_SCAN_MS,
};

/** In memory there is no trigger, so the registry signals event appends itself. */
function memoryRegistry(): MemoryWorkerRegistry {
  return new MemoryWorkerRegistry((event) => workSignal.notify(workerKey(event.workerId)));
}

export function bindWorkersDb(db: WorkersDb | null): void {
  workersState.db = db;
  workersState.registry = db ? new PgWorkerRegistry(db) : memoryRegistry();
  workersState.runEvents = db ? new PgRunEventStore(db) : new MemoryRunEventStore();
  workersState.approvals = db ? new PgApprovalStore(db) : new MemoryApprovalStore();
  workersState.caps = db ? new PgPolicyCapStore(db) : new MemoryPolicyCapStore();
  workersState.pairs = db ? new PgPairStore(db) : new MemoryPairStore();
}

export function resetWorkers(): void {
  workersState.registry = memoryRegistry();
  workersState.runEvents = new MemoryRunEventStore();
  workersState.approvals = new MemoryApprovalStore();
  workersState.caps = new MemoryPolicyCapStore();
  workersState.pairs = new MemoryPairStore();
  workersState.db = null;
  workersState.now = () => Date.now();
  workersState.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  workersState.pollStepMs = POLL_STEP_MS;
  workersState.notifiedScanMs = NOTIFIED_SCAN_MS;
  workSignal.listening = false;
  resetLinkPresence(Date.now());
}

/**
 * Change one employee's authorisation on one computer: its mode, one tool rule (null removes it), or whether full mode
 * still asks before mail. The whole permissions map is written back, so other employees' settings are kept.
 */
export async function updatePermission(tenantId: string, workerId: string, employeeId: string,
  change: { mode?: PermissionMode; tool?: string; rule?: ToolRule | null; askEmail?: boolean; model?: string | null }): Promise<WorkerRecord | null> {
  const device = await workersState.registry.get(tenantId, workerId);
  if (!device || device.revokedAt !== null) return null;
  const all = { ...(device.capabilities.permissions ?? {}) };
  const current = all[employeeId] ?? { mode: (await workersState.caps.get(tenantId)).maxMode };
  const rules = { ...(current.rules ?? {}) };
  if (change.tool) {
    if (change.rule) rules[change.tool] = change.rule;
    else delete rules[change.tool];
  }
  const model = change.model === undefined ? current.model : change.model ?? undefined;
  const next = cleanPolicy({ mode: change.mode ?? current.mode, rules, askEmail: change.askEmail ?? current.askEmail, seen: current.seen, ...(model ? { model } : {}) });
  if (!next) return null;
  all[employeeId] = next;
  return workersState.registry.patchCapabilities(tenantId, workerId, { permissions: all });
}

/** Approval routes read state through these, so tests can swap the clock and store like the rest of the module. */
const approvalDeps: ApprovalDeps = {
  store: () => workersState.approvals,
  now: () => workersState.now(),
  // A manager decides for every computer; anyone else for the computers they paired (their own employees' work).
  computersOf: async (user) => {
    if (user.roles.includes('owner') || user.roles.includes('admin')) return 'all';
    return new Set((await workersState.registry.list(user.tenantId)).filter((device) => device.createdBy === user.userId).map((device) => device.id));
  },
  // Always-allow: the tool is allowed from now on for the employee whose task asked, on the computer that asked.
  remember: async (tenantId, record) => {
    if (!record.roomTaskId || record.tool.startsWith('codex.')) return;
    const task = roomState.current.listTasks({ userId: 'system', roles: ['owner'], projectScopes: [] }).find((item) => item.id === record.roomTaskId);
    if (task?.employeeId) await updatePermission(tenantId, record.workerId, task.employeeId, { tool: record.tool, rule: 'allow' });
  },
  sleep: (ms) => workersState.sleep(ms),
  stepMs: () => (workSignal.listening ? workersState.notifiedScanMs : workersState.pollStepMs),
};

/**
 * Where a room task goes: one administrator-granted binding of its employee. The task's own project comes first, but
 * a computer that is connected now beats one that is not: an employee bound on an old pairing (offline for days) and
 * on the computer that is running Link must not have its work sent to the old one again and again. With several
 * bindings and none of them clearly the one, nothing is chosen (the room says to fix the binding).
 */
export async function resolveRoomDispatch(task: RoomTask, projectScopes: readonly string[] | null) {
  // A task that comes after another in the same request is not sent until that one is finished.
  if (task.approval !== 'none' || !['assigned', 'waiting'].includes(task.status) || task.hold || roomState.current.waitsFor(task)) return;
  const workerList = await workersState.registry.list(task.tenantId);
  const now = workersState.now();
  const targets = workerList.flatMap(worker => {
    if (worker.revokedAt !== null) return [];
    const projects = new Set(worker.capabilities.roomAssignments?.filter(assignment =>
      assignment.employeeId === task.employeeId &&
      (!worker.capabilities.projects || worker.capabilities.projects.some(project => project.id === assignment.projectId)) &&
      (!projectScopes || projectScopes.includes(assignment.projectId)) &&
      workerMayRun(worker, assignment),
    ).map(assignment => assignment.projectId));
    const online = workerStatus(worker, now) !== 'offline';
    return [...projects].map(projectId => ({ workerId: worker.id, projectId, online }));
  });
  const pick = (list: typeof targets) => (list.length === 1 ? { workerId: list[0]!.workerId, projectId: list[0]!.projectId } : undefined);
  const own = task.projectId ? targets.filter(target => target.projectId === task.projectId) : targets;
  const live = targets.filter(target => target.online);
  return pick(own.filter(target => target.online))
    // The task's project is on a computer that is not connected: the employee's one connected binding takes it.
    ?? (own.length <= 1 ? pick(live) : undefined)
    ?? pick(own)
    ?? (task.projectId ? undefined : pick(targets));
}

/**
 * Sends every open, undispatched room task of this employee to its now-bound computer. A task already dispatched
 * keeps its device: appendEvent refuses a second dispatch for the same room task.
 */
const lastRedispatch = new Map<string, number>();
const lastMcpLogin = new Map<string, number>();

/**
 * An MCP server on a computer that stops or starts working is said once in the command room: when it needs signing
 * in (tasks that use it cannot run) and when it is back. At most once a day per server and state.
 */
export async function announceMcpChanges(device: WorkerRecord, before: McpServerInfo[] | undefined, after: McpServerInfo[] | undefined, now: number): Promise<void> {
  if (!after || device.kind !== 'link') return;
  const employees = new Set((device.capabilities.roomAssignments ?? []).map((binding) => binding.employeeId));
  if (!employees.size) return;
  const day = new Date(now).toISOString().slice(0, 10);
  let said = false;
  for (const server of after) {
    const was = before?.find((item) => item.name === server.name)?.status;
    if (server.status === was) continue;
    const body = server.status === 'needs_auth'
      ? `${device.name} 上的 ${server.name} 需要重新登录，用到它的任务现在做不了。点指挥室上方提示里的「在电脑上打开登录」，按提示完成登录即可。`
      : server.status === 'connected' && was === 'needs_auth' ? `${device.name} 上的 ${server.name} 已重新连上。` : null;
    if (!body) continue;
    roomState.current.announce({
      roomId: DEFAULT_ROOM_ID, tenantId: device.tenantId, body, kind: server.status === 'connected' ? 'reply' : 'nudge',
      clientMessageId: `mcp:${device.id}:${server.name}:${server.status}:${day}`, mentions: [...employees],
    });
    said = true;
  }
  if (said) await flushRoom();
}

/**
 * Before an employee starts: one write decides that this task, and no other, is the work of that message for that
 * employee. A task the same message made a second time (delivered twice, or read by the old and the new server during
 * a deploy) does not get it: it is withdrawn and points at the one that has it.
 */
async function ownsDelivery(task: RoomTask): Promise<boolean> {
  const { granted, holder } = await claimStore().claim({
    tenantId: task.tenantId, roomId: task.roomId, key: roomState.current.deliveryKeyOf(task), taskId: task.id, employeeId: task.employeeId,
  });
  if (granted) return true;
  roomState.current.markDuplicate(task, holder);
  await flushRoom();
  return false;
}

/**
 * Sends what may start now (the next steps, the next turns of a discussion) to their computers, all at once, and stops
 * turns a discussion no longer waits for. One computer that cannot be reached does not hold up the others.
 */
export async function sendStarted(tenantId: string, start: readonly RoomTask[]): Promise<void> {
  const failed = (error: unknown) => console.warn(`room next step was not sent: ${error instanceof Error ? error.message : String(error)}`);
  for (const task of roomState.current.takeOverdueTurns()) await stopRoomRun(task).catch(failed);
  for (const employeeId of new Set(start.map((task) => task.employeeId))) {
    if (employeeId) await dispatchWaitingRoomTasks(tenantId, employeeId).catch(failed);
  }
}

/** Takes a task back from the computer it was sent to (it now waits for another one). It goes out later as a new run. */
export async function withdrawRoomDispatch(task: RoomTask): Promise<void> {
  await stopRoomRun(task);
  await workersState.registry.releaseRoomDispatch(task.tenantId, task.id);
  task.watch = { state: '', since: new Date(workersState.now()).toISOString(), attempts: 0, nudges: 0, lastNudgeAt: null, ...task.watch, sends: sendNumber(task) + 1 };
}

export async function dispatchWaitingRoomTasks(tenantId: string, employeeId: string): Promise<number> {
  let sent = 0;
  for (const task of roomState.current.dispatchableTasks(tenantId, employeeId)) {
    const target = await resolveRoomDispatch(task, null);
    if (!target) continue;
    task.projectId = target.projectId;
    await flushRoom();
    if (!(await ownsDelivery(task))) continue;
    if (await workersState.registry.appendEvent(task.tenantId, target.workerId, 'wake', {
      roomTaskId: roomRunId(task.id, sendNumber(task)), projectId: target.projectId, prompt: roomState.current.dispatchPrompt(task), attempt: sendNumber(task),
      chat: task.roomId,
      ...groupOf(task),
      ...saidOf(task, sendNumber(task)),
    }, 'super-agent', workersState.now(), task.id)) sent++;
  }
  return sent;
}

/**
 * The group a task is in, for Link: it runs a group's tasks in that group's own folder (under its workspace root),
 * named once when the group was made. The company room's tasks run in the employee's own project folder.
 */
function groupOf(task: RoomTask): { room?: { id: string; name: string; folder: string } } {
  if (task.roomId === DEFAULT_ROOM_ID) return {};
  const info = roomState.current.roomInfo(task.roomId);
  // A one-to-one chat has no folder of its own: its tasks run where the company room's do.
  if (info?.direct) return {};
  return info ? { room: { id: info.id, name: info.name, folder: info.folder ?? info.id } } : {};
}

/**
 * Who said it, where, and in what words. An employee that is in the middle of a task and waiting for this same person
 * (to confirm on their phone, to scan a code) is given what they say next in that conversation at once, instead of
 * finding it as another task after the wait has run out. A task sent again is not something newly said: it carries
 * none, so it always runs as the task it is.
 */
function saidOf(task: RoomTask, attempt: number): { said?: { roomId: string; userId: string; text: string } } {
  if (attempt > 0) return {};
  return { said: { roomId: task.roomId, userId: task.createdByUserId, text: task.title.slice(0, 2_000) } };
}

/** The wake number Link compares: how many times the task has been sent again (0 for the first send). */
const sendNumber = (task: RoomTask) => task.watch?.sends ?? task.watch?.attempts ?? 0;

export async function queueRoomDispatch(task: RoomTask, target: { workerId: string; projectId: string }, attempt = sendNumber(task)): Promise<void> {
  if (!(await ownsDelivery(task))) return;
  await workersState.registry.appendEvent(task.tenantId, target.workerId, 'wake', {
    roomTaskId: roomRunId(task.id, attempt),
    projectId: target.projectId,
    prompt: roomState.current.dispatchPrompt(task),
    attempt,
    chat: task.roomId,
    ...groupOf(task),
    ...saidOf(task, attempt),
  }, 'super-agent', workersState.now(), task.id);
}

/**
 * Tells the employee's computer to stop the run it has for this task (the one sent last): the task was cancelled, or
 * it is being sent again with something the person added. Without this the computer works the old run to its end and
 * everything sent after it waits behind it: the employee seems not to react. Returns how many computers were told.
 */
export async function stopRoomRun(task: RoomTask): Promise<number> {
  const runId = roomRunId(task.id, sendNumber(task));
  let told = 0;
  for (const worker of await workersState.registry.list(task.tenantId)) {
    if (worker.revokedAt !== null || !worker.capabilities.roomAssignments?.some((binding) => binding.employeeId === task.employeeId)) continue;
    if (await workersState.registry.appendEvent(task.tenantId, worker.id, 'cancel', { roomTaskId: runId }, 'super-agent', workersState.now())) told++;
  }
  return told;
}

/**
 * Super Agent sends a task it is resuming or retrying to the employee's computer again: the same task id, with a
 * higher attempt number so Link runs it once more instead of treating it as already done. False when no single
 * bound computer can take it (it then stays assigned, and the heartbeat re-dispatch picks it up later).
 */
export async function retryRoomDispatch(task: RoomTask): Promise<boolean> {
  // A person may retry a task that still shows "running" (its computer went quiet, T-296): it is sent like any
  // assigned task. Its old run's late updates are then refused as run_replaced.
  const sendable: RoomTask = task.status === 'running' ? { ...task, status: 'assigned' } : task;
  // A task made under a binding that has since been replaced still names the old project: the employee's one
  // current binding is where it works now.
  const target = await resolveRoomDispatch(sendable, null) ?? (task.projectId ? await resolveRoomDispatch({ ...sendable, projectId: null }, null) : undefined);
  if (!target) return false;
  task.projectId = target.projectId;
  // The run this replaces stops first, so the computer starts the new one now instead of after the old one ends.
  await stopRoomRun(task);
  await workersState.registry.releaseRoomDispatch(task.tenantId, task.id);
  await queueRoomDispatch(task, target, sendNumber(task) + 1);
  return true;
}

/** What an employee's call on the shared board may be refused with. */
const BOARD_ERRORS: Record<string, number> = {
  task_not_found: 404, room_not_found: 404, run_replaced: 409, task_closed: 409, already_done: 409, in_discussion: 409, too_many_topics: 409,
  missing_object: 400, missing_progress: 400, bad_state: 400, invalid_topic: 400, employee_not_found: 400,
};

const isManager = (roles: readonly string[]) => roles.includes('owner') || roles.includes('admin');
/** Self-service routes let any signed-in member act on their own computer; everything else stays admin/owner. */
const SELF = { config: { selfService: true } } as const;

/**
 * Mounted under the signed-in /api/v1/workers prefix. Admin/owner by default. Employees install Link themselves,
 * so pairing, listing, binding and revoking are self-service, limited to computers the member paired.
 */
export const workersModule: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', async (req, reply) => {
    if (!req.user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    if (isManager(req.user.roles) || req.routeOptions.config.selfService === true) return;
    return reply.code(403).send({ error: 'forbidden' });
  });
  const mayManage = (user: { userId: string; roles: readonly string[] }, device: WorkerRecord) =>
    isManager(user.roles) || device.createdBy === user.userId;

  app.get('/pair/:userCode', SELF, async (req, reply) => {
    const tenantId = req.user?.tenantId;
    if (!tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { userCode } = req.params as { userCode: string };
    const session = await workersState.pairs.byUserCode(userCode);
    if (!session) return reply.code(404).send({ error: 'not_found' });
    return publicPairView(session, workersState.now());
  });

  app.post('/pair/:userCode/allow', SELF, async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { userCode } = req.params as { userCode: string };
    const result = await allowPair(workersState.pairs, workersState.registry, userCode, { tenantId: user.tenantId, userId: user.userId }, workersState.now());
    if (result === 'missing') return reply.code(404).send({ error: 'not_found' });
    if (result === 'expired') return reply.code(410).send({ error: 'expired' });
    if (result === 'taken') return reply.code(409).send({ error: 'taken' });
    const now = workersState.now();
    const worker = result.workerId ? await workersState.registry.get(user.tenantId, result.workerId) : null;
    return { pair: publicPairView(result, now), worker: worker ? toView(worker, now) : null };
  });

  app.post('/pair/:userCode/deny', SELF, async (req, reply) => {
    if (!req.user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { userCode } = req.params as { userCode: string };
    const result = await denyPair(workersState.pairs, userCode, workersState.now());
    if (result === 'missing') return reply.code(404).send({ error: 'not_found' });
    if (result === 'expired') return reply.code(410).send({ error: 'expired' });
    if (result === 'taken') return reply.code(409).send({ error: 'taken' });
    return publicPairView(result, workersState.now());
  });

  app.post('/', async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    if (workersState.db && !UUID_RE.test(user.tenantId)) return reply.code(400).send({ error: 'tenant_not_uuid' });
    const body = (req.body ?? {}) as { name?: unknown; kind?: unknown; capabilities?: unknown };
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 120) return reply.code(400).send({ error: 'bad_name' });
    if (!WORKER_KINDS.includes(body.kind as WorkerKind)) return reply.code(400).send({ error: 'bad_kind' });
    const now = workersState.now();
    const { worker, token } = await registerWorker(
      workersState.registry,
      { tenantId: user.tenantId, name, kind: body.kind as WorkerKind, capabilities: cleanCapabilities(body.capabilities), createdBy: user.userId },
      now,
    );
    // The token is shown once. It is not stored and cannot be read back.
    return reply.code(201).send({ worker: toView(worker, now), token });
  });

  app.get('/', SELF, async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const now = workersState.now();
    // A removed computer is gone from the list; its history stays with its record and its employees.
    const workers = (await workersState.registry.list(user.tenantId)).filter(worker => mayManage(user, worker) && !worker.capabilities.removed);
    return { workers: workers.map((w) => toView(w, now)) };
  });

  /**
   * The last runs and errors Link reported from this computer, newest first, for the admin page. Members see those of
   * the computers they paired.
   */
  app.get('/:id/run-events', SELF, async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    if (workersState.db && !UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const device = await workersState.registry.get(user.tenantId, id);
    if (!device || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    const events = await workersState.runEvents.recent(user.tenantId, id, RUN_EVENTS_SHOWN);
    // Each run named as people know its task: its number in its group (T-3) and the group, not the company-wide id.
    const room = roomState.of(user.tenantId);
    const tasks = new Map(room.listTasks({ userId: 'system', roles: ['owner'], projectScopes: [] }).map((task) => [task.id, task]));
    const taskOf = (runId: string | null) => {
      const task = runId ? tasks.get(roomTaskOfRun(runId)) : undefined;
      if (!task) return null;
      const info = room.roomInfo(task.roomId);
      return { code: taskCode(task), roomId: task.roomId, room: task.roomId === DEFAULT_ROOM_ID || info?.direct ? null : info?.name ?? null };
    };
    return { events: events.map(({ id: eventId, receivedAt, event }) => ({ id: eventId, receivedAt, ...event, task: taskOf(event.runId) })) };
  });

  /**
   * "在电脑上打开登录": an MCP server on this computer needs signing in again. Link opens the sign-in window there, for
   * the person at the computer to finish (accounts and passwords are theirs alone). The command room watches the
   * status come back through the heartbeat.
   */
  app.post('/:id/mcp-login', SELF, async (req, reply) => {
    const user = req.user!;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const device = await workersState.registry.get(user.tenantId, id);
    if (!device || device.revokedAt !== null || device.kind !== 'link' || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    const server = (req.body as { server?: unknown } | undefined)?.server;
    const known = (device.capabilities.mcpServers ?? []).find((item) => item.name === server);
    if (typeof server !== 'string' || !known) return reply.code(400).send({ error: 'unknown_server', message: '这台电脑上没有这个连接。' });
    if (known.status === 'connected') return { opened: false, connected: true };
    const key = `${id}:${server}`;
    if ((lastMcpLogin.get(key) ?? 0) > workersState.now() - 60_000) return { opened: true, again: false };
    lastMcpLogin.set(key, workersState.now());
    await workersState.registry.appendEvent(user.tenantId, id, 'mcp_login', { server }, user.userId, workersState.now());
    return { opened: true };
  });

  /**
   * "安装" / "登录" / "连接到项目" for a local client (Claude Code, Codex, Cursor, Copilot, Gemini, Qwen) on this computer: Link opens its local clients
   * window there at that step, for the person at the computer. Sign-ins and passwords are theirs; nothing is typed
   * for them. The page follows the client's state through the heartbeat.
   */
  app.post('/:id/client-setup', SELF, async (req, reply) => {
    const user = req.user!;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const device = await workersState.registry.get(user.tenantId, id);
    if (!device || device.revokedAt !== null || device.kind !== 'link' || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    const { agent, action } = (req.body ?? {}) as { agent?: unknown; action?: unknown };
    if (!isLinkAgent(agent) || (action !== 'install' && action !== 'login' && action !== 'connect')) {
      return reply.code(400).send({ error: 'invalid_input' });
    }
    const key = `${id}:${agent}`;
    if ((lastMcpLogin.get(key) ?? 0) > workersState.now() - 30_000) return { opened: true, again: false };
    lastMcpLogin.set(key, workersState.now());
    await workersState.registry.appendEvent(user.tenantId, id, 'client_setup', { agent, action }, user.userId, workersState.now());
    return { opened: true };
  });

  /**
   * Open the employees' browser on that computer, visibly, so the person there signs in to a website the employees
   * use (Google, a supplier portal). The background browser keeps those logins.
   */
  app.post('/:id/browser-sign-in', SELF, async (req, reply) => {
    const user = req.user!;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const device = await workersState.registry.get(user.tenantId, id);
    if (!device || device.revokedAt !== null || device.kind !== 'link' || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    const { url } = (req.body ?? {}) as { url?: unknown };
    let page: string | undefined;
    if (url !== undefined && url !== '') {
      try { page = new URL(String(url)).href; } catch { return reply.code(400).send({ error: 'invalid_url' }); }
      if (!/^https?:$/.test(new URL(page).protocol)) return reply.code(400).send({ error: 'invalid_url' });
    }
    const key = `${id}:browser`;
    if ((lastMcpLogin.get(key) ?? 0) > workersState.now() - 30_000) return { opened: true, again: false };
    lastMcpLogin.set(key, workersState.now());
    await workersState.registry.appendEvent(user.tenantId, id, 'browser_sign_in', page ? { url: page } : {}, user.userId, workersState.now());
    return { opened: true };
  });

  /** The same switch from the web page: whether the employees' browser shows a window on that computer. */
  app.post('/:id/browser-mode', SELF, async (req, reply) => {
    const user = req.user!;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const device = await workersState.registry.get(user.tenantId, id);
    if (!device || device.revokedAt !== null || device.kind !== 'link' || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    const { mode } = (req.body ?? {}) as { mode?: unknown };
    if (!BROWSER_MODES.includes(mode as BrowserMode)) return reply.code(400).send({ error: 'invalid_mode' });
    await workersState.registry.patchCapabilities(user.tenantId, id, { browser: mode as BrowserMode });
    return { browser: mode };
  });

  /** Address an instruction to one worker. It is delivered on the worker's next poll, however long it was away. */
  app.post('/:id/events', async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const body = (req.body ?? {}) as { kind?: unknown; payload?: unknown };
    if (!WORKER_EVENT_KINDS.includes(body.kind as WorkerEventKind)) return reply.code(400).send({ error: 'bad_kind' });
    const payload = body.payload === undefined ? {} : body.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || JSON.stringify(payload).length > 16_384) {
      return reply.code(400).send({ error: 'bad_payload' });
    }
    if (body.kind === 'wake' && Object.hasOwn(payload, 'roomTaskId')) {
      return reply.code(400).send({ error: 'reserved_room_dispatch' });
    }
    const event = await workersState.registry.appendEvent(user.tenantId, id, body.kind as WorkerEventKind, payload as Record<string, unknown>, user.userId, workersState.now());
    if (!event) return reply.code(404).send({ error: 'not_found' });
    return reply.code(201).send({ event });
  });

  app.patch('/:id', async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const body = (req.body ?? {}) as { allowEmployees?: unknown; allowProjects?: unknown; roomAssignments?: unknown };
    const patch = cleanCapabilities({ allowEmployees: body.allowEmployees, allowProjects: body.allowProjects, roomAssignments: body.roomAssignments });
    const worker = await workersState.registry.patchCapabilities(user.tenantId, id, patch);
    if (!worker) return reply.code(404).send({ error: 'not_found' });
    return { worker: toView(worker, workersState.now()) };
  });

  app.post('/:id/room-binding', SELF, async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    const { employeeId, projectId, remove } = (req.body ?? {}) as { employeeId?: unknown; projectId?: unknown; remove?: boolean };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    if (typeof employeeId !== 'string' || !employeeId || employeeId.length > 128
      || typeof projectId !== 'string' || !projectId || projectId.length > 128) return reply.code(400).send({ error: 'invalid_binding' });
    const registry = workersState.registry;
    const device = await registry.get(user.tenantId, id);
    if (!device || device.kind !== 'link' || device.revokedAt !== null || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    const pair = { employeeId, projectId };
    if (remove !== true) {
      // A member binds only digital employees they own; an admin/owner may bind any of the team.
      // Everyone works with every employee in the room, but only its owner runs it on their computer.
      const roster = roomState.current.roster({ userId: user.userId, roles: user.roles, projectScopes: user.projectScopes })
        .filter((employee) => isManager(user.roles) || employee.ownerUserId === user.userId);
      if (!roster.some(employee => employee.id === employeeId) || !device.capabilities.projects?.some(project => project.id === projectId)
        || !workerMayRun(device, pair)) return reply.code(409).send({ error: 'binding_unavailable' });
      if (workersState.db) {
        const confirmed = await workersState.db.query(`SELECT 1 FROM knowledge_tenants k
          CROSS JOIN LATERAL jsonb_each(k.doc->'organization'->'employees') e
          WHERE k.tenant_id = $1 AND e.value->>'employeeId' = $2 LIMIT 1`, [user.tenantId, employeeId]);
        if (!confirmed.rows.length) return reply.code(409).send({ error: 'binding_unavailable' });
      }
    }
    // The uniqueness and limit checks and the write happen together, so concurrent binds cannot lose one another
    // or bind one employee twice.
    const outcome = await registry.bindRoom(user.tenantId, id, { ...pair, remove: remove === true });
    if (!outcome.ok) return reply.code(outcome.error === 'not_found' ? 404 : 409).send({ error: outcome.error });
    const updated = outcome.worker;
    // Work asked for before this employee had a computer would otherwise wait forever: dispatch happens on post.
    if (remove !== true) {
      // A computer that is online right now makes the employee reachable at once, not at its next heartbeat.
      if (workerStatus(updated, workersState.now()) !== 'offline') markLinkPresence([employeeId], workersState.now());
      await dispatchWaitingRoomTasks(user.tenantId, employeeId);
    }
    return { worker: toView(updated, workersState.now()) };
  });

  /**
   * A digital employee is born on a computer: the member who paired this Link creates one (name and duty), answers
   * for it, and it is bound to one of the project folders Link reports. From then on it can be @named and given work.
   */
  app.post('/:id/employees', SELF, async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    const { name, duty, projectId, takeOver } = (req.body ?? {}) as { name?: unknown; duty?: unknown; projectId?: unknown; takeOver?: unknown };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const registry = workersState.registry;
    const device = await registry.get(user.tenantId, id);
    // Only on a computer this person paired themselves: the employee works there, as theirs.
    if (!device || device.kind !== 'link' || device.revokedAt !== null || device.createdBy !== user.userId) return reply.code(404).send({ error: 'not_found' });
    const projects = device.capabilities.projects ?? [];
    const project = typeof projectId === 'string' && projectId ? projects.find((item) => item.id === projectId) : projects.length === 1 ? projects[0] : undefined;
    if (!project) return reply.code(409).send({ error: projects.length ? 'choose_project' : 'no_project' });
    if (!ownEmployees.create) return reply.code(503).send({ error: 'employees_unavailable' });
    let created;
    try {
      created = await ownEmployees.create(user, { name, duty, takeOver });
    } catch (error) {
      const code = (error as { code?: unknown }).code, status = (error as { statusCode?: unknown }).statusCode;
      return reply.code(typeof status === 'number' ? status : 500).send({ error: typeof code === 'string' ? code : 'create_failed', message: error instanceof Error ? error.message : '' });
    }
    const pair = { employeeId: created.employeeId, projectId: project.id };
    // A computer limited to some employees takes this one too: its owner just created it here.
    if (device.capabilities.allowEmployees?.length) {
      await registry.patchCapabilities(user.tenantId, id, cleanCapabilities({ allowEmployees: [...device.capabilities.allowEmployees, created.employeeId] }));
    }
    const outcome = await registry.bindRoom(user.tenantId, id, { ...pair, remove: false });
    // The retired employees it takes over: their groups, schedules, unfinished tasks, mail accounts and credentials.
    const moved: Record<string, number> = {};
    for (const from of created.takenOver ?? []) {
      for (const [what, hook] of takeOverHooks) {
        try {
          for (const [key, count] of Object.entries(await hook(user.tenantId, from, created.employeeId, user.userId))) moved[key] = (moved[key] ?? 0) + count;
        } catch (error) {
          req.log.warn({ err: error, what }, 'take over failed');
        }
      }
    }
    if (created.takenOver?.length) await dispatchWaitingRoomTasks(user.tenantId, created.employeeId);
    if (!outcome.ok) return reply.code(201).send({ employee: created, bound: false, error: outcome.error, moved });
    if (workerStatus(outcome.worker, workersState.now()) !== 'offline') markLinkPresence([created.employeeId], workersState.now());
    return reply.code(201).send({ employee: created, bound: true, worker: toView(outcome.worker, workersState.now()), moved });
  });

  /**
   * A digital employee gets another name, from the member who answers for it or a manager. People @mention it by the
   * new name at once; its tasks, its binding to a computer and its history are untouched (they go by its id).
   */
  app.put('/employees/:employeeId/name', SELF, async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { employeeId } = req.params as { employeeId: string };
    const { name } = (req.body ?? {}) as { name?: unknown };
    if (!employeeId || employeeId.length > 128) return reply.code(404).send({ error: 'not_found' });
    try {
      if (ownEmployees.rename) return { employee: await ownEmployees.rename(user, employeeId, name) };
    } catch (error) {
      const code = (error as { code?: unknown }).code, status = (error as { statusCode?: unknown }).statusCode;
      // Not in the organization record: it may be one a manager added straight to the registry (below).
      if (code !== 'not_found') {
        return reply.code(typeof status === 'number' ? status : 500).send({ error: typeof code === 'string' ? code : 'rename_failed', message: error instanceof Error ? error.message : '' });
      }
    }
    const registry = employeesState.current;
    if (!registry.has(employeeId)) return reply.code(404).send({ error: 'not_found' });
    const next = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
    if (!next || next.length > 40 || /[@\x00-\x1f]/.test(next)) return reply.code(400).send({ error: 'invalid_input' });
    if (!isManager(user.roles) && registry.get(employeeId).owner !== user.userId) return reply.code(403).send({ error: 'forbidden' });
    if (registry.list().some((other) => other.id !== employeeId && other.name.trim().toLowerCase() === next.toLowerCase())) {
      return reply.code(409).send({ error: 'name_taken' });
    }
    registry.rename(employeeId, next);
    return { employee: { employeeId, name: next } };
  });

  /** An employee's authorisation on this computer: mode (strict | standard | full), a tool rule, or mail in full mode. */
  app.post('/:id/permissions', SELF, async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { employeeId?: unknown; mode?: unknown; tool?: unknown; rule?: unknown; askEmail?: unknown; model?: unknown };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    if (typeof body.employeeId !== 'string' || !body.employeeId || body.employeeId.length > 128) return reply.code(400).send({ error: 'invalid_employee' });
    if (body.mode !== undefined && !PERMISSION_MODES.includes(body.mode as PermissionMode)) return reply.code(400).send({ error: 'invalid_mode' });
    if (body.tool !== undefined && (typeof body.tool !== 'string' || !/^[A-Za-z0-9_.:*-]{1,128}$/.test(body.tool))) return reply.code(400).send({ error: 'invalid_tool' });
    if (body.rule !== undefined && body.rule !== null && body.rule !== 'allow' && body.rule !== 'ask' && body.rule !== 'deny') return reply.code(400).send({ error: 'invalid_rule' });
    if (body.askEmail !== undefined && typeof body.askEmail !== 'boolean') return reply.code(400).send({ error: 'invalid_ask_email' });
    // A model name, or null / "" for the client's own default.
    if (body.model !== undefined && body.model !== null && body.model !== '' && (typeof body.model !== 'string' || !MODEL_NAME.test(body.model.trim()))) return reply.code(400).send({ error: 'invalid_model' });
    const device = await workersState.registry.get(user.tenantId, id);
    if (!device || device.kind !== 'link' || device.revokedAt !== null || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    if (!device.capabilities.roomAssignments?.some((binding) => binding.employeeId === body.employeeId)) return reply.code(409).send({ error: 'not_bound_here' });
    // Above the company's limit is refused, for everyone: managers raise the limit itself.
    const cap = (await workersState.caps.get(user.tenantId)).maxMode;
    if (body.mode !== undefined && !withinCap(body.mode as PermissionMode, cap)) return reply.code(409).send({ error: 'above_company_limit', maxMode: cap });
    const updated = await updatePermission(user.tenantId, id, body.employeeId, {
      ...(body.mode !== undefined ? { mode: body.mode as PermissionMode } : {}),
      ...(typeof body.tool === 'string' ? { tool: body.tool, rule: (body.rule ?? null) as ToolRule | null } : {}),
      ...(typeof body.askEmail === 'boolean' ? { askEmail: body.askEmail } : {}),
      ...(body.model !== undefined ? { model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null } : {}),
    });
    if (!updated) return reply.code(404).send({ error: 'not_found' });
    return { worker: toView(updated, workersState.now()) };
  });

  /** The company's limit on employees' permission modes: anyone reads it (their console shows it); managers set it. */
  app.get('/policy', SELF, async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    return { policy: await workersState.caps.get(user.tenantId), canSet: isManager(user.roles) };
  });

  app.put('/policy', async (req, reply) => {
    const user = req.user!;
    const { maxMode } = (req.body ?? {}) as { maxMode?: unknown };
    if (!PERMISSION_MODES.includes(maxMode as PermissionMode)) return reply.code(400).send({ error: 'invalid_mode' });
    return { policy: await workersState.caps.set(user.tenantId, maxMode as PermissionMode, user.userId, new Date(workersState.now()).toISOString()) };
  });

  app.post('/:id/revoke', SELF, async (req, reply) => {
    const user = req.user;
    const tenantId = user?.tenantId;
    if (!user || !tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const device = await workersState.registry.get(tenantId, id);
    if (!device || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    if (!(await workersState.registry.revoke(tenantId, id, workersState.now()))) return reply.code(404).send({ error: 'not_found' });
    workSignal.notify(workerKey(id));
    return { id, status: 'revoked' };
  });

  /**
   * Moves a digital employee to another client and folder on the same computer (Codex instead of Claude Code, …).
   * Its tasks, groups, permissions and history stay; work still open goes to the new client.
   */
  app.post('/:id/employees/:employeeId/client', SELF, async (req, reply) => {
    const user = req.user;
    if (!user?.tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { id, employeeId } = req.params as { id: string; employeeId: string };
    const { projectId } = (req.body ?? {}) as { projectId?: unknown };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    if (typeof projectId !== 'string' || !projectId || projectId.length > 128) return reply.code(400).send({ error: 'invalid_binding' });
    const registry = workersState.registry;
    const device = await registry.get(user.tenantId, id);
    if (!device || device.kind !== 'link' || device.revokedAt !== null || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    const current = (device.capabilities.roomAssignments ?? []).filter((binding) => binding.employeeId === employeeId);
    if (!current.length) return reply.code(404).send({ error: 'not_bound_here' });
    if (current.some((binding) => binding.projectId === projectId)) return { ok: true, unchanged: true };
    const answers = roomState.current.roster({ userId: user.userId, roles: user.roles, projectScopes: user.projectScopes })
      .some((employee) => employee.id === employeeId && (isManager(user.roles) || employee.ownerUserId === user.userId));
    if (!answers || !device.capabilities.projects?.some((project) => project.id === projectId)
      || !workerMayRun(device, { employeeId, projectId })) return reply.code(409).send({ error: 'binding_unavailable' });
    for (const binding of current) await registry.bindRoom(user.tenantId, id, { ...binding, remove: true });
    const outcome = await registry.bindRoom(user.tenantId, id, { employeeId, projectId, remove: false });
    if (!outcome.ok) {
      // Put it back where it was rather than leave it on no client.
      for (const binding of current) await registry.bindRoom(user.tenantId, id, { ...binding, remove: false });
      return reply.code(409).send({ error: outcome.error });
    }
    // Open work was meant for the old folder: it goes to the new client.
    roomState.current.moveProject(employeeId, projectId);
    await flushRoom();
    workSignal.notify(workerKey(id));
    await dispatchWaitingRoomTasks(user.tenantId, employeeId);
    return { ok: true, worker: toView(outcome.worker, workersState.now()) };
  });

  /**
   * Removes a computer from the console: it is disconnected and no longer listed. The digital employees that worked
   * only on it are marked retired (no new work, history kept). Nothing moves until someone creates a new employee and
   * chooses to take them over.
   */
  app.post('/:id/remove', SELF, async (req, reply) => {
    const user = req.user;
    const tenantId = user?.tenantId;
    if (!user || !tenantId) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const registry = workersState.registry;
    const device = await registry.get(tenantId, id);
    if (!device || device.capabilities.removed || !mayManage(user, device)) return reply.code(404).send({ error: 'not_found' });
    if (!(await registry.remove(tenantId, id, workersState.now()))) return reply.code(404).send({ error: 'not_found' });
    workSignal.notify(workerKey(id));
    const others = (await registry.list(tenantId)).filter((worker) => worker.id !== id && worker.revokedAt === null);
    const bound = [...new Set((device.capabilities.roomAssignments ?? []).map((binding) => binding.employeeId))];
    // One also bound on another live computer keeps working there.
    const orphaned = bound.filter((employeeId) => !others.some((worker) => worker.capabilities.roomAssignments?.some((binding) => binding.employeeId === employeeId)));
    let retired: string[] = [];
    try {
      // The client each worked with there, so the employee that takes it over can start on the same one.
      const clients: Record<string, string> = {};
      for (const binding of device.capabilities.roomAssignments ?? []) {
        const agent = device.capabilities.projects?.find((project) => project.id === binding.projectId)?.agent;
        if (agent && !clients[binding.employeeId]) clients[binding.employeeId] = agent;
      }
      retired = (await ownEmployees.retire?.(user, orphaned, device.name, clients)) ?? [];
    } catch (error) {
      req.log.warn({ err: error }, 'retiring employees failed');
    }
    return { id, removed: true, retired };
  });

  registerApprovalAdminRoutes(app, approvalDeps);
};

/** The room's part of a takeover: groups and unfinished tasks (see CommandRoom.takeOver). */
takeOverHooks.set('room', async (_tenantId, from, to, ownerUserId) => {
  const moved = roomState.current.takeOver(from, to, ownerUserId);
  if (moved.groups || moved.tasks) await flushRoom();
  return moved;
});

declare module 'fastify' {
  interface FastifyContextConfig {
    /** workersModule: open to any signed-in member, who may act only on computers they paired. */
    selfService?: boolean;
  }
  interface FastifyRequest {
    worker?: WorkerRecord;
  }
}

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
}

/**
 * The claim attempt the caller holds (T-02 fencing). Required on every task route: a late call from an earlier
 * attempt of the same worker must not renew or report the current one.
 */
function leaseAttempt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647 ? value : null;
}

/** The in-process queue does not fence by attempt itself; check it here so both stores behave the same. */
function memoryAttemptMatches(taskId: string, attempt: number): boolean {
  return runtimeState.queue.get(taskId)?.attempt === attempt;
}

async function claimFor(worker: WorkerRecord, now: number) {
  const kinds = worker.capabilities.kinds ?? [];
  if (!kinds.length) return null; // no granted kinds: nothing to claim, but the poll still keeps it present
  const matches = (task: { employeeId?: string | null; projectId?: string | null }) => workerMayRun(worker, task);
  if (runtimeState.db) {
    const employees = worker.capabilities.allowEmployees;
    const projects = worker.capabilities.allowProjects;
    const scope = employees?.length || projects?.length ? { employees, projects } : undefined;
    return claimTask(runtimeState.db, worker.id, LEASE_MS, MAX_ATTEMPTS, worker.tenantId, kinds, scope);
  }
  return runtimeState.queue.claim(worker.id, now, kinds, worker.tenantId, (task) => matches(task));
}

/**
 * Worker side: the outbound-only channel a hosted replica or a SuperAgent Link uses.
 * Mounted outside user sign-in; every route needs a worker bearer token. The lease owner is always the
 * worker's own id from the token, never a value in the body, so one worker cannot report for another.
 */
/** Unauthenticated device-code pairing. Mounted next to worker-link, before the bearer hook. */
export const workerPairModule: FastifyPluginAsync = async (app) => {
  app.post('/pair/start', async (req, reply) => {
    const session = await startPair(workersState.pairs, (req.body ?? {}) as { hostname?: unknown; agents?: unknown }, workersState.now());
    return reply.code(201).send({
      deviceCode: session.deviceCode,
      userCode: formatUserCode(session.userCode),
      expiresAt: session.expiresAt,
      verifyPath: `/#connect?code=${encodeURIComponent(formatUserCode(session.userCode))}`,
    });
  });

  app.post('/pair/poll', async (req, reply) => {
    const deviceCode = typeof (req.body as { deviceCode?: unknown } | undefined)?.deviceCode === 'string'
      ? (req.body as { deviceCode: string }).deviceCode
      : '';
    if (!deviceCode) return reply.code(400).send({ error: 'bad_device_code' });
    return pollPair(workersState.pairs, deviceCode, workersState.now());
  });
};

export const workerLinkModule: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', async (req, reply) => {
    const worker = await authenticateWorker(workersState.registry, bearer(req));
    if (!worker) return reply.code(401).send({ error: 'bad_worker_token' });
    req.worker = worker;
    // A computer acts only inside the company it was paired with.
    enterTenant(worker.tenantId);
  });

  registerApprovalLinkRoutes(app, approvalDeps);

  /** The policy for each project this computer runs, read by Link at the start of every task. */
  app.post('/permissions', async (req) => {
    const worker = req.worker!;
    const fresh = await workersState.registry.get(worker.tenantId, worker.id);
    const cap = (await workersState.caps.get(worker.tenantId)).maxMode;
    const policies: Record<string, unknown> = {};
    const modes: Record<string, PermissionMode> = {};
    for (const binding of fresh?.capabilities.roomAssignments ?? []) {
      // Nobody chose a mode for it: it may do what the company allows (only money is held back, by the company's rules).
      const chosen = fresh?.capabilities.permissions?.[binding.employeeId] ?? { mode: cap };
      // A limit lowered after someone chose more takes effect at once: Link runs with the lower of the two.
      const policy = { ...chosen, mode: capped(chosen.mode, cap) };
      policies[binding.projectId] = policy;
      modes[binding.employeeId] = policy.mode;
    }
    return { policies, modes, browser: fresh?.capabilities.browser ?? 'visible' };
  });

  /**
   * Whose account this computer is paired with, for the tray to show ("账号：张三"): the person who allowed the
   * pairing, their email and company, and this computer's name. Without the company directory (local dev) the user id.
   */
  app.post('/account', async (req) => {
    const worker = req.worker!;
    const { tenancyState } = await import('../tenancy/index.js');
    const account = tenancyState.service ? await tenancyState.service.account(worker.tenantId, worker.createdBy).catch(() => null) : null;
    return {
      userId: worker.createdBy,
      name: account?.name ?? worker.createdBy,
      email: account?.email ?? null,
      company: account?.company ?? null,
      computer: worker.name,
    };
  });

  /**
   * "注销": the person at the computer unpairs it from the tray. The token stops working at once, the same as removing
   * the computer on the web page; Link then forgets it and can pair again, with this account or another.
   */
  app.post('/unpair', async (req, reply) => {
    const worker = req.worker!;
    if (!(await workersState.registry.revoke(worker.tenantId, worker.id, workersState.now()))) return reply.code(404).send({ error: 'not_found' });
    workSignal.notify(workerKey(worker.id));
    return { id: worker.id, status: 'revoked' };
  });

  /** The tray's switch for the employees' browser on this computer: a window to watch, or the background only. */
  app.post('/browser-mode', async (req, reply) => {
    const worker = req.worker!;
    const { mode } = (req.body ?? {}) as { mode?: unknown };
    if (!BROWSER_MODES.includes(mode as BrowserMode)) return reply.code(400).send({ error: 'invalid_mode' });
    await workersState.registry.patchCapabilities(worker.tenantId, worker.id, { browser: mode as BrowserMode });
    return { browser: mode };
  });

  /** Tool names the agent asked about during a task, so the tool list can show them with a switch each. */
  app.post('/permissions/seen', async (req, reply) => {
    const worker = req.worker!;
    const { projectId, tools } = (req.body ?? {}) as { projectId?: unknown; tools?: unknown };
    if (typeof projectId !== 'string' || !Array.isArray(tools)) return reply.code(400).send({ error: 'invalid_seen' });
    const fresh = await workersState.registry.get(worker.tenantId, worker.id);
    const binding = fresh?.capabilities.roomAssignments?.find((item) => item.projectId === projectId);
    if (!fresh || !binding) return reply.code(404).send({ error: 'not_bound_here' });
    const all = { ...(fresh.capabilities.permissions ?? {}) };
    // Remembering which tools it asked about must not pin a mode nobody chose: the default stays the company's limit.
    const current = all[binding.employeeId] ?? { mode: (await workersState.caps.get(worker.tenantId)).maxMode };
    const named = tools.filter((tool): tool is string => typeof tool === 'string').slice(0, 100);
    const next = cleanPolicy({ ...current, seen: [...(current.seen ?? []).filter((tool) => !named.includes(tool)), ...named] });
    if (next) {
      all[binding.employeeId] = next;
      await workersState.registry.patchCapabilities(worker.tenantId, worker.id, { permissions: all });
    }
    return { ok: true };
  });

  /** The tray's one-click switch: the same mode for every employee bound to this computer. */
  app.post('/permissions/mode', async (req, reply) => {
    const worker = req.worker!;
    const { mode } = (req.body ?? {}) as { mode?: unknown };
    if (!PERMISSION_MODES.includes(mode as PermissionMode)) return reply.code(400).send({ error: 'invalid_mode' });
    const cap = (await workersState.caps.get(worker.tenantId)).maxMode;
    if (!withinCap(mode as PermissionMode, cap)) return reply.code(409).send({ error: 'above_company_limit', maxMode: cap });
    const fresh = await workersState.registry.get(worker.tenantId, worker.id);
    for (const employeeId of new Set((fresh?.capabilities.roomAssignments ?? []).map((binding) => binding.employeeId))) {
      await updatePermission(worker.tenantId, worker.id, employeeId, { mode: mode as PermissionMode });
    }
    return { mode };
  });

  app.post('/heartbeat', async (req, reply) => {
    const body = (req.body ?? {}) as { busy?: unknown; waitingAuthReason?: unknown; capabilities?: unknown; groupProtocol?: unknown };
    const now = workersState.now();
    const input = {
      ...(typeof body.busy === 'boolean' ? { busy: body.busy } : {}),
      ...(body.waitingAuthReason === null || typeof body.waitingAuthReason === 'string'
        ? { waitingAuthReason: (body.waitingAuthReason as string | null)?.slice(0, 500) ?? null }
        : {}),
    };
    const worker = req.worker!;
    if (body.capabilities && typeof body.capabilities === 'object') {
      const { agents, projects, mcpServers, clients, linkVersion, workspaceRoot, groupFolders, models } = cleanCapabilities(body.capabilities);
      if (mcpServers && worker.kind === 'link') {
        await announceMcpChanges(worker, worker.capabilities.mcpServers, mcpServers, now).catch((error: unknown) => console.warn(`mcp announce failed: ${error instanceof Error ? error.message : String(error)}`));
      }
      const versionChanged = worker.kind === 'link' && linkVersion && linkVersion !== worker.capabilities.linkVersion;
      // Where Link keeps the groups' folders, and the ones it made: shown to people, never used to pick a folder.
      const foldersChanged = worker.kind === 'link' && ((workspaceRoot && workspaceRoot !== worker.capabilities.workspaceRoot)
        || (groupFolders && JSON.stringify(groupFolders) !== JSON.stringify(worker.capabilities.groupFolders ?? [])));
      // The models each client offers the signed-in account: the console's model choice lists exactly these.
      const modelsChanged = worker.kind === 'link' && models && JSON.stringify(models) !== JSON.stringify(worker.capabilities.models ?? {});
      if (agents || (projects && worker.kind === 'link') || (mcpServers && worker.kind === 'link') || (clients && worker.kind === 'link') || versionChanged || foldersChanged || modelsChanged) {
        await workersState.registry.patchCapabilities(worker.tenantId, worker.id, {
          ...(agents ? { agents } : {}), ...(worker.kind === 'link' && projects ? { projects } : {}),
          ...(worker.kind === 'link' && mcpServers ? { mcpServers } : {}),
          ...(worker.kind === 'link' && clients ? { clients } : {}),
          ...(versionChanged ? { linkVersion } : {}),
          ...(foldersChanged && workspaceRoot ? { workspaceRoot } : {}),
          ...(foldersChanged && groupFolders ? { groupFolders } : {}),
          ...(modelsChanged ? { models } : {}),
        });
      }
    }
    if (!(await workersState.registry.heartbeat(worker.id, now, input))) return reply.code(401).send({ error: 'bad_worker_token' });
    const fresh = await workersState.registry.get(worker.tenantId, worker.id);
    // The employees bound to this computer are reachable now (shown as online in the command room).
    if (fresh && fresh.revokedAt === null) {
      const employeeIds = [...new Set((fresh.capabilities.roomAssignments ?? []).map(binding => binding.employeeId))];
      markLinkPresence(employeeIds, now);
      // Whether the computer is running something, and since when it has not been (see supervise() in the room).
      if (fresh.kind === 'link') markLinkBusy(employeeIds, fresh.busy, now);
      // Tasks that waited for this employee's computer (made while it was offline, or sent to one revoked since)
      // go out now. At most once a minute per employee; a task already with this computer is not sent twice.
      for (const employeeId of employeeIds) {
        const key = `${fresh.tenantId}:${employeeId}`;
        if ((lastRedispatch.get(key) ?? 0) > now - 60_000) continue;
        lastRedispatch.set(key, now);
        void dispatchWaitingRoomTasks(fresh.tenantId, employeeId).catch((error: unknown) => req.log.warn({ err: error }, 'room re-dispatch failed'));
      }
    }
    const base = { status: fresh ? workerStatus(fresh, now) : 'revoked', at: now, capabilities: fresh?.capabilities ?? worker.capabilities };
    // T-43 / §9.4: Link negotiates groupProtocol=2 → full groupSync snapshot for seat subscriptions.
    if (body.groupProtocol === 2 && fresh && fresh.revokedAt === null && fresh.kind === 'link') {
      try {
        const { groupStore } = await import('../groups/index.js');
        const store = groupStore();
        const groups = await store.listGroups(fresh.tenantId, fresh.createdBy, false);
        const assignments: Array<Record<string, unknown>> = [];
        for (const g of groups) {
          const seats = await store.listSeats(fresh.tenantId, g.id);
          for (const s of seats) {
            if (s.kind !== 'agent' || s.deviceId !== fresh.id) continue;
            const binding = (fresh.capabilities.roomAssignments ?? []).find((b) => b.employeeId === s.employeeId);
            const projectId = binding?.projectId
              ?? fresh.capabilities.projects?.find((p) => p.agent === s.adapter)?.id
              ?? null;
            if (!projectId) continue; // project unknown: do not fall back to test default p1
            assignments.push({
              groupId: g.id,
              seatId: s.id,
              employeeId: s.employeeId,
              projectId,
              adapter: s.adapter ?? 'employee',
              mode: g.mode,
              leadSeatId: g.leadSeatId,
              permissionMode: s.permissionMode ?? 'standard',
              wakeRules: s.wakeRules ?? {},
              startCursor: { after: 0, afterEvent: 0, afterWork: 0 },
            });
          }
        }
        return {
          ...base,
          groupSync: { protocol: 2 as const, revision: now, features: ['workCursor', 'docs'], assignments },
        };
      } catch (error) {
        req.log.warn({ err: error }, 'groupSync build failed');
      }
    }
    return base;
  });

  /**
   * Link's account of each run on this computer and each error of its own (apps/link/run-log.mjs), kept for the
   * admins: ids, codes, times and short reasons only (run-events.ts drops anything else). A run whose result or
   * progress Super Agent turned down is also noted on its task in the room, so the person who asked sees it and
   * Super Agent can send the task again.
   */
  app.post('/run-events', async (req, reply) => {
    const worker = req.worker!;
    const raw = (req.body as { events?: unknown } | undefined)?.events;
    if (!Array.isArray(raw) || raw.length > RUN_EVENTS_BATCH) return reply.code(400).send({ error: 'invalid_events' });
    const events = raw.map(cleanRunEvent).filter((event): event is RunEvent => event !== null);
    const now = workersState.now();
    if (!(await stillValid(worker, now))) return reply.code(401).send({ error: 'bad_worker_token' });
    await workersState.runEvents.add(worker.tenantId, worker.id, events, now);
    let noted = false;
    for (const event of events) {
      const refusal = refusalOf(event);
      if (!refusal || event.kind !== 'run') continue;
      const task = roomState.current.listTasks({ userId: 'system', roles: ['owner'], projectScopes: [] })
        .find((item) => item.id === roomTaskOfRun(event.runId) && item.tenantId === worker.tenantId);
      // Only for a task of an employee bound to this computer.
      if (!task || !worker.capabilities.roomAssignments?.some((binding) => binding.employeeId === task.employeeId)) continue;
      noted = roomState.current.noteRefusedUpdate(task.id, worker.tenantId, { ...refusal, runId: event.runId, at: new Date(now).toISOString() }) || noted;
    }
    if (noted) await flushRoom();
    return { accepted: events.length };
  });

  /**
   * Long poll. Two durable backlogs, both survive the worker being offline:
   *   - events addressed to this worker, after the cursor `since` it sends (0 = from the beginning);
   *   - queue work of its granted kinds, claimed oldest first.
   * Returns as soon as either has something, or { task: null, events: [] } after waitMs. The returned `cursor` is
   * what to send as `since` next time; a worker that was away resends its last cursor and loses nothing.
   * Each poll also counts as a heartbeat.
   */
  app.post('/poll', async (req, reply) => {
    const worker = req.worker!;
    const body = (req.body ?? {}) as { waitMs?: unknown; since?: unknown; eventsOnly?: unknown };
    const waitMs = typeof body.waitMs === 'number' && Number.isFinite(body.waitMs) ? Math.min(Math.max(0, body.waitMs), LONG_POLL_MAX_MS) : LONG_POLL_MAX_MS;
    if (body.since !== undefined && !(typeof body.since === 'number' && Number.isSafeInteger(body.since) && body.since >= 0)) {
      return reply.code(400).send({ error: 'bad_cursor' });
    }
    const since = (body.since as number | undefined) ?? 0;
    let closed = false;
    reply.raw.once('close', () => { closed = true; });
    const start = workersState.now();
    const keys = [tenantKey(worker.tenantId), workerKey(worker.id)];
    for (;;) {
      // Register before reading, so a commit that lands between the read and the wait still wakes this poll.
      const woken = workSignal.waitFor(keys);
      try {
        const now = workersState.now();
        if (!(await workersState.registry.heartbeat(worker.id, now, {}))) return reply.code(401).send({ error: 'bad_worker_token' });
        const events = await workersState.registry.eventsAfter(worker.id, since, EVENTS_PAGE);
        const task = body.eventsOnly === true ? null : await claimFor(worker, now);
        const cursor = events.length ? events[events.length - 1]!.seq : since;
        if (task || events.length) return { task, events, cursor, ...(task ? { leaseMs: LEASE_MS } : {}) };
        if (closed || now - start >= waitMs) return { task: null, events, cursor, retryAfterMs: 0 };
        // With LISTEN up, a notification wakes us at once and the timer is only the safety-net rescan.
        const step = workSignal.listening ? workersState.notifiedScanMs : workersState.pollStepMs;
        await Promise.race([workersState.sleep(Math.min(step, waitMs - (now - start))), woken.promise]);
      } finally {
        woken.cancel();
      }
    }
  });

  /**
   * Task routes re-check the worker before touching the lease: a token revoked after the preHandler read it
   * must not renew or report. busy is updated only after the lease operation succeeded, so a stale call
   * cannot clear the status of the run that currently holds the lease.
   */
  async function stillValid(worker: WorkerRecord, now: number): Promise<boolean> {
    return workersState.registry.heartbeat(worker.id, now, {});
  }

  app.post('/room-tasks/:id/:action', async (req, reply) => {
    const { id: runId, action } = req.params as { id: string; action: string };
    const id = roomTaskOfRun(runId);
    if (action !== 'report' && action !== 'progress') return reply.code(404).send({ error: 'not_found' });
    const worker = req.worker!;
    const sent = (req.body as { body?: unknown } | undefined)?.body;
    if (typeof sent !== 'string' || !sent.trim() || sent.length > 65_536) {
      return reply.code(400).send({ error: 'bad_report' });
    }
    if (!(await stillValid(worker, workersState.now()))) return reply.code(401).send({ error: 'bad_worker_token' });
    const bound = (task: RoomTask) => workerMayRun(worker, task) && !!worker.capabilities.roomAssignments?.some(assignment =>
      assignment.employeeId === task.employeeId && assignment.projectId === task.projectId,
    );
    const current = roomState.current.listTasks({ userId: 'system', roles: ['owner'], projectScopes: [] }).find((item) => item.id === id);
    // A task saved before its computer was chosen kept no project (the row was written once and that column never
    // again), so after a restart the employee's own computer was no longer recognised and its result was refused as
    // "task_not_found". The project is the one this computer runs that employee in.
    if (current && current.projectId === null && current.tenantId === worker.tenantId) {
      const own = (worker.capabilities.roomAssignments ?? []).filter((assignment) => assignment.employeeId === current.employeeId);
      if (own.length === 1 && own[0]!.projectId) current.projectId = own[0]!.projectId;
    }
    const currentRun = current !== undefined && runId === roomRunId(id, sendNumber(current));
    // Normally only the computer the task was sent to may answer for it. A re-send clears that record first; when the
    // re-send then reached no computer, the run still working on the employee's own bound computer would have its
    // result thrown away as "task_not_found" (T-23). That bound computer is still heard for the task.
    const ownComputer = current !== undefined && current.tenantId === worker.tenantId && bound(current);
    if (!(await workersState.registry.hasRoomDispatch(worker.tenantId, worker.id, id)) && !ownComputer) {
      return reply.code(404).send({ error: 'task_not_found' });
    }
    // A credential the employee was given never lands in the conversation, even if it repeats one in its report.
    const body = current ? await redactFor(worker.tenantId, current.employeeId, sent, Date.now()).catch(() => sent) : sent;
    const digest = createHash('sha256').update(body).digest('hex');
    // Updates belong to the run that sent them. A run Super Agent has since replaced (it was retried or resumed) may
    // still deliver late, for instance after its computer timed out and sent again: that must not be counted as the
    // current run's word, or the current run's own identical update would be taken for a repeat and dropped.
    if (current && !currentRun) return reply.code(409).send({ error: 'run_replaced' });
    // Words it heard in a group and says are not its business: nothing is shown. The next employee hears them, or
    // Super Agent asks the person whom they meant.
    if (action === 'report' && current && roomState.current.declines(current, body)) {
      try {
        const { next } = roomState.current.decline(id, worker.tenantId, bound);
        await flushRoom();
        if (next?.employeeId) await dispatchWaitingRoomTasks(worker.tenantId, next.employeeId).catch((error: unknown) => req.log.warn({ err: error }, 'handed words were not sent on'));
        return { declined: true };
      } catch (error) {
        return reply.code(404).send({ error: (error as Error).message });
      }
    }
    let message;
    try {
      message = roomState.current.updateFromWorker(
        id, worker.tenantId, body, 'worker-' + action + ':' + runId + ':' + digest, action === 'report', bound,
      );
    } catch (error) {
      const reason = (error as Error).message;
      return reply.code(reason === 'task_not_found' ? 404 : 409).send({ error: reason });
    }
    // The client refused the model chosen for this employee: that choice goes back to the client's default here, so
    // the automatic retry (and every later task) runs, whatever Link version this computer has.
    if (action !== 'report' && current?.employeeId && body.startsWith('Agent CLI did not return a completed result.') && MODEL_REFUSED.test(body)
      && worker.capabilities.permissions?.[current.employeeId]?.model) {
      await updatePermission(worker.tenantId, worker.id, current.employeeId, { model: null })
        .catch((error: unknown) => req.log.warn({ err: error }, 'refused model was not cleared'));
    }
    // What was waiting for this task's result starts now, each on its own employee's computer.
    const next = action === 'report' ? roomState.current.startAfter(id) : [];
    await flushRoom();
    await sendStarted(worker.tenantId, next);
    return message;
  });

  /**
   * Room documents for the employee working a task on this computer: list, read, download and upload the files
   * shared in that task's room. Only the computer the task was sent to, for an employee and project bound to it.
   */
  async function documentTask(worker: WorkerRecord, runId: unknown): Promise<RoomTask | null> {
    if (typeof runId !== 'string' || !runId || runId.length > 200) return null;
    if (!(await stillValid(worker, workersState.now()))) return null;
    const id = roomTaskOfRun(runId);
    if (!(await workersState.registry.hasRoomDispatch(worker.tenantId, worker.id, id))) return null;
    const task = roomState.current.listTasks({ userId: 'system', roles: ['owner'], projectScopes: [] }).find((item) => item.id === id);
    if (!task || task.tenantId !== worker.tenantId) return null;
    const bound = workerMayRun(worker, task) && !!worker.capabilities.roomAssignments?.some((assignment) =>
      assignment.employeeId === task.employeeId && assignment.projectId === task.projectId);
    return bound ? task : null;
  }

  const BOARD_ACTIONS = ['board', 'board-claim', 'progress', 'external', 'topic-start', 'topics'] as const;

  /** The shared board as an employee uses it while it works a task: always as the person who answers for it may see. */
  async function boardAction(task: RoomTask, action: typeof BOARD_ACTIONS[number], body: Record<string, unknown>): Promise<unknown> {
    const room = roomState.current;
    const viewer = room.employeeViewer(task);
    const text = (value: unknown, max: number) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
    const entries = async () => room.board(viewer, task.roomId, await claimStore().objects(task.tenantId, task.roomId));
    if (action === 'board') {
      const code = text(body.task, 20);
      if (!code) return { now: new Date(workersState.now()).toISOString(), tasks: await entries(), topics: room.listTopics(viewer, task.roomId).filter((topic) => topic.stage !== 'closed') };
      const number = Number(/^(?:T-)?(\d{1,6})$/i.exec(code)?.[1] ?? NaN);
      const found = Number.isFinite(number) ? room.taskByNumber(viewer, task.roomId, number) : null;
      const entry = found ? room.boardItem(viewer, found.id, (await claimStore().objects(task.tenantId, task.roomId)).get(found.id)) : null;
      if (!found || !entry) throw new Error('task_not_found');
      return { task: entry, doneWhen: found.doneWhen ?? null, report: found.evidence?.fields.body?.slice(0, 20_000) ?? null };
    }
    if (action === 'topics') {
      return { topics: room.listTopics(viewer, task.roomId).slice(-10) };
    }
    // Only the run in hand changes anything: one that was replaced no longer speaks for the task.
    if (body.roomTaskId !== roomRunId(task.id, sendNumber(task))) throw new Error('run_replaced');
    if (!['assigned', 'running', 'waiting'].includes(task.status)) throw new Error('task_closed');
    if (action === 'board-claim') {
      const name = text(body.object, 300);
      const key = objectKey(name);
      if (!key) throw new Error('missing_object');
      const claim = { tenantId: task.tenantId, roomId: task.roomId, key, taskId: task.id, employeeId: task.employeeId };
      let taken = await claimStore().claim(claim);
      // Whoever had it is finished: it passes on, unless someone else was quicker.
      if (!taken.granted && !room.holdsClaims(taken.holder)) taken = await claimStore().claim(claim, taken.holder);
      if (taken.granted) return { granted: true, object: name };
      room.relate(task, taken.holder);
      await flushRoom();
      return { granted: false, object: name, heldBy: room.boardItem(viewer, taken.holder) };
    }
    const clean = (value: string) => redactFor(task.tenantId, task.employeeId, value, Date.now()).catch(() => value);
    if (action === 'progress') {
      const progress = room.noteProgress(task, await clean(text(body.text, 1000)), await clean(text(body.next, 400)) || null);
      await flushRoom();
      return { progress };
    }
    if (action === 'external') {
      const state = body.state;
      if (state !== 'started' && state !== 'confirmed' && state !== 'failed') throw new Error('bad_state');
      const external = room.noteExternal(task, await clean(text(body.text, 400)), state);
      await flushRoom();
      return { external };
    }
    // A discussion starts no further discussion, and neither does its summing up.
    if (task.topic) throw new Error('in_discussion');
    const people = room.roomEmployees(task.roomId);
    const idOf = (value: unknown) => {
      const name = text(value, 120).replace(/^@/, '');
      return people.find((employee) => employee.id === name || employee.name === name)?.id ?? '';
    };
    const named = Array.isArray(body.participants) ? body.participants.slice(0, 20).map(idOf) : [];
    const question = await clean(text(body.question, 1000));
    const { topic, start } = room.startTopic({
      roomId: task.roomId, tenantId: task.tenantId, viewer, question, participants: named,
      ...(body.summarizer ? { summarizer: idOf(body.summarizer) || '?' } : {}),
      ...(typeof body.minutes === 'number' ? { minutes: body.minutes } : {}), ...(typeof body.rounds === 'number' ? { rounds: body.rounds } : {}),
      clientMessageId: `topic:${task.id}:${createHash('sha256').update(question).digest('hex').slice(0, 16)}`,
      startedBy: { employeeId: task.employeeId, forUserId: task.createdByUserId && task.createdByUserId !== 'super-agent' ? task.createdByUserId : task.assigneeUserId },
    });
    await flushRoom();
    await sendStarted(task.tenantId, start);
    return { topic };
  }

  const SECRET_ACTIONS = ['secret-list', 'secret-request', 'secret-wait', 'secret-value'] as const;

  app.post('/room-documents/:action', { bodyLimit: Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4 + 64 * 1024 }, async (req, reply) => {
    const { action } = req.params as { action: string };
    const body = (req.body ?? {}) as { roomTaskId?: unknown; documentId?: unknown; offset?: unknown; name?: unknown; mimeType?: unknown; base64?: unknown; query?: unknown; version?: unknown; secretId?: unknown; label?: unknown; kind?: unknown; note?: unknown; waitMs?: unknown; title?: unknown; doneWhen?: unknown; groupId?: unknown; seatId?: unknown; action?: unknown; id?: unknown; text?: unknown; tool?: unknown };
    // T-10 / T-44 §9.4: Link ↔ group MCP (no room-task document binding).
    const GROUP_BRIDGE = ['group-discuss', 'group-wait', 'group-inbox', 'group-send', 'group-task', 'group-doc'] as const;
    if ((GROUP_BRIDGE as readonly string[]).includes(action)) {
      const worker = req.worker!;
      if (!(await stillValid(worker, workersState.now()))) return reply.code(401).send({ error: 'bad_worker_token' });
      const groupId = typeof body.groupId === 'string' ? body.groupId.trim().slice(0, 64) : '';
      const seatId = typeof body.seatId === 'string' ? body.seatId.trim().slice(0, 200) : '';
      if (!groupId) return reply.code(400).send({ error: 'invalid_group' });
      // seatId required; only the agent seat bound to this worker (deviceId + ownerUserId).
      if (!seatId) return reply.code(403).send({ error: 'forbidden', message: 'seatId required for group tools' });
      const toolStatus = (code: string) => (
        code === 'forbidden' ? 403
          : code === 'not_found' ? 404
            : code === 'conflict' || code === 'frozen' ? 409
              : 400
      );
      try {
        const { callGroupTool } = await import('../groups/mcp.js');
        const { groupStore } = await import('../groups/index.js');
        const store = groupStore();
        const seats = await store.listSeats(worker.tenantId, groupId);
        const seat = seats.find((s) => s.id === seatId);
        if (!seat) return reply.code(404).send({ error: 'not_found', message: 'seat not found in this group' });
        if (seat.kind !== 'agent' || seat.deviceId !== worker.id || seat.ownerUserId !== worker.createdBy) {
          return reply.code(403).send({ error: 'forbidden', message: 'seat not bound to this worker' });
        }
        const user: import('@superagent/shared').UserContext = {
          tenantId: worker.tenantId,
          userId: worker.createdBy,
          roles: ['employee' as import('@superagent/shared').Role],
          projectScopes: [],
        };
        const raw = body as Record<string, unknown>;
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
        const strField = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined);

        if (action === 'group-wait') {
          return await callGroupTool(store, user, 'group_wait', {
            groupId, seatId,
            after: num(raw.after) ?? 0,
            afterEvent: num(raw.afterEvent) ?? 0,
            afterWork: num(raw.afterWork) ?? 0,
            timeoutMs: num(raw.timeoutMs) ?? 25_000,
          });
        }
        if (action === 'group-inbox') {
          return await callGroupTool(store, user, 'group_inbox', {
            groupId, seatId, after: num(raw.after) ?? 0, afterWork: num(raw.afterWork) ?? 0,
          });
        }
        if (action === 'group-send') {
          // §9.4: only kind=assign may carry task; other kinds with task → 400.
          if (raw.task !== undefined && raw.task !== null && raw.kind !== 'assign') {
            return reply.code(400).send({ error: 'invalid', message: 'task is only allowed with kind=assign' });
          }
          const result = await callGroupTool(store, user, 'group_send', {
            groupId, seatId,
            text: typeof raw.text === 'string' ? raw.text : '',
            clientMessageId: strField(raw.clientMessageId, 128),
            kind: strField(raw.kind, 20),
            replyToSeq: num(raw.replyToSeq),
            task: raw.task && typeof raw.task === 'object' ? raw.task : undefined,
            attachments: raw.attachments,
          }) as { duplicate?: boolean; wakes?: unknown[] };
          // Duplicate retries must not look like fresh wakes to the Link receiver.
          if (result?.duplicate && Array.isArray(result.wakes)) result.wakes = [];
          return result;
        }
        if (action === 'group-task') {
          const taskAction = typeof raw.action === 'string' ? raw.action.trim().slice(0, 20) : '';
          if (!['list', 'plan_start', 'claim', 'submit', 'verify'].includes(taskAction)) {
            return reply.code(400).send({ error: 'invalid', message: 'group-task action must be list|plan_start|claim|submit|verify' });
          }
          return await callGroupTool(store, user, 'group_task', {
            groupId, seatId, action: taskAction, id: strField(raw.id, 50),
            fileListing: raw.fileListing, fileExcerpt: raw.fileExcerpt, runOutput: raw.runOutput,
            exitCode: raw.exitCode, checks: raw.checks, verdict: raw.verdict, note: raw.note,
          });
        }
        if (action === 'group-doc') {
          const docAction = typeof raw.action === 'string' ? raw.action.trim().slice(0, 20) : '';
          // Device bridge: read/write subset only — no freeze/unfreeze/archive.
          if (!['list', 'outline', 'read', 'write', 'patch', 'history', 'diff'].includes(docAction)) {
            return reply.code(403).send({ error: 'forbidden', message: 'device bridge does not allow this document action' });
          }
          return await callGroupTool(store, user, 'group_doc', {
            groupId, seatId, action: docAction,
            slug: raw.slug, title: raw.title, content: raw.content, summary: raw.summary,
            find: raw.find, replace: raw.replace,
            startLine: raw.startLine, endLine: raw.endLine, expectedRev: raw.expectedRev,
            idempotencyKey: raw.idempotencyKey, fromRev: raw.fromRev, toRev: raw.toRev,
            limit: raw.limit, includeArchived: raw.includeArchived,
          });
        }
        // group-discuss: list/start/get/speak/summarize (no decide — human host only).
        const discussAction = typeof raw.action === 'string' ? raw.action.trim().slice(0, 20) : '';
        if (!discussAction) return reply.code(400).send({ error: 'invalid_discussion' });
        if (discussAction === 'decide') {
          return reply.code(403).send({ error: 'forbidden', message: 'device bridge cannot decide discussion options' });
        }
        if (!['list', 'start', 'get', 'speak', 'summarize'].includes(discussAction)) {
          return reply.code(400).send({ error: 'invalid_discussion' });
        }
        if ((discussAction === 'get' || discussAction === 'speak' || discussAction === 'summarize') && !strField(raw.id, 64)) {
          return reply.code(400).send({ error: 'invalid_discussion' });
        }
        return await callGroupTool(store, user, 'group_discuss', {
          groupId, seatId, action: discussAction,
          id: strField(raw.id, 64), text: typeof raw.text === 'string' ? raw.text.slice(0, 6000) : undefined,
          question: raw.question, participants: raw.participants, summarizer: raw.summarizer,
          minutes: raw.minutes, rounds: raw.rounds, clientMessageId: raw.clientMessageId,
        });
      } catch (error) {
        const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : null;
        if (code) return reply.code(toolStatus(code)).send({ error: code, message: (error as Error).message });
        throw error;
      }
    }
    if (!['list', 'read', 'download', 'upload', 'knowledge-search', 'knowledge-read', 'task-open', 'schedule', ...SECRET_ACTIONS, ...BOARD_ACTIONS].includes(action)) return reply.code(404).send({ error: 'not_found' });
    const worker = req.worker!;
    const task = await documentTask(worker, body.roomTaskId);
    if (!task) return reply.code(404).send({ error: 'task_not_found' });
    if ((BOARD_ACTIONS as readonly string[]).includes(action)) {
      try {
        return await boardAction(task, action as typeof BOARD_ACTIONS[number], body as Record<string, unknown>);
      } catch (error) {
        const status = BOARD_ERRORS[(error as Error).message];
        if (!status) throw error;
        return reply.code(status).send({ error: (error as Error).message });
      }
    }
    // The employee found that what it was told in conversation is real work: it goes on the board as a task, with
    // the title and done-when the employee gives it. A task already on the board only gains a missing done-when.
    if (action === 'task-open') {
      if (typeof body.title !== 'string' || !body.title.trim()) return reply.code(400).send({ error: 'missing_title' });
      try {
        const opened = roomState.current.openTask(task.id, worker.tenantId, {
          title: body.title, ...(typeof body.doneWhen === 'string' ? { doneWhen: body.doneWhen } : {}),
        }, () => true);
        await flushRoom();
        return { task: { code: taskCode(opened), title: opened.title, doneWhen: opened.doneWhen ?? null } };
      } catch (error) {
        return reply.code(409).send({ error: (error as Error).message });
      }
    }
    // The person asked the employee for work that repeats ("以后每天下午 2 点发一条"): it goes on the platform calendar,
    // for this employee, in this task's group, with the rights of the person whose words the task carries. Work the
    // calendar or Super Agent started is nobody's request to schedule more.
    if (action === 'schedule') {
      const ask = readScheduleAsk(body as Record<string, unknown>);
      if (!ask || !roomScheduling.handle) return reply.code(400).send({ error: 'bad_schedule' });
      if (!task.createdByUserId || task.createdByUserId === 'super-agent') return reply.code(409).send({ error: 'no_person' });
      const done = await roomScheduling.handle({
        tenantId: worker.tenantId, roomId: task.roomId, person: { userId: task.createdByUserId, roles: [] }, ask, selfEmployeeId: task.employeeId,
      });
      return { ok: done.ok, message: done.text };
    }
    // Credentials people gave this task's employee in the room (room/secrets.ts): only ever its own.
    if ((SECRET_ACTIONS as readonly string[]).includes(action)) {
      try {
        return await workerSecretAction(task, action as typeof SECRET_ACTIONS[number], body);
      } catch (error) {
        if (error instanceof WorkerSecretError) return reply.code(error.status).send({ error: error.code });
        throw error;
      }
    }
    // The knowledge base as this task's employee may read it: its owner's own knowledge, the task's group, company
    // sources open to its owner. Never another person's personal knowledge.
    if (action === 'knowledge-search') {
      if (typeof body.query !== 'string' || !body.query.trim()) return reply.code(400).send({ error: 'missing_query' });
      const hits = await taskKnowledgeSearch(task, body.query).catch(() => null);
      return hits ? { results: hits } : reply.code(503).send({ error: 'knowledge_unavailable' });
    }
    if (action === 'knowledge-read') {
      if (typeof body.documentId !== 'string' || typeof body.version !== 'string') return reply.code(400).send({ error: 'missing_document' });
      try {
        const doc = await taskKnowledgeRead(task, body.documentId, body.version);
        return doc ?? reply.code(503).send({ error: 'knowledge_unavailable' });
      } catch {
        return reply.code(404).send({ error: 'document_not_found' });
      }
    }
    try {
      if (action === 'list') {
        const files = (await documentStore().list(worker.tenantId, task.roomId)).filter((doc) => doc.messageId !== null);
        return { roomId: task.roomId, documents: files.map(documentView), attachedToTask: roomState.current.taskFiles(task).map((file) => file.id) };
      }
      if (action === 'upload') {
        const doc = await saveDocument({
          tenantId: worker.tenantId, roomId: task.roomId, name: body.name, mimeType: body.mimeType, base64: body.base64,
          uploaderKind: 'employee', uploadedBy: task.employeeId, uploaderName: roomState.current.employeeName(task.employeeId) ?? task.employeeId, taskId: task.id,
        });
        await shareWorkerFile(task, doc);
        return reply.code(201).send({ document: documentView(doc) });
      }
      const doc = await findDocument(worker.tenantId, task.roomId, body.documentId);
      const bytes = await documentBytes(doc);
      if (action === 'read') {
        const offset = typeof body.offset === 'number' && Number.isFinite(body.offset) ? body.offset : 0;
        return { document: documentView(doc), ...readPage(doc, bytes, offset) };
      }
      return { document: documentView(doc), base64: bytes.toString('base64') };
    } catch (error) {
      if (error instanceof DocumentError) return reply.code(error.status).send({ error: error.code });
      throw error;
    }
  });

  app.post('/tasks/:id/heartbeat', async (req, reply) => {
    const { id } = req.params as { id: string };
    const attempt = leaseAttempt((req.body as { attempt?: unknown } | undefined)?.attempt);
    if (attempt === null) return reply.code(400).send({ error: 'bad_attempt' });
    const worker = req.worker!;
    const now = workersState.now();
    if (!(await stillValid(worker, now))) return reply.code(401).send({ error: 'bad_worker_token' });
    const ok = runtimeState.db
      ? await heartbeatTask(runtimeState.db, id, worker.id, attempt, LEASE_MS)
      : memoryAttemptMatches(id, attempt) && runtimeState.queue.heartbeat(id, worker.id, now);
    if (ok) await workersState.registry.heartbeat(worker.id, now, { busy: true });
    return { ok };
  });

  app.post('/tasks/:id/succeed', async (req, reply) => {
    const { id } = req.params as { id: string };
    const attempt = leaseAttempt((req.body as { attempt?: unknown } | undefined)?.attempt);
    if (attempt === null) return reply.code(400).send({ error: 'bad_attempt' });
    const worker = req.worker!;
    const now = workersState.now();
    if (!(await stillValid(worker, now))) return reply.code(401).send({ error: 'bad_worker_token' });
    if (runtimeState.db) {
      if (!(await succeedTask(runtimeState.db, id, worker.id, attempt))) return reply.code(409).send({ error: 'lease_lost' });
    } else {
      if (!memoryAttemptMatches(id, attempt)) return reply.code(409).send({ error: 'lease_lost' });
      try {
        runtimeState.queue.succeed(id, worker.id, now);
      } catch (error) {
        return reply.code(409).send({ error: (error as Error).message });
      }
    }
    await workersState.registry.heartbeat(worker.id, now, { busy: false });
    return { id, status: 'reported' };
  });

  app.post('/tasks/:id/fail', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { reason?: unknown; attempt?: unknown };
    const reason = typeof body.reason === 'string' && body.reason ? body.reason.slice(0, 500) : null;
    if (!reason) return reply.code(400).send({ error: 'missing_reason' });
    const attempt = leaseAttempt(body.attempt);
    if (attempt === null) return reply.code(400).send({ error: 'bad_attempt' });
    const worker = req.worker!;
    const now = workersState.now();
    if (!(await stillValid(worker, now))) return reply.code(401).send({ error: 'bad_worker_token' });
    let deadLettered: boolean;
    if (runtimeState.db) {
      if (await releaseTask(runtimeState.db, id, worker.id, attempt, MAX_ATTEMPTS)) deadLettered = false;
      else if (await deadLetterTask(runtimeState.db, id, worker.id, attempt, MAX_ATTEMPTS, reason)) deadLettered = true;
      else return reply.code(409).send({ error: 'lease_lost' });
    } else {
      if (!memoryAttemptMatches(id, attempt)) return reply.code(409).send({ error: 'lease_lost' });
      try {
        deadLettered = runtimeState.queue.fail(id, worker.id, now, reason).deadLettered;
      } catch (error) {
        return reply.code(409).send({ error: (error as Error).message });
      }
    }
    await workersState.registry.heartbeat(worker.id, now, { busy: false });
    return { deadLettered };
  });
};
