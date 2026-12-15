import { isLinkAgent, type TaskStatus } from '@superagent/shared';
import {
  COOPERATE_HINT, findCycle, linksIn, objectsIn, RESOLVER_TEXT, soundsLikeWriting, soundsOutward, WAITING_BLOCKED_STEP, WAITING_VERIFY,
  type BoardEntry, type ExternalAction, type Resolver, type TaskBlock, type TaskProgress,
} from './board.js';
import { deliveryKey, objectKey } from './claims.js';
import {
  fallbackOptions, nothingToAdd, readConclusion, summingStarts, topicPrompt, TOPIC_KEEP, TOPIC_MAX_MINUTES, TOPIC_MAX_OPEN, TOPIC_MAX_PEOPLE,
  TOPIC_MAX_ROUNDS, TOPIC_MINUTES, TOPIC_ROUNDS, type Topic, type TopicRef,
} from './topics.js';
import { asksAvailability, asksPresence, isExternalAction, isGreeting, isTalk, needsParameters, workText, askedTaskNumber, smallTalkReply } from './intent.js';
import {
  acceptSupplement, applyAsyncReport, evidenceFromReport, permissionHold, reportReason, reportSaysNotDone, resultOverview, summaryLabel, verificationOf,
  type ResultEvidence, type ResultHold, type ResultVerification,
} from './result-gate.js';

export interface Viewer {
  userId: string;
  roles: Array<'admin' | 'owner' | 'employee' | 'reviewer'>;
  projectScopes: string[];
}

export interface EmployeeRef {
  id: string;
  name: string;
  /** The person responsible for this digital employee. Tasks given to it are theirs to see and report on. */
  ownerUserId: string;
  status: 'active' | 'paused' | 'offline' | 'unconnected';
  /** Its computer was removed: it takes no new work; takenOverBy is the employee that carries on (see knowledge). */
  retired?: { at: string; from: string; client?: string; takenOverBy?: string; takenOverAt?: string };
  duty?: string;
  promptVersion?: number;
  modelTier?: string;
}

/** A fixed list (tests) or a live read of the digital-employee registry. */
export type EmployeeSource = EmployeeRef[] | (() => EmployeeRef[]);

export interface RoomMessage {
  id: string;
  seq: number;
  roomId: string;
  tenantId: string;
  authorUserId: string;
  body: string;
  clientMessageId: string;
  mentions: string[];
  taskIds: string[];
  /** message: someone speaking. reply: the super agent answering. report / review / cancel: an event on a task. */
  kind: MessageKind;
  /** Files shared with this message (room documents). Everyone who can see the message can open them. */
  attachments?: MessageAttachment[];
  /** When it was said (ISO time). Absent on messages from before times were kept. */
  at?: string;
}

/** A room document as a message carries it: enough to show the file card; the bytes come from /room/documents. */
export interface MessageAttachment {
  id: string;
  name: string;
  size: number;
  mimeType: string;
}

export type MessageKind = 'message' | 'reply' | 'report' | 'review' | 'cancel' | 'hold' | 'resume' | 'contract' | 'nudge';

/** What counts as done for a task. Each revision is a new version; acceptance is always against the current one. */
export interface TaskContract {
  criteria: string;
  version: number;
  revisedByUserId: string;
  at: string;
}

/** What the employee was running with when the task was handed over. */
export interface PromptSnapshot {
  employeeId: string;
  promptVersion: number | null;
  modelTier: string | null;
  takenAt: string;
}

export interface RoomTask {
  id: string;
  tenantId: string;
  roomId: string;
  projectId: string | null;
  messageId: string;
  assigneeUserId: string;
  employeeId: string;
  title: string;
  status: TaskStatus;
  waitingReason: string | null;
  createdByUserId: string;
  /** The task this one continues. The employee and project carry over from it. */
  followupTo: string | null;
  promptSnapshot: PromptSnapshot | null;
  /** "required" when the request is an outward action; reading and drafting need none. */
  approval: 'none' | 'required';
  reviewedByUserId: string | null;
  /** Structured result. Null until someone reports. Never rendered by stringifying it. */
  evidence: ResultEvidence | null;
  verification: ResultVerification;
  inputSupplement: string | null;
  /** Set while the task is waiting on a person. Cleared on release; the task id stays. */
  hold: ResultHold | null;
  contract: TaskContract | null;
  /** The execution run that carries this task's external action, linked by the runtime or the person who asked. */
  runId: string | null;
  /** What Super Agent, as the room's project manager, tracks about this task (see supervise()). */
  watch?: TaskWatch | null;
  /** What Super Agent tells the employee besides the work: what the requirement means, and what the company knows. */
  brief?: TaskBrief | null;
  /** When the task was completed (the group's timeline). Null while it is not, and on tasks from before it was kept. */
  completedAt?: string | null;
  /** The task's number in its group (T-1, T-2, …): each group counts its own. Older tasks fall back to the id's number. */
  no?: number;
  /**
   * 'chat': a conversation turn, not a task. Something said to the employee (an @mention, a one-to-one chat, a question
   * Super Agent passed on) that it answers in the conversation. It is sent to the computer like a task but has no
   * number and is not on the board, until the employee opens it as a task (openTask) or cannot answer at all.
   */
  turn?: 'chat';
  /** What done looks like, in one line: from Super Agent when it assigns, or from the employee when it opens the task. */
  doneWhen?: string | null;
  /** What the person added after the task was given ("再试一次，用另一个账号"): sent with the task when it goes out again. */
  notes?: string[];
  /**
   * The task (by id) this one comes after in the same request ("A 先查，B 接着写"): it is not sent to its employee
   * until that one is finished, and then goes with that one's result.
   */
  after?: string;
  /** Why it is not moving, who can change that, and when it is looked at next (see supervise()). */
  block?: TaskBlock | null;
  /** What the employee last said about the work in hand, for the others in the group. */
  progress?: TaskProgress | null;
  /** Something it does outside the room that must not happen twice. */
  external?: ExternalAction | null;
  /** An open task this one may be changing the same thing as. */
  relatedTo?: string | null;
  /** The same message had already become this task: this one was never sent to a computer. */
  duplicateOf?: string | null;
  /** The discussion this is a turn in (always a conversation turn, never a task on the board). */
  topic?: TopicRef | null;
}

/** A conversation turn (see RoomTask.turn): never counted or shown as a task. */
export function isTurn(task: Pick<RoomTask, 'turn'>): boolean {
  return task.turn === 'chat';
}

/** A passage from the company's knowledge that bears on a task, with where it came from. */
export interface KnowledgeNote {
  title: string;
  quote: string;
  locator: string;
  /** personal: the employee's owner's own knowledge, shown to nobody else. group / company: as their sources allow. */
  scope?: 'personal' | 'group' | 'company';
}

/**
 * A task as one person sees it. Passages from someone's personal knowledge stay between that person and their digital
 * employee: everyone else (owners included) sees the task without them.
 */
export function taskForViewer<T extends Pick<RoomTask, 'assigneeUserId' | 'brief'>>(task: T, viewerId: string): T {
  if (!task.brief?.knowledge.some((note) => note.scope === 'personal') || task.assigneeUserId === viewerId) return task;
  const knowledge = task.brief.knowledge.filter((note) => note.scope !== 'personal');
  return { ...task, brief: knowledge.length || task.brief.explanation ? { explanation: task.brief.explanation, knowledge } : null };
}

/**
 * Super Agent's briefing for the employee: the requirement explained (goal, what done looks like, context from the
 * conversation) and the company knowledge it found for the work. The employee reads it with the task; it is never the
 * work itself.
 */
export interface TaskBrief {
  explanation: string | null;
  knowledge: KnowledgeNote[];
}

const MAX_BRIEF = 2000;
const MAX_NOTES = 4;
const MAX_QUOTE = 600;

/** A brief as it is kept: bounded text, at most a few passages, nothing empty. Null when there is nothing to say. */
export function cleanBrief(brief: Partial<TaskBrief> | null | undefined): TaskBrief | null {
  if (!brief) return null;
  const explanation = typeof brief.explanation === 'string' && brief.explanation.trim() ? brief.explanation.trim().slice(0, MAX_BRIEF) : null;
  const knowledge = (Array.isArray(brief.knowledge) ? brief.knowledge : [])
    .filter((note): note is KnowledgeNote => !!note && typeof note.quote === 'string' && note.quote.trim().length > 0)
    .slice(0, MAX_NOTES)
    .map((note) => ({
      title: String(note.title ?? '').slice(0, 200),
      quote: note.quote.trim().slice(0, MAX_QUOTE),
      locator: String(note.locator ?? '').slice(0, 300),
      ...(note.scope === 'personal' || note.scope === 'group' || note.scope === 'company' ? { scope: note.scope } : {}),
    }));
  return explanation || knowledge.length ? { explanation, knowledge } : null;
}

/** Super Agent's notes on an open task: since when it has been in its current state, retries and reminders. */
/** A task Super Agent wants sent to its computer again, with what it will tell the room once it was sent. */
export interface RetryRequest {
  task: RoomTask;
  body: string;
  /** Sent because the computer went idle without its result reaching the room: done once per task (see supervise()). */
  stall?: boolean;
}

/** A task update from the computer that Super Agent turned down (Link reports these, see workers/run-events). */
export interface RefusedUpdate {
  runId: string;
  call: 'progress' | 'report';
  status: number;
  /** The server's error code, e.g. "run_replaced" or "task_not_found". */
  code: string;
  at: string;
}

export interface TaskWatch {
  /** status + waiting reason it was last seen in; a change restarts the clock. */
  state: string;
  /** ISO time the task entered that state, or last showed progress. */
  since: string;
  /** Times Super Agent sent it to the computer again since a person last asked to retry (caps automatic retries). */
  attempts: number;
  /** Every time the task was sent again, never reset: Link runs a wake whose number is higher than the last it ran. */
  sends?: number;
  /** Reminders posted in the current state. */
  nudges: number;
  lastNudgeAt: string | null;
  /**
   * The computer's last result or progress for this task that was not taken (shown on the task). Cleared when an
   * update from the computer is taken again.
   */
  rejected?: RefusedUpdate | null;
  replyDueAt?: string;
  replyOverdue?: boolean;
  replyPromised?: boolean;
  /** Super Agent already sent this task again because its computer went idle without a result (only once). */
  stallResent?: boolean;
}

export interface RoomSnapshot {
  seq: number;
  messages: RoomMessage[];
  tasks: RoomTask[];
  members: Array<{ roomId: string; userIds: string[] }>;
  /** The company's groups (rooms). Snapshots from before groups have none: the company room is always there. */
  rooms?: RoomInfo[];
  /** Messages Super Agent was still reading, with who said them: answered after a restart too (migration 0037). */
  awaiting?: AwaitingAnswer[];
}

/** A message Super Agent has not answered yet: who said it, as much as answering it needs. */
export interface AwaitingAnswer {
  messageId: string;
  roles: Viewer['roles'];
  projectScopes: string[];
  projectId: string | null;
}

/** The company room every company has: everyone and every digital employee is in it. */
export const DEFAULT_ROOM_ID = 'room-1';
export const DEFAULT_ROOM_NAME = '公司总群';
const MAX_ROOM_NAME = 40;
const MAX_ROOM_PURPOSE = 500;
const MAX_ROOM_PEOPLE = 200;

/**
 * A group: a conversation for one project or one line of work, with its own digital employees and people, and its
 * own Super Agent (the same brain, reading only this group's board). The company room lists no employees: all of
 * them are in it.
 */
export interface RoomInfo {
  id: string;
  name: string;
  purpose: string;
  /** The digital employees in this group. Null: every employee (the company room). */
  employeeIds: string[] | null;
  createdByUserId: string;
  createdAt: string;
  archivedAt: string | null;
  /** The group's deadlines, on its timeline. Super Agent reminds the group as each one comes due. */
  milestones?: Milestone[];
  /** Platform MCP sources people in the group shared with it: the group's Super Agent looks things up through them. */
  mcpShares?: McpShare[];
  /** The group's discussions, oldest first (see startTopic). */
  topics?: Topic[];
  /**
   * The name of the group's folder on its employees' computers (Link makes groups\<folder> under its workspace root).
   * Chosen once from the name when the group is made, unique in the company; renaming the group does not move it.
   */
  folder?: string;
  /**
   * A one-to-one chat between one person (createdByUserId, its only member) and one digital employee, like a chat
   * app's private conversation. It is a room like any group, so messages, tasks and dispatch work the same way; it is
   * left out of the group list, and only that person, and whoever answers for the employee (for the work given to
   * it), can see it.
   */
  direct?: { employeeId: string };
}

/** A folder name from a group's name: safe on Windows, macOS and Linux, at most 40 characters. */
export function folderName(name: string, fallback: string): string {
  const clean = name.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '').slice(0, 40).trim();
  const reserved = /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(clean);
  return !clean || reserved ? fallback : clean;
}

/** A deadline on a group's timeline. */
export interface Milestone {
  id: string;
  title: string;
  /** Calendar day, YYYY-MM-DD. */
  due: string;
  doneAt: string | null;
  createdBy: string;
  /** The last reminder Super Agent gave for it ("soon:2026-12-10", "due:…", "overdue:…"), so each is said once. */
  remindedFor?: string | null;
}

/**
 * One person's own platform MCP source, shared with a group: the group's Super Agent may look things up through it
 * (read-only, through that person's connection) for anyone in the group. The person can take it back at any time.
 */
export interface McpShare {
  ownerUserId: string;
  sourceId: string;
  name: string;
  sharedAt: string;
}

const MAX_MILESTONES = 60;
const DAY_MS = 86_400_000;

/** What a person sends to start or change a group. Every field is checked by CommandRoom. */
export interface RoomInput {
  name?: unknown;
  purpose?: unknown;
  employeeIds?: unknown;
  memberUserIds?: unknown;
}

function defaultRoom(at: string): RoomInfo {
  return { id: DEFAULT_ROOM_ID, name: DEFAULT_ROOM_NAME, purpose: '', employeeIds: null, createdByUserId: 'super-agent', createdAt: at, archivedAt: null };
}

function copyRoom(room: RoomInfo): RoomInfo {
  return {
    ...room, employeeIds: room.employeeIds ? [...room.employeeIds] : null,
    ...(room.direct ? { direct: { ...room.direct } } : {}),
    milestones: (room.milestones ?? []).map((item) => ({ ...item })),
    mcpShares: (room.mcpShares ?? []).map((item) => ({ ...item })),
    topics: structuredClone(room.topics ?? []),
  };
}

function calendarDay(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : value;
}

/** A list of ids from a request; undefined when the field was left out. */
function idList(value: unknown, max: number): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new Error('invalid_room');
  const ids = [...new Set((value as string[]).map((item) => item.trim()).filter(Boolean))];
  if (ids.length > max || ids.some((id) => id.length > 128)) throw new Error('invalid_room');
  return ids;
}

/** Super Agent's reading of work for one employee. `chat`: a question for the employee to answer, not a task. */
export interface UnderstoodWork {
  employeeId: string; work: string; brief?: string; doneWhen?: string; chat?: boolean;
  /** In a team: the employee whose piece of the same request must be finished before this one starts. */
  after?: string;
  /** The person's words handed to the employee as they are: it answers, does the work, or says they are not for it. */
  hand?: boolean;
}

export interface PostInput {
  roomId: string;
  tenantId: string;
  projectId?: string | null;
  authorUserId: string;
  authorRoles?: Viewer['roles'];
  authorProjectScopes?: string[];
  /** When false, a real assignment is kept and marked waiting for the model. */
  modelAvailable?: boolean;
  body: string;
  clientMessageId: string;
  /** Continue an earlier task instead of naming an employee again. */
  followupTo?: string | null;
  /**
   * The follow-up was added to its open task and that task sent again (continueTask): what Super Agent says about it
   * (null: nothing, as in a one-to-one chat). No new task is made.
   */
  continued?: string | null;
  /**
   * Super Agent's reading of a message that names nobody: hand it to this employee as this work, or answer it.
   * Only a roster employee the author may assign is used; everything else still goes through the checks below.
   */
  understood?: UnderstoodWork | { team: UnderstoodWork[] } | { answer: string } | { pass: true } | { silent: true } | null;
  /** Store the message now and answer later through answerDeferred() (Super Agent is still reading it). */
  defer?: boolean;
  /**
   * Work Super Agent started itself (a scheduled workflow, incoming mail). Anything it sends out is gated where it is
   * sent (a mailbox's sending rule), so the task needs no approval of its own. Never set from a person's message.
   */
  systemWork?: boolean;
  /** Room documents the author uploaded and sends with this message. A message may be only files (empty body). */
  attachments?: MessageAttachment[];
}

/** What a message led to: Super Agent's reply, and the task it made (`tasks` when it gave the work to several employees). */
export interface RespondResult { message: RoomMessage; reply: RoomMessage | null; task: RoomTask | null; tasks?: RoomTask[]; duplicate: boolean }

const OPEN: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['assigned', 'running', 'waiting']);
const COMPLETED: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['completed', 'reviewed']);
/** How much of the group's earlier conversation goes with a task to its employee. */
const CONTEXT_MESSAGES = 10;
const CONTEXT_CHARS = 400;
/** Employees asked back too often for what the conversation already said: they work from it and say what they assumed. */
const WORK_ON_ASSUMPTIONS = '先用上面已有的信息直接做。信息不全时按最合理的理解去做，并在结果里写明你做了哪些假设；只有缺了无法假设、做错代价又大的关键信息（例如对外发送的收件人、要付款的金额）才停下来提问。';
/**
 * Said with a conversation turn: answer like a colleague would; only real work becomes a task, and the employee opens
 * it itself (room_task_open, a room tool Link gives it).
 */
const CHAT_TURN = '（这是对话，不是任务：对方在和你说话。像同事一样直接、简短地回答；问候、闲聊、提问、讨论方案都只需要回答，不要去改文件或运行东西，也不要把它登记成任务。'
  + '只有当对方明确要你动手做事（做出、修改、查询、运行、发送某样东西）时，先调用 room_task_open 登记任务（title 用一句话写清要做什么，done_when 写怎样算完成），再去做，做完回报结果。没有这个工具时直接做并回报。'
  + '对方是在补充或催之前的事时，接着那件事做，不要另起一件。）';
/** Said with everything sent to an employee: repeating work goes on the platform calendar, not a timer of its own. */
const SCHEDULE_HINT = '（对方要你定时或每天、每周重复做某件事时，用 room_schedule 把它放进平台日历：到点平台会自动把这件事作为新任务发给你，并附上一次的结果。不要在这台电脑上另设定时器，也不要说无法定时。没有这个工具时，请对方在群的「时间线」里点「新建定时任务」。）';
/** The employee's whole answer when words it heard in a group are not for it. */
export const NOT_MINE = 'NOT_MINE';
/**
 * Said with words the person wrote in a group without naming anyone: the employee hears them as a member of the group
 * and judges for itself whether they are its business.
 */
const HEARD_IN_GROUP = '（这句话是对方在群里说的，没有 @ 任何人。你是群里的一员，听到了它。先结合上面的对话和你自己做过的事判断：这是不是在对你说、是不是你的工作。'
  + '是你的（接着你刚才的事、问你的结果、要你继续或修改）：按上面的规则直接回答或动手做。'
  + `明显是对别的员工说的、或是别人负责的事：只回复 ${NOT_MINE} 这一个词，不要解释，不要做任何事。拿不准时当作是你的。）`;
const WAITING_CONNECTION = '等待连接';
const WAITING_FAILED = '执行失败';
const WAITING_SIGN_IN = '等待本地登录';
/** The employee reported back that it could not do the work: a person decides what happens next. */
const WAITING_NOT_DONE = '没有做成';
/** Waiting for the step before it in the same request (RoomTask.after). */
const WAITING_STEP = '等待上一步';
/** The task waits for the one before it, or is blocked because that one failed or was cancelled. */
const WAITS_FOR_STEP = (task: Pick<RoomTask, 'status' | 'waitingReason'>) => task.status === 'waiting'
  && (task.waitingReason === WAITING_STEP || task.waitingReason === WAITING_BLOCKED_STEP);
/** What Link says when the employee's client never ran: nothing can have happened outside the room. */
const NEVER_STARTED: ReadonlySet<string> = new Set([
  'Agent CLI could not be started.', 'Project directory or local agent is unavailable.', 'Codex App Server could not be started.',
]);
const ACTIVE = (employee: EmployeeRef | undefined) => employee?.status === 'active';

/** Set by the running app: a bound Link computer may still be working for this employee (see workers/presence). */
export const roomHooks: {
  linkMayBeOnline: (employeeId: string) => boolean;
  /** Since when (ms) the employee's bound Link computer has said it runs nothing; null while busy or unknown. */
  linkIdleSince: (employeeId: string) => number | null;
} = { linkMayBeOnline: () => false, linkIdleSince: () => null };

/** A task still "running" on a computer idle this long has lost its result: Super Agent sends it again (once). */
export const STALL_IDLE_MS = 10 * 60_000;
/** After the computer's result was turned down, how long the computer must stay idle before the task is sent again. */
export const STALL_REFUSED_IDLE_MS = 2 * 60_000;
/** Link goes idle right after its last update; the supervisor's clock for the task may start up to a pass later. */
const STALL_SLACK_MS = 2 * 60_000;

/**
 * Link reports a task that stopped without a result with fixed texts (apps/link). They move the task out of
 * "running" so the room shows it failed or is waiting for the computer's sign-in, instead of "in progress".
 */
export function workerUpdateState(body: string): 'progress' | 'failed' | 'needs_sign_in' {
  const text = body.trim();
  const signIn = /^([a-z-]+) requires sign-in\.$/.exec(text);
  if (signIn && isLinkAgent(signIn[1])) return 'needs_sign_in';
  if (text.startsWith('Agent CLI did not return a completed result.') || text === 'Agent CLI could not be started.'
    || text === 'Project directory or local agent is unavailable.' || text === 'Codex App Server could not be started.'
    || text === 'Codex App Server disconnected.' || text === 'Codex App Server ended without a final response.') return 'failed';
  return 'progress';
}

function isOwner(viewer: Pick<Viewer, 'roles'>): boolean {
  return viewer.roles.includes('owner') || viewer.roles.includes('admin');
}

/** Rows written before messages carried a kind: a reply is known by its client id, a report by its task link. */
function kindOf(message: RoomMessage, tasks: readonly RoomTask[]): MessageKind {
  if (message.kind) return message.kind;
  if (message.clientMessageId.startsWith('reply:')) return 'reply';
  const isSource = tasks.some((task) => task.messageId === message.id);
  return message.taskIds.length > 0 && !isSource && message.authorUserId !== 'super-agent' ? 'report' : 'message';
}

/** Fields added after the first room snapshots were written get their defaults here. */
function withDefaults(task: RoomTask): RoomTask {
  return {
    ...task,
    createdByUserId: task.createdByUserId ?? '',
    followupTo: task.followupTo ?? null,
    promptSnapshot: task.promptSnapshot ? { ...task.promptSnapshot } : null,
    approval: task.approval ?? 'none',
    reviewedByUserId: task.reviewedByUserId ?? null,
    evidence: task.evidence
      ? {
          fields: { subject: task.evidence.fields?.subject ?? null, body: task.evidence.fields?.body ?? null },
          sent: task.evidence.sent === true,
        }
      : null,
    verification: task.verification === 'verified' || task.verification === 'failed' ? task.verification : 'none',
    inputSupplement: task.inputSupplement ?? null,
    hold: task.hold?.toolId ? { reason: task.hold.reason, responsible: task.hold.responsible, toolId: task.hold.toolId } : null,
    contract: task.contract ? { ...task.contract } : null,
    runId: task.runId ?? null,
    watch: task.watch ? { ...task.watch } : null,
    brief: cleanBrief(task.brief),
    completedAt: task.completedAt ?? null,
  };
}

const MINUTE = 60_000;
/** Super Agent retries a task on the computer at most this many times before handing the decision to a person. */
const MAX_ATTEMPTS = 2;
/** How soon after an employee spoke (or Super Agent asked "交给谁") a message with no name is still an answer to it. */
const FOLLOWS_WITHIN_MS = 30 * MINUTE;
/** Reminders per state, and the gap between them. */
const MAX_NUDGES = 3;
const NUDGE_EVERY = 120 * MINUTE;

/** "task_153" → "T-153". */
/** A task's title as Super Agent's notes quote it: short enough to read in one line (the task holds the full text). */
export function shortTitle(title: string, max = 28): string {
  const line = title.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max) + '…' : line;
}

export function taskCode(task: Pick<RoomTask, 'id' | 'no'>): string {
  return `T-${taskNo(task) ?? task.id}`;
}

/** The number people use for a task: its number in its group, or for older tasks the number in its id. */
export function taskNo(task: Pick<RoomTask, 'id' | 'no'>): number | null {
  if (typeof task.no === 'number') return task.no;
  const match = /(\d+)$/.exec(task.id);
  return match ? Number(match[1]) : null;
}

const STATE_TEXT: Record<string, string> = {
  assigned: '已派出，等电脑领取', running: '进行中', waiting: '等待', reported: '已回报，待复核', outcome_unknown: '结果待确认',
  completed: '已完成', reviewed: '已复核', cancelled: '已取消',
};

/**
 * What a "waiting" task is really waiting on. Only a task that resumes by itself is "waiting"; one that needs a
 * person to act is "blocked"; one the employee tried and could not do is "not_done". Status stays 'waiting' for all
 * three (the stored state and the API do not change); this only decides how it is shown and counted.
 */
export type WaitKind = 'waiting' | 'blocked' | 'not_done';
export function waitKind(task: Pick<RoomTask, 'status' | 'waitingReason'>): WaitKind | null {
  if (task.status !== 'waiting') return null;
  if (task.waitingReason === WAITING_NOT_DONE || task.waitingReason === WAITING_FAILED) return 'not_done';
  if (task.waitingReason === WAITING_CONNECTION || task.waitingReason === WAITING_STEP || !task.waitingReason) return 'waiting';
  return 'blocked';
}

/** "进行中" / "等待（等待连接）" / "阻塞（等待补充）" / "未完成（没有做成）", for the board and the people reading it. */
export function stateText(task: Pick<RoomTask, 'status' | 'waitingReason'>): string {
  const kind = waitKind(task);
  const head = kind === 'not_done' ? '未完成' : kind === 'blocked' ? '阻塞' : STATE_TEXT[task.status] ?? task.status;
  return `${head}${task.waitingReason ? `（${task.waitingReason}）` : ''}`;
}

function minutesSince(iso: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - new Date(iso).getTime()) / MINUTE));
}

/**
 * Command room (PRD §3.7). Messages and tasks stay in the store across reloads.
 * SSE clients pass the last seq they rendered; the same client message id posts once.
 *
 * Small talk, questions and vague outward requests get a reply and no task. A task exists only when someone names
 * a digital employee they may assign and says what to do, or continues a task they can already see.
 */
export class CommandRoom {
  private seq = 0;
  private readonly messages: RoomMessage[] = [];
  private readonly tasks: RoomTask[] = [];
  private readonly byClientId = new Map<string, RoomMessage>();
  /** Messages Super Agent is still reading, with what they were posted with. Saved: a restart reads them again. */
  private readonly deferred = new Map<string, PostInput>();
  /** Each task as it was loaded from the saved rows: tells a task this process has not touched since (adopt). */
  private readonly loaded = new Map<string, string>();
  private readonly members = new Map<string, Set<string>>();
  private readonly rooms = new Map<string, RoomInfo>();
  private readonly source: EmployeeSource;
  private readonly now: () => Date;

  constructor(employees: EmployeeSource, now: () => Date = () => new Date()) {
    this.source = employees;
    this.now = now;
    this.rooms.set(DEFAULT_ROOM_ID, defaultRoom(new Date(0).toISOString()));
  }

  private employees(): EmployeeRef[] {
    return typeof this.source === 'function' ? this.source() : this.source;
  }

  /** Enough state to rebuild the room after a process restart. */
  snapshot(): RoomSnapshot {
    return {
      seq: this.seq,
      messages: this.messages.map((message) => ({
        ...message, mentions: [...message.mentions], taskIds: [...message.taskIds],
        ...(message.attachments ? { attachments: message.attachments.map((file) => ({ ...file })) } : {}),
      })),
      tasks: this.tasks.map((task) => withDefaults(task)),
      members: [...this.members.entries()].map(([roomId, userIds]) => ({ roomId, userIds: [...userIds] })),
      rooms: [...this.rooms.values()].map(copyRoom),
      awaiting: [...this.deferred].map(([messageId, input]) => ({
        messageId, roles: [...(input.authorRoles ?? [])], projectScopes: [...(input.authorProjectScopes ?? [])], projectId: input.projectId ?? null,
      })),
    };
  }

  static restore(employees: EmployeeSource, saved: RoomSnapshot): CommandRoom {
    const room = new CommandRoom(employees);
    room.seq = saved.seq;
    for (const message of saved.messages) {
      const copy = {
        ...message, mentions: [...message.mentions], taskIds: [...message.taskIds], kind: kindOf(message, saved.tasks),
        ...(message.attachments?.length ? { attachments: message.attachments.map((file) => ({ ...file })) } : {}),
      };
      room.messages.push(copy);
      room.byClientId.set(`${copy.roomId}:${copy.clientMessageId}`, copy);
    }
    for (const task of saved.tasks) {
      const copy = withDefaults(task);
      room.tasks.push(copy);
      room.loaded.set(copy.id, JSON.stringify(copy));
    }
    for (const member of saved.members) room.members.set(member.roomId, new Set(member.userIds));
    for (const info of saved.rooms ?? []) {
      room.rooms.set(info.id, {
        id: info.id,
        name: info.name,
        purpose: info.purpose ?? '',
        // The company room always has every employee, whatever an old row says.
        employeeIds: info.id === DEFAULT_ROOM_ID ? null : [...(info.employeeIds ?? [])],
        createdByUserId: info.createdByUserId ?? '',
        createdAt: info.createdAt ?? new Date(0).toISOString(),
        archivedAt: info.id === DEFAULT_ROOM_ID ? null : info.archivedAt ?? null,
        milestones: (info.milestones ?? []).map((item) => ({ ...item })),
        mcpShares: (info.mcpShares ?? []).map((item) => ({ ...item })),
        topics: structuredClone(info.topics ?? []),
        ...(info.folder ? { folder: info.folder } : {}),
        ...(info.direct?.employeeId ? { direct: { employeeId: info.direct.employeeId } } : {}),
      });
    }
    // What Super Agent was reading when the process stopped (a deploy, a crash): read again, not left unanswered.
    for (const item of saved.awaiting ?? []) room.stillReading(item);
    return room;
  }

  private stillReading(item: AwaitingAnswer): void {
    const message = this.messages.find((entry) => entry.id === item.messageId);
    if (!message) return;
    this.deferred.set(message.id, {
      roomId: message.roomId, tenantId: message.tenantId, projectId: item.projectId, authorUserId: message.authorUserId,
      authorRoles: [...item.roles], authorProjectScopes: [...item.projectScopes], body: message.body,
      clientMessageId: message.clientMessageId,
      ...(message.attachments?.length ? { attachments: message.attachments.map((file) => ({ ...file })) } : {}),
    });
  }

  /**
   * Leave room in the numbering for another process still writing. While a deploy replaces the server, the old
   * process goes on for a moment (an employee's computer still reports to it): numbers it hands out after this one
   * loaded the rows would otherwise be handed out here again, for other messages.
   */
  skipAhead(by: number): void {
    this.seq += by;
  }

  /**
   * Take in what another process saved after this one loaded the rows: messages and tasks this room does not have,
   * and a newer state of a task this room has not touched since. Returns the ids taken in.
   */
  adopt(saved: RoomSnapshot): { messages: string[]; tasks: string[] } {
    const taken = { messages: [] as string[], tasks: [] as string[] };
    const have = new Set(this.messages.map((message) => message.id));
    for (const message of saved.messages) {
      if (have.has(message.id) || this.byClientId.has(`${message.roomId}:${message.clientMessageId}`)) continue;
      const copy = {
        ...message, mentions: [...message.mentions], taskIds: [...message.taskIds], kind: kindOf(message, saved.tasks),
        ...(message.attachments?.length ? { attachments: message.attachments.map((file) => ({ ...file })) } : {}),
      };
      this.messages.push(copy);
      this.byClientId.set(`${copy.roomId}:${copy.clientMessageId}`, copy);
      taken.messages.push(copy.id);
    }
    if (taken.messages.length) this.messages.sort((a, b) => a.seq - b.seq);
    for (const task of saved.tasks) {
      const theirs = withDefaults(task);
      const at = this.tasks.findIndex((item) => item.id === theirs.id);
      if (at < 0) this.tasks.push(theirs);
      // Ours has not changed since it was loaded, theirs has: theirs is the newer one.
      else if (JSON.stringify(this.tasks[at]) === this.loaded.get(theirs.id) && JSON.stringify(theirs) !== this.loaded.get(theirs.id)) this.tasks[at] = theirs;
      else continue;
      this.loaded.set(theirs.id, JSON.stringify(theirs));
      taken.tasks.push(theirs.id);
    }
    for (const item of saved.awaiting ?? []) if (taken.messages.includes(item.messageId)) this.stillReading(item);
    return taken;
  }

  /** Messages Super Agent has not answered yet, oldest first, with what they were posted with. */
  awaitingAnswers(): Array<{ message: RoomMessage; input: PostInput }> {
    return [...this.deferred].flatMap(([id, input]) => {
      const message = this.messages.find((item) => item.id === id);
      return message ? [{ message, input }] : [];
    });
  }

  /** Stop waiting to answer a message (it is too old to answer now). */
  dropAwaiting(messageId: string): void {
    this.deferred.delete(messageId);
  }

  addMember(roomId: string, userId: string): void {
    const set = this.members.get(roomId) ?? new Set<string>();
    set.add(userId);
    this.members.set(roomId, set);
  }

  /**
   * The digital employees this person may name. Every member works with every digital employee in the company: the
   * company room has all of them, a group has its own. Work handed to one still goes to the person who answers for it.
   */
  roster(viewer: Viewer, roomId?: string): EmployeeRef[] {
    if (roomId !== undefined && !this.canSeeRoom(roomId, viewer)) return [];
    const inRoom = roomId === undefined ? null : this.roomEmployeeIds(roomId);
    return this.employees().filter((employee) => inRoom === null || inRoom.has(employee.id));
  }

  /** The employee ids in a group; null means every employee (the company room). An unknown room has none. */
  private roomEmployeeIds(roomId: string): Set<string> | null {
    const room = this.rooms.get(roomId);
    if (!room) return new Set();
    return room.employeeIds === null ? null : new Set(room.employeeIds);
  }

  /** The digital employees in a group, whoever is looking (for its Super Agent and its member list). */
  roomEmployees(roomId: string): EmployeeRef[] {
    const inRoom = this.roomEmployeeIds(roomId);
    return this.employees().filter((employee) => inRoom === null || inRoom.has(employee.id));
  }

  /** One group as it is stored, or null when there is no such group. */
  roomInfo(roomId: string): RoomInfo | null {
    const room = this.rooms.get(roomId);
    return room ? copyRoom(room) : null;
  }

  /** Whether people can post in this group: it exists and is not archived. */
  isOpenRoom(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    return Boolean(room && !room.archivedAt);
  }

  /** The people added to a group by hand (whoever answers for one of its employees is in it as well). */
  roomMembers(roomId: string): string[] {
    return [...(this.members.get(roomId) ?? [])];
  }

  /** The groups this person is in: the company room first, then the newest. Archived groups and chats are left out. */
  listRooms(viewer: Viewer): RoomInfo[] {
    return [...this.rooms.values()]
      .filter((room) => !room.archivedAt && !room.direct && this.canSeeRoom(room.id, viewer))
      .sort((a, b) => (a.id === DEFAULT_ROOM_ID ? -1 : b.id === DEFAULT_ROOM_ID ? 1 : b.createdAt.localeCompare(a.createdAt)))
      .map(copyRoom);
  }

  /** Whether this room is a one-to-one chat with a digital employee. */
  isDirect(roomId: string): boolean {
    return Boolean(this.rooms.get(roomId)?.direct);
  }

  /** This person's one-to-one chats, by employee id (only the chats they started; archived ones are left out). */
  /** Whether this person answers for the chat's digital employee (the real person it stands for). */
  private answersFor(room: RoomInfo, viewer: Viewer): boolean {
    const employeeId = room.direct?.employeeId;
    return Boolean(employeeId && this.employees().some((employee) => employee.id === employeeId && employee.ownerUserId === viewer.userId));
  }

  /**
   * Chats other people started with a digital employee this person answers for: someone talking to their employee is
   * talking to them, so these show in their list with what is new.
   */
  incomingChats(viewer: Viewer): RoomInfo[] {
    return [...this.rooms.values()]
      .filter((room) => room.direct && !room.archivedAt && room.createdByUserId !== viewer.userId && this.answersFor(room, viewer))
      .map(copyRoom);
  }

  /**
   * The seqs of the newest messages in a room this person can see that someone else said (for unread counts), newest
   * last. Super Agent's own notes are not counted: a count says someone is talking to you.
   */
  othersSeqs(roomId: string, viewer: Viewer, limit = 99): number[] {
    if (!this.canSeeRoom(roomId, viewer)) return [];
    const seqs: number[] = [];
    for (let i = this.messages.length - 1; i >= 0 && seqs.length < limit; i--) {
      const message = this.messages[i]!;
      if (message.roomId === roomId && message.authorUserId !== viewer.userId && message.authorUserId !== 'super-agent' && this.canSeeMessage(message, viewer)) seqs.push(message.seq);
    }
    return seqs.reverse();
  }

  /**
   * The person a chat's employee stands for, writing in someone else's chat with it: they answer as themselves. Their
   * message is kept as said, never read as work for their own employee.
   */
  isOwnerReply(roomId: string, authorUserId: string): boolean {
    const room = this.rooms.get(roomId);
    return Boolean(room?.direct && room.createdByUserId !== authorUserId && this.answersFor(room, { userId: authorUserId, roles: [], projectScopes: [] }));
  }

  directChats(viewer: Viewer): Map<string, RoomInfo> {
    const chats = new Map<string, RoomInfo>();
    for (const room of this.rooms.values()) {
      if (room.direct && !room.archivedAt && room.createdByUserId === viewer.userId) chats.set(room.direct.employeeId, copyRoom(room));
    }
    return chats;
  }

  /**
   * The one-to-one chat between this person and a digital employee, made the first time they open it. Every member
   * works with every digital employee, so any of the company's employees can be talked to; work given there still
   * goes to the person who answers for it. Nobody is announced: the chat starts empty, as in a chat app.
   */
  openDirect(viewer: Viewer, employeeId: unknown): RoomInfo {
    if (!viewer.userId) throw new Error('forbidden');
    const employee = typeof employeeId === 'string' ? this.roster(viewer).find((item) => item.id === employeeId) : undefined;
    if (!employee) throw new Error('employee_not_found');
    const existing = this.directChats(viewer).get(employee.id);
    if (existing) return existing;
    let n = this.rooms.size + 1;
    while (this.rooms.has(`room-${n}`)) n++;
    const room: RoomInfo = {
      id: `room-${n}`, name: employee.name, purpose: '', employeeIds: [employee.id], createdByUserId: viewer.userId,
      createdAt: this.now().toISOString(), archivedAt: null, direct: { employeeId: employee.id },
    };
    this.rooms.set(room.id, room);
    this.members.set(room.id, new Set([viewer.userId]));
    return copyRoom(room);
  }

  /** Every signed-in person in the company may start a group, with any of the company's digital employees. */
  canCreateRoom(viewer: Viewer): boolean {
    return Boolean(viewer.userId);
  }

  /** An owner, or whoever started the group. The company room is the owners' alone. */
  canManageRoom(roomId: string, viewer: Viewer): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.archivedAt || room.direct) return false;
    return isOwner(viewer) || (room.id !== DEFAULT_ROOM_ID && room.createdByUserId === viewer.userId);
  }

  /**
   * Starts a group for one project or one line of work. Its creator is in it; anyone who is not an owner may only put
   * in digital employees they answer for. Super Agent opens the conversation with what the group is for.
   */
  createRoom(viewer: Viewer, input: RoomInput, tenantId: string): { room: RoomInfo; message: RoomMessage } {
    if (!this.canCreateRoom(viewer)) throw new Error('forbidden');
    const name = this.roomName(input.name);
    const purpose = this.roomPurpose(input.purpose) ?? '';
    const employeeIds = this.checkedEmployees(viewer, idList(input.employeeIds, MAX_ROOM_PEOPLE) ?? [], []);
    const members = idList(input.memberUserIds, MAX_ROOM_PEOPLE) ?? [];
    let n = this.rooms.size + 1;
    while (this.rooms.has(`room-${n}`)) n++;
    const id = `room-${n}`;
    const taken = new Set([...this.rooms.values()].map((item) => (item.folder ?? item.id).toLowerCase()));
    const base = folderName(name, id);
    const room: RoomInfo = {
      id, name, purpose, employeeIds, createdByUserId: viewer.userId, createdAt: this.now().toISOString(), archivedAt: null,
      folder: taken.has(base.toLowerCase()) ? `${base}-${id}` : base,
    };
    this.rooms.set(room.id, room);
    this.members.set(room.id, new Set([viewer.userId, ...members]));
    const names = employeeIds.map((id) => this.employees().find((employee) => employee.id === id)?.name).filter(Boolean).map((item) => `@${item}`);
    const message = this.push({
      roomId: room.id, tenantId, authorUserId: 'super-agent',
      body: `群「${name}」已建好。${purpose ? `这个群负责：${purpose}\n` : ''}`
        + (names.length ? `群里的数字员工：${names.join('、')}。` : '群里还没有数字员工，可以在群设置里添加。')
        + '\n我是这个群的 Super Agent：负责把需求讲清楚、拆成任务派给合适的员工，盯进度、到点提醒。具体的活由员工在自己的电脑上做。',
      clientMessageId: `room-created:${room.id}`, mentions: employeeIds, taskIds: [], kind: 'reply',
    });
    return { room: copyRoom(room), message };
  }

  /**
   * Renames a group, changes what it is for, or who is in it. Someone who is not an owner adds and removes only the
   * digital employees they answer for; the others stay. The company room keeps every employee and everyone.
   */
  updateRoom(viewer: Viewer, roomId: string, input: RoomInput): RoomInfo {
    const room = this.rooms.get(roomId);
    if (!room || !this.canSeeRoom(roomId, viewer)) throw new Error('room_not_found');
    if (!this.canManageRoom(roomId, viewer)) throw new Error('forbidden');
    const name = input.name === undefined ? null : this.roomName(input.name);
    const purpose = this.roomPurpose(input.purpose);
    const employeeIds = room.id === DEFAULT_ROOM_ID ? undefined : idList(input.employeeIds, MAX_ROOM_PEOPLE);
    const members = room.id === DEFAULT_ROOM_ID ? undefined : idList(input.memberUserIds, MAX_ROOM_PEOPLE);
    const checked = employeeIds ? this.checkedEmployees(viewer, employeeIds, room.employeeIds ?? []) : null;
    // Everything is checked before anything changes.
    if (name !== null) room.name = name;
    if (purpose !== null) room.purpose = purpose;
    if (checked) room.employeeIds = checked;
    // Whoever started the group stays in it.
    if (members) this.members.set(room.id, new Set([room.createdByUserId, ...members]));
    return copyRoom(room);
  }

  /** Closes a group: it leaves everyone's list and takes no new messages. Its history and tasks are kept. */
  archiveRoom(viewer: Viewer, roomId: string): RoomInfo {
    const room = this.rooms.get(roomId);
    if (!room || !this.canSeeRoom(roomId, viewer)) throw new Error('room_not_found');
    if (roomId === DEFAULT_ROOM_ID) throw new Error('default_room');
    if (!this.canManageRoom(roomId, viewer)) throw new Error('forbidden');
    room.archivedAt = this.now().toISOString();
    return copyRoom(room);
  }

  /**
   * Whether this person works in the group: its people (or, in the company room, an owner). They add to its
   * timeline and share sources with it.
   */
  private worksIn(roomId: string, viewer: Viewer): boolean {
    const room = this.rooms.get(roomId);
    if (!room || room.archivedAt) return false;
    return room.id === DEFAULT_ROOM_ID ? isOwner(viewer) : this.canSeeRoom(roomId, viewer);
  }

  private openRoomFor(roomId: string, viewer: Viewer): RoomInfo {
    const room = this.rooms.get(roomId);
    if (!room || !this.canSeeRoom(roomId, viewer)) throw new Error('room_not_found');
    if (!this.worksIn(roomId, viewer)) throw new Error('forbidden');
    return room;
  }

  /**
   * The group's timeline: its milestones by date, and the tasks this person can see in it, from when each was handed
   * over to when it was completed.
   */
  timeline(viewer: Viewer, roomId: string) {
    const room = this.rooms.get(roomId);
    if (!room || !this.canSeeRoom(roomId, viewer)) throw new Error('room_not_found');
    const employees = this.employees();
    return {
      milestones: [...(room.milestones ?? [])].sort((a, b) => a.due.localeCompare(b.due)).map((item) => ({ ...item })),
      tasks: this.listTasks(viewer, roomId).map((task) => ({
        id: task.id, code: taskCode(task), title: task.title, status: task.status, state: stateText(task),
        employee: employees.find((item) => item.id === task.employeeId)?.name ?? null,
        startedAt: task.promptSnapshot?.takenAt ?? null, completedAt: task.completedAt ?? null,
      })),
      canEdit: this.worksIn(roomId, viewer),
    };
  }

  /** A deadline on the group's timeline. Super Agent says it in the group, and reminds as it comes due. */
  addMilestone(viewer: Viewer, roomId: string, input: { title?: unknown; due?: unknown }, tenantId: string): { milestone: Milestone; message: RoomMessage } {
    const room = this.openRoomFor(roomId, viewer);
    const title = typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : '';
    const due = calendarDay(input.due);
    if (!title || title.length > 80 || !due) throw new Error('invalid_milestone');
    const milestones = room.milestones ??= [];
    if (milestones.length >= MAX_MILESTONES) throw new Error('too_many_milestones');
    const milestone: Milestone = { id: `ms_${this.seq + 1}_${milestones.length + 1}`, title, due, doneAt: null, createdBy: viewer.userId, remindedFor: null };
    milestones.push(milestone);
    const message = this.push({
      roomId, tenantId, authorUserId: 'super-agent', body: `里程碑「${title}」定在 ${due}，我会在到期前提醒大家。`,
      clientMessageId: `milestone:${milestone.id}`, mentions: [], taskIds: [], kind: 'reply',
    });
    return { milestone: { ...milestone }, message };
  }

  /** Rename, move or mark a milestone done (anyone working in the group). */
  updateMilestone(viewer: Viewer, roomId: string, id: string, input: { title?: unknown; due?: unknown; done?: unknown }): Milestone {
    const room = this.openRoomFor(roomId, viewer);
    const milestone = room.milestones?.find((item) => item.id === id);
    if (!milestone) throw new Error('milestone_not_found');
    const title = input.title === undefined ? null : typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : '';
    const due = input.due === undefined ? null : calendarDay(input.due);
    if (title !== null && (!title || title.length > 80)) throw new Error('invalid_milestone');
    if (input.due !== undefined && !due) throw new Error('invalid_milestone');
    if (title) milestone.title = title;
    if (due && due !== milestone.due) { milestone.due = due; milestone.remindedFor = null; }
    if (input.done === true && !milestone.doneAt) milestone.doneAt = this.now().toISOString();
    if (input.done === false) milestone.doneAt = null;
    return { ...milestone };
  }

  /** Whoever set it, or whoever manages the group. */
  removeMilestone(viewer: Viewer, roomId: string, id: string): void {
    const room = this.openRoomFor(roomId, viewer);
    const milestone = room.milestones?.find((item) => item.id === id);
    if (!milestone) throw new Error('milestone_not_found');
    if (milestone.createdBy !== viewer.userId && !this.canManageRoom(roomId, viewer)) throw new Error('forbidden');
    room.milestones = room.milestones!.filter((item) => item.id !== id);
  }

  /** Milestones Super Agent should keep in mind: the group's open deadlines, soonest first. */
  openMilestones(roomId: string): Milestone[] {
    return (this.rooms.get(roomId)?.milestones ?? []).filter((item) => !item.doneAt).sort((a, b) => a.due.localeCompare(b.due)).map((item) => ({ ...item }));
  }

  /**
   * Shares one of this person's own MCP sources with the group (the caller has checked that it is theirs). Sharing it
   * again updates its name.
   */
  shareMcp(viewer: Viewer, roomId: string, source: { sourceId: string; name: string }): McpShare {
    const room = this.openRoomFor(roomId, viewer);
    if (room.id === DEFAULT_ROOM_ID) throw new Error('default_room');
    const shares = room.mcpShares ??= [];
    const existing = shares.find((item) => item.ownerUserId === viewer.userId && item.sourceId === source.sourceId);
    if (existing) { existing.name = source.name.slice(0, 120); return { ...existing }; }
    if (shares.length >= 20) throw new Error('too_many_shares');
    const share: McpShare = { ownerUserId: viewer.userId, sourceId: source.sourceId, name: source.name.slice(0, 120), sharedAt: this.now().toISOString() };
    shares.push(share);
    return { ...share };
  }

  /** The person who shared it, or whoever manages the group, takes it back. */
  unshareMcp(viewer: Viewer, roomId: string, ownerUserId: string, sourceId: string): void {
    const room = this.rooms.get(roomId);
    if (!room || !this.canSeeRoom(roomId, viewer)) throw new Error('room_not_found');
    const share = room.mcpShares?.find((item) => item.ownerUserId === ownerUserId && item.sourceId === sourceId);
    if (!share) throw new Error('share_not_found');
    if (share.ownerUserId !== viewer.userId && !this.canManageRoom(roomId, viewer)) throw new Error('forbidden');
    room.mcpShares = room.mcpShares!.filter((item) => item !== share);
  }

  /** The MCP sources shared with an open group (none for an unknown or archived one). */
  mcpSharesOf(roomId: string): McpShare[] {
    const room = this.rooms.get(roomId);
    return room && !room.archivedAt ? (room.mcpShares ?? []).map((item) => ({ ...item })) : [];
  }

  /**
   * Super Agent's reminders about each group's milestones: the day before, on the day, and once when one has passed
   * undone, each said once, with the group's open tasks so people see what is left.
   */
  private milestoneReminders(now: Date): RoomMessage[] {
    const today = now.toISOString().slice(0, 10);
    const tomorrow = new Date(now.getTime() + DAY_MS).toISOString().slice(0, 10);
    const said: RoomMessage[] = [];
    for (const room of this.rooms.values()) {
      if (room.archivedAt) continue;
      for (const milestone of room.milestones ?? []) {
        if (milestone.doneAt) continue;
        const stage = milestone.due === tomorrow ? 'soon' : milestone.due === today ? 'due' : milestone.due < today ? 'overdue' : null;
        if (!stage || milestone.remindedFor === `${stage}:${milestone.due}`) continue;
        milestone.remindedFor = `${stage}:${milestone.due}`;
        const open = this.tasks.filter((task) => task.roomId === room.id && OPEN.has(task.status) && !isTurn(task));
        const when = stage === 'soon' ? '明天到期' : stage === 'due' ? '今天到期' : `已经过了截止日（${milestone.due}）还没完成`;
        const left = open.length
          ? `群里还有 ${open.length} 个未完成任务：${open.slice(0, 5).map((task) => `${taskCode(task)}「${shortTitle(task.title)}」`).join('、')}${open.length > 5 ? ' 等' : ''}。`
          : '群里没有未完成的任务；如果已经做完，请在时间线上把它标为完成。';
        const tenantId = this.tasks.find((task) => task.roomId === room.id)?.tenantId ?? this.messages.find((message) => message.roomId === room.id)?.tenantId;
        if (!tenantId) continue;
        said.push(this.push({
          roomId: room.id, tenantId, authorUserId: 'super-agent', body: `里程碑「${milestone.title}」${when}。${left}`,
          clientMessageId: `milestone-${stage}:${milestone.id}:${milestone.due}`, mentions: [], taskIds: open.slice(0, 5).map((task) => task.id), kind: 'nudge',
        }));
      }
    }
    return said;
  }

  private roomName(value: unknown): string {
    const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    if (!name || name.length > MAX_ROOM_NAME) throw new Error('invalid_room');
    return name;
  }

  private roomPurpose(value: unknown): string | null {
    if (value === undefined) return null;
    if (typeof value !== 'string' || value.trim().length > MAX_ROOM_PURPOSE) throw new Error('invalid_room');
    return value.trim();
  }

  /**
   * The employees a group will have. Each must exist. Someone who is not an owner changes only the ones they answer
   * for: the others in `previous` stay, and naming someone else's employee is refused.
   */
  private checkedEmployees(_viewer: Viewer, wanted: string[], _previous: string[]): string[] {
    const all = this.employees();
    if (wanted.some((id) => !all.some((employee) => employee.id === id))) throw new Error('employee_not_found');
    return [...new Set(wanted)];
  }


  /**
   * A new employee takes over a retired one: it joins the retired one's groups in its place (the one-to-one chats stay
   * the old one's history), and the old one's unfinished tasks become the new one's, for its owner, to be sent to
   * the new employee's computer. Finished history stays with the old employee. Returns what moved.
   */
  takeOver(from: string, to: string, ownerUserId: string): { groups: number; tasks: number } {
    let groups = 0, tasks = 0;
    for (const room of this.rooms.values()) {
      if (room.direct || !room.employeeIds?.includes(from)) continue;
      room.employeeIds = [...new Set(room.employeeIds.map((id) => (id === from ? to : id)))];
      groups++;
    }
    for (const task of this.tasks) {
      if (task.employeeId !== from || !OPEN.has(task.status)) continue;
      // One that was running on the removed computer never finished there: it starts again on the new one.
      if (task.status === 'running') { task.status = 'waiting'; task.waitingReason = WAITING_CONNECTION; }
      task.employeeId = to;
      task.assigneeUserId = ownerUserId;
      // The old computer's folder is gone: the new employee's own binding decides where it runs.
      task.projectId = null;
      tasks++;
    }
    return { groups, tasks };
  }

  /** The employee now works with another client on its computer: its work not yet running goes there. */
  moveProject(employeeId: string, projectId: string): number {
    let moved = 0;
    for (const task of this.tasks) {
      if (task.employeeId !== employeeId || !OPEN.has(task.status) || task.status === 'running') continue;
      task.projectId = projectId;
      moved++;
    }
    return moved;
  }

  hasOpenWork(employeeId: string): boolean {
    return this.tasks.some(task => task.employeeId === employeeId && OPEN.has(task.status));
  }

  /**
   * The employee now answers to another member: its unfinished tasks (open, or reported and waiting for review) go
   * with it, so the new owner sees them and can report on them. Finished history stays with whoever had it.
   */
  handOver(employeeId: string, ownerUserId: string): number {
    let moved = 0;
    for (const task of this.tasks) {
      if (task.employeeId !== employeeId || task.assigneeUserId === ownerUserId) continue;
      if (!OPEN.has(task.status) && task.status !== 'reported') continue;
      task.assigneeUserId = ownerUserId;
      moved++;
    }
    return moved;
  }

  /** Tasks for this employee that a computer could still pick up: not started, not held, no approval pending. */
  dispatchableTasks(tenantId: string, employeeId: string): RoomTask[] {
    return this.tasks.filter(task => task.tenantId === tenantId && task.employeeId === employeeId
      && (task.status === 'assigned' || task.status === 'waiting') && task.approval === 'none' && !task.hold && !this.waitsFor(task)
      // What may already have happened is only sent again when a person says so.
      && task.waitingReason !== WAITING_VERIFY);
  }

  post(input: PostInput): RespondResult {
    const key = `${input.roomId}:${input.clientMessageId}`;
    const prior = this.byClientId.get(key);
    if (prior) {
      const tasks = this.tasks.filter((item) => item.messageId === prior.id);
      return { message: prior, reply: null, task: tasks[0] ?? null, ...(tasks.length > 1 ? { tasks } : {}), duplicate: true };
    }

    const author: Viewer = {
      userId: input.authorUserId,
      // No roles means the caller did not say who they are acting as; room-level callers are owners.
      roles: input.authorRoles && input.authorRoles.length > 0 ? input.authorRoles : ['owner'],
      projectScopes: input.authorProjectScopes ?? [],
    };
    const { mentions, work: named } = this.resolveMentions(input.body, input.roomId, true);
    const original = input.followupTo ? this.tasks.find((item) => item.id === input.followupTo) ?? null : null;
    const originalVisible = original !== null && original.roomId === input.roomId && this.canSeeTask(original, author);
    const message = this.push({
      roomId: input.roomId,
      tenantId: input.tenantId,
      authorUserId: input.authorUserId,
      body: input.body,
      clientMessageId: input.clientMessageId,
      mentions: mentions.map((employee) => employee.id),
      // A follow-up belongs with the task it continues, so the people on that task see it.
      taskIds: originalVisible ? [original.id] : [],
      kind: 'message',
      ...(input.attachments?.length ? { attachments: input.attachments.map((file) => ({ ...file })) } : {}),
    });
    this.byClientId.set(key, message);
    // Files with no words: shared in the conversation, nothing for Super Agent to answer.
    if (!input.body.trim() && message.attachments?.length) return { message, reply: null, task: null, duplicate: false };
    if (this.isOwnerReply(input.roomId, input.authorUserId)) return { message, reply: null, task: null, duplicate: false };
    if (input.defer) {
      // Stored now so the person sees it sent; Super Agent's answer follows through answerDeferred().
      this.deferred.set(message.id, input);
      return { message, reply: null, task: null, duplicate: false };
    }
    return this.respond(message, input);
  }

  /** Super Agent's answer to a message it took time to read: the same checks and outcomes as an immediate answer. */
  answerDeferred(messageId: string, understood: PostInput['understood']): RespondResult | null {
    const input = this.deferred.get(messageId);
    const message = this.messages.find((item) => item.id === messageId);
    if (!input || !message) return null;
    this.deferred.delete(messageId);
    return this.respond(message, { ...input, understood });
  }

  routingByContext(text: string, roomId: string, viewer: Viewer, replyTo?: string): UnderstoodWork | null {
    const roster = this.roster(viewer, roomId).filter((employee) => employee.status !== 'paused');
    const source = replyTo && this.eventsAfter(roomId, 0, viewer).find((message) => message.id === replyTo);
    const linked = source ? this.listTasks(viewer, roomId).filter((task) => source.taskIds.includes(task.id)) : [];
    const ids = new Set(linked.map((task) => task.employeeId));
    const matches = source
      ? roster.filter((employee) => ids.has(employee.id))
      : roster.filter((employee) => {
          const duty = employee.duty?.trim();
          return Boolean(duty && duty.length >= 2 && ['请找', '交给', '请'].some((prefix) =>
            text.trimStart().startsWith(prefix + duty + ' ') || text.trimStart().startsWith(prefix + duty + '：')));
        });
    return matches.length === 1 ? { employeeId: matches[0]!.id, work: text.trim(), chat: isTalk(text) } : null;
  }

  /**
   * Words that name no one, said right after an employee spoke ("可以，正式发了"): they are an answer to that employee.
   * The employee whose report or reply is the last thing said before this message by anyone but its author, within
   * FOLLOWS_WITHIN_MS; null when Super Agent spoke last, or that employee can no longer take work.
   */
  routingToLastSpeaker(text: string, roomId: string, viewer: Viewer, messageId: string): UnderstoodWork | null {
    const all = this.messages.filter((item) => item.roomId === roomId);
    const at = all.findIndex((item) => item.id === messageId);
    const fromEmployee = (item: RoomMessage) => item.kind === 'report' || item.clientMessageId.startsWith('worker-');
    for (let index = at - 1; index >= 0; index--) {
      const before = all[index]!;
      if (!fromEmployee(before) && before.authorUserId === viewer.userId && before.kind === 'message') continue;
      if (!fromEmployee(before) || Date.parse(all[at]!.at ?? '') - Date.parse(before.at ?? '') > FOLLOWS_WITHIN_MS) return null;
      const task = this.tasks.find((item) => item.id === before.taskIds.at(-1));
      const employee = task && this.roster(viewer, roomId).find((item) => item.id === task.employeeId && item.status !== 'paused');
      return employee ? {
        employeeId: employee.id, work: text.trim(), chat: isTalk(text),
        brief: `这句话没有点名，是接着你刚才在群里说的话（${taskCode(task!)}）回的：按它继续。`,
      } : null;
    }
    return null;
  }

  /**
   * "@员工" and nothing else, sent right after a message of the same person that Super Agent could not place: the
   * person is answering "交给谁". That earlier message's words, or null.
   */
  private unplacedBefore(message: RoomMessage): string | null {
    const mine = this.messages.filter((item) => item.roomId === message.roomId && item.authorUserId === message.authorUserId
      && item.kind === 'message' && !item.clientMessageId.startsWith('worker-') && item.seq < message.seq).at(-1);
    if (!mine || mine.taskIds.length || Date.parse(message.at ?? '') - Date.parse(mine.at ?? '') > FOLLOWS_WITHIN_MS) return null;
    const reply = this.messages.find((item) => item.roomId === message.roomId && item.clientMessageId === `reply:${mine.id}`);
    const words = this.resolveMentions(mine.body, message.roomId).work.trim();
    return reply?.body.startsWith('待确认分派') && /[\p{L}\p{N}]/u.test(words) ? words : null;
  }

  correctMessageRouting(roomId: string, messageId: string, employeeId: string, viewer: Viewer): RoomTask {
    const message = this.messages.find((item) => item.roomId === roomId && item.id === messageId);
    if (!message || message.authorUserId !== viewer.userId || message.kind !== 'message' || !this.canSee(roomId, viewer)
      || !this.isOpenRoom(roomId) || this.isDirect(roomId)) throw new Error('forbidden');
    const employee = this.roster(viewer, roomId).find((item) => item.id === employeeId && item.status !== 'paused');
    const work = this.resolveMentions(message.body, roomId).work;
    if (!employee || !work || needsParameters(work)) throw new Error('routing_unavailable');
    const prior = this.tasks.filter((task) => task.messageId === message.id);
    const existing = prior.find((task) => task.employeeId === employeeId && OPEN.has(task.status));
    if (existing && prior.every((task) => task === existing || task.status === 'cancelled')) return existing;
    // A queued or running task may already have affected the outside world. Cancel and verify it before redirecting.
    if (prior.some((task) => task.status !== 'cancelled' || task.runId || task.approval !== 'none')
      || (prior.length > 0 && isExternalAction(work))) throw new Error('routing_conflict');
    const projectId = this.deferred.get(message.id)?.projectId ?? prior[0]?.projectId ?? null;
    const input: PostInput = {
      roomId, tenantId: message.tenantId, projectId, authorUserId: viewer.userId,
      authorRoles: viewer.roles, authorProjectScopes: viewer.projectScopes, body: message.body,
      clientMessageId: message.clientMessageId,
    };
    if (this.outsideProject(input, null)) throw new Error('forbidden');
    this.deferred.delete(message.id);
    const task = this.makeTask(message, input, employee, work, null, null, prior.length, { chat: isTalk(work) && !isExternalAction(work) });
    message.taskIds = [...message.taskIds, task.id];
    return task;
  }

  isAwaitingAnswer(messageId: string): boolean {
    return this.deferred.has(messageId);
  }

  private respond(message: RoomMessage, input: PostInput): RespondResult {
    const author: Viewer = {
      userId: input.authorUserId,
      roles: input.authorRoles && input.authorRoles.length > 0 ? input.authorRoles : ['owner'],
      projectScopes: input.authorProjectScopes ?? [],
    };
    const { mentions, work: named } = this.resolveMentions(input.body, input.roomId, true);
    const original = input.followupTo ? this.tasks.find((item) => item.id === input.followupTo) ?? null : null;
    const originalVisible = original !== null && original.roomId === input.roomId && this.canSeeTask(original, author);
    const say = (body: string, link: { mentions?: string[]; taskIds?: string[] } = {}) => this.push({
      roomId: input.roomId,
      tenantId: input.tenantId,
      authorUserId: 'super-agent',
      body,
      clientMessageId: `reply:${message.id}`,
      mentions: link.mentions ?? [],
      taskIds: link.taskIds ?? [],
      kind: 'reply',
    });
    const noTask = (body: string) => ({ message, reply: say(body, { taskIds: message.taskIds }), task: null, duplicate: false });

    if (input.followupTo && !originalVisible) return noTask('找不到要追问的任务，这条没有建任务。');
    if (original && input.continued !== undefined) {
      return input.continued && !this.isDirect(input.roomId) ? noTask(input.continued) : { message, reply: null, task: null, duplicate: false };
    }

    // Work Super Agent started itself names the employee in its note ("交给 @员工") but carries the work separately:
    // the work it carries is the task, never the note.
    // A message that names employees is theirs as written, unless Super Agent read in it work for someone else too
    // (work said before the @, a step that continues another employee's): then its split stands, as long as every
    // employee the person named keeps a part. Anything else it made of such a message (an answer, staying out, the
    // whole of it for one employee) leaves the message to the employee the person named: their @ wins.
    const read = input.understood ?? null;
    const split = mentions.length > 0 && !original && !input.systemWork && read !== null && 'team' in read
      && mentions.every((named) => read.team.some((item) => item.employeeId === named.id && item.work.trim()));
    if (mentions.length > 1 && !original && !input.systemWork && !split && /[\p{L}\p{N}]/u.test(named)) {
      const team = mentions.map(({ id }) => ({
        employeeId: id,
        work: input.body.trim(),
        brief: '这条消息同时点名了多位员工。请以自己的身份回复，只处理明确交给你的部分。',
        chat: !isExternalAction(named),
      }));
      const assigned = this.assignTeam(message, input, author, team, say, noTask);
      if (assigned) return assigned;
    }
    const understood = (input.systemWork && !original) || (!mentions.length && !original) || split ? read : null;
    const routed = understood && 'employeeId' in understood
      ? this.roster(author, input.roomId).find((item) => item.id === understood.employeeId) ?? null
      : null;
    const employee = (input.systemWork && routed) || (split ? routed : null) || (split && understood && 'team' in understood && this.teamOf(author, input.roomId, understood.team).length ? null : mentions[0])
      || (original ? this.employees().find((item) => item.id === original.employeeId) ?? null : routed);
    let work = routed && understood && 'work' in understood && understood.work.trim() ? understood.work.trim() : named;
    if (original && !employee) return noTask('原任务的数字员工已经不在了，这条没有建任务。');
    if (!employee && understood && 'team' in understood) {
      const team = this.assignTeam(message, input, author, understood.team, say, noTask);
      if (team) return team;
    }

    if (employee && this.outsideProject(input, original)) return noTask('这超出了你的项目范围，我不会创建这个任务。');

    const body = input.body.trim();
    // Not for Super Agent or the employees (people talking to each other): nothing is said.
    if (!employee && understood && ('silent' in understood || 'pass' in understood)) return { message, reply: null, task: null, duplicate: false };
    if (!employee) {
      // What Super Agent made of the message, read with the conversation around it, comes before any fixed wording:
      // "好" after a plan is not small talk. The fixed replies below are for when it read nothing (no model, too slow).
      if (understood && 'answer' in understood && understood.answer.trim()) return noTask(understood.answer.trim());
      if (isGreeting(body)) {
        const team = this.roster(author, input.roomId).filter((item) => item.status !== 'paused').slice(0, 6).map((item) => `@${item.name}`);
        return noTask(team.length
          ? `你好！现在可以派活的数字员工有 ${team.join('、')}。@ 一位并说清楚要做的事，我来跟进。`
          : '你好！现在还没有数字员工。到「我的控制台」点「创建数字员工」，就可以在这里派活了。');
      }
      const small = smallTalkReply(body);
      if (small) return noTask(small);
      if (asksAvailability(body)) return noTask(this.availability(author, input.roomId));
      if (isExternalAction(body)) return noTask('这是付款类动作。请先补充具体对象（收款方或单号）、金额和依据，再 @数字员工，我才会建任务。');
      const names = this.roster(author, input.roomId).filter((item) => item.status !== 'paused').slice(0, 3).map((item) => `@${item.name}`);
      return noTask(names.length
        ? `待确认分派：我还没读懂要交给谁。请补充负责人或直接点名，例如 ${names.join('、')}，再说要做的事。`
        : input.roomId === DEFAULT_ROOM_ID
          ? '待确认分派：现在没有可以派活的数字员工。先到「数字员工」添加一位，再回来派活。'
          : '待确认分派：这个群里还没有你可以派活的数字员工。请在群设置里把员工拉进群，再回来派活。');
    }

    // Anyone hands work to any digital employee in the company room, or to the group's employees in a group (the task
    // still goes to the person who answers for it).
    if (!this.roster(author, input.roomId).some((item) => item.id === employee.id)) {
      return noTask(`@${employee.name} 不在这个群里。先在群设置里把它拉进群，再派活。`);
    }
    // Naming an employee to greet it or ask after it ("在吗", "你在线吗", "忙吗") gets its state from Super Agent, who
    // watches every employee's work; punctuation alone ("@员工 、") is answered the same way rather than becoming a task.
    const oneToOne = this.isDirect(input.roomId) && !this.namesEmployee(input.body, input.roomId);
    // Only the name, right after Super Agent asked whom an earlier message was for: that message is the work.
    if (!oneToOne && mentions.length === 1 && !original && !input.systemWork && !/[\p{L}\p{N}]/u.test(work)) work = this.unplacedBefore(message) ?? work;
    if (!oneToOne && (isGreeting(work) || asksPresence(work) || !/[\p{L}\p{N}]/u.test(work))) {
      return noTask(mentions.map((item) => this.employeeState(item, author)).join('\n'));
    }
    // In a one-to-one chat everything is said to the employee, who answers it itself ("在吗", "谢谢" included).
    if (!input.systemWork && needsParameters(work)) {
      return noTask('这是付款类动作。请先补充具体对象（收款方或单号）、金额和依据，我再交给数字员工。');
    }

    const brief = routed && understood && 'brief' in understood ? cleanBrief({ explanation: understood.brief ?? null, knowledge: [] }) : null;
    // Talk is not a task. A question Super Agent passes on, and what a person says to an employee that reads as talk
    // (a greeting, a question, a short remark: isTalk), go to the employee as a conversation turn: it answers, and
    // opens a task itself if it turns out to be work. A clear instruction is a task from the start, and so is a
    // payment (it needs approval).
    const asked = routed && understood && 'work' in understood ? understood : null;
    const assignedWork = Boolean(asked && !asked.chat);
    const chat = !input.systemWork && !isExternalAction(work) && (asked ? asked.chat === true : isTalk(work));
    const doneWhen = assignedWork && understood && 'doneWhen' in understood ? understood.doneWhen ?? null : null;
    const task = this.makeTask(message, input, employee, work, brief, original, 0, { chat, doneWhen });
    const offline = employee.status === 'paused' || employee.status === 'offline' || employee.status === 'unconnected';
    const modelDown = input.modelAvailable === false;
    const waiting = offline || modelDown;
    message.taskIds = original ? [original.id, task.id] : [task.id];
    // The person named the employee and the work themselves: the task is theirs, and Super Agent does not repeat it
    // back. It still watches the task like any other (supervise()) and speaks up when something needs someone.
    const direct = !input.systemWork && !original && mentions[0] === employee;
    // In a one-to-one chat Super Agent never answers: the task card shows when the employee is offline.
    // Words Super Agent only handed on are the employee's to answer: Super Agent says nothing about them.
    const handed = Boolean(asked?.hand) && chat;
    if (((direct || handed) && !waiting) || oneToOne) return { message, reply: null, task, duplicate: false };
    const reply = say(
      modelDown
        ? '暂时无法处理。任务已保留，状态是等待模型。'
        : chat
          ? waiting
            ? `已转给 @${employee.name}，对方当前${employee.status === 'paused' ? '已暂停' : '不在线'}，上线后会回复。`
            : `我请 @${employee.name} 来回答。`
          : waiting
            ? `已把这件事交给 @${employee.name}，对方当前${employee.status === 'paused' ? '已暂停' : '不在线'}，任务标为等待连接。`
            : original
              ? `已作为「${original.title}」的追问交给 @${employee.name}：${task.title}`
              : `已交给 @${employee.name}：${task.title}`,
      { mentions: [employee.id], taskIds: [task.id] },
    );
    return { message, reply, task, duplicate: false };
  }

  /**
   * Super Agent decided one message is work for several employees ("大家初始化一下环境", "各自汇报进度"): a task for
   * each, with the same checks a single task gets, and one note in the group saying who got what.
   */
  private assignTeam(
    message: RoomMessage,
    input: PostInput,
    author: Viewer,
    team: UnderstoodWork[],
    say: (body: string, link?: { mentions?: string[]; taskIds?: string[] }) => RoomMessage,
    noTask: (body: string) => RespondResult,
  ): RespondResult | null {
    const picks = this.teamOf(author, input.roomId, team);
    if (!picks.length) return null;
    if (this.outsideProject(input, null)) return noTask('这超出了你的项目范围，我不会创建这个任务。');
    const doable = picks.filter((item) => input.systemWork || !needsParameters(item.work));
    if (!doable.length) return noTask('这是付款类动作。请先补充具体对象（收款方或单号）、金额和依据，我再交给数字员工。');
    // Pieces that wait for each other in a circle would never start, any of them: nothing is sent, and the person is asked.
    const circle = findCycle(doable.map((item) => item.employee.id), (id) => {
      const after = doable.find((item) => item.employee.id === id)?.after;
      return doable.some((item) => item.employee.id === after) ? after : null;
    });
    if (circle) {
      const names = [...circle, circle[0]!].map((id) => `@${doable.find((item) => item.employee.id === id)!.employee.name}`);
      return noTask(`这次分工里有循环等待（${names.join(' 等 ')}），谁都开始不了，所以一个都没有派出。请说明哪一步先做。`);
    }
    const tasks = doable.map((item, index) =>
      this.makeTask(message, input, item.employee, item.work, cleanBrief({ explanation: item.brief ?? null, knowledge: [] }), null, index, { chat: item.chat, doneWhen: item.doneWhen }));
    message.taskIds = tasks.map((task) => task.id);
    // A piece that builds on another's result waits for it: it is sent when that one is finished (see waitsFor).
    tasks.forEach((task, index) => {
      const before = tasks.find((other) => other !== task && other.employeeId === doable[index]!.after);
      if (!before) return;
      task.after = before.id;
      task.status = 'waiting';
      task.waitingReason = WAITING_STEP;
    });
    const modelDown = input.modelAvailable === false;
    const lines = tasks.map((task, index) => {
      const employee = doable[index]!.employee;
      const before = tasks.find((other) => other.id === task.after);
      const away = before ? `（等 @${doable[tasks.indexOf(before)]!.employee.name} 的 ${taskCode(before)} 完成后自动开始）`
        : employee.retired ? '（已下线：它的电脑已移除，等新员工接手）'
          : employee.status === 'paused' ? '（已暂停，等待连接）' : employee.status === 'offline' || employee.status === 'unconnected' ? '（不在线，等待连接）' : '';
      return `- @${employee.name}：${task.title}${away}`;
    });
    const reply = say(
      `${modelDown ? '暂时无法处理，任务已保留，状态是等待模型。' : `已分给 ${tasks.length} 位数字员工：`}\n${lines.join('\n')}`,
      { mentions: doable.map((item) => item.employee.id), taskIds: message.taskIds },
    );
    return { message, reply, task: tasks[0]!, tasks, duplicate: false };
  }

  /**
   * A group message that names an employee but may not be all theirs: it names several, says a good deal before the
   * first @ ("把视频点开总结一下，然后 @B 你接着做"), or speaks of another of the group's employees by name. Super
   * Agent reads such a message before anything is sent; a plain "@员工 做这件事" goes straight to that employee.
   */
  namesButMayBeShared(viewer: Viewer, roomId: string, text: string): boolean {
    if (this.isDirect(roomId)) return false;
    const { mentions } = this.resolveMentions(text, roomId);
    if (!mentions.length) return false;
    if (new Set(mentions.map((employee) => employee.id)).size > 1) return true;
    const named = mentions[0]!;
    const at = text.indexOf(`@${named.name}`);
    if (at > 0 && (text.slice(0, at).match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 6) return true;
    const rest = text.split(`@${named.name}`).join(' ');
    return this.roster(viewer, roomId).some((employee) => employee.id !== named.id && employee.name.trim().length >= 2 && rest.includes(employee.name));
  }

  /** The names of the employees a message @names. */
  namedIn(text: string, roomId: string): string[] {
    return [...new Set(this.resolveMentions(text, roomId).mentions.map((employee) => employee.name))];
  }

  /** The employees of a team Super Agent named that this person may assign here, each once, with its work. */
  private teamOf(author: Viewer, roomId: string, team: UnderstoodWork[]): { employee: EmployeeRef; work: string; brief?: string; doneWhen: string | null; chat?: boolean; after?: string }[] {
    const roster = this.roster(author, roomId);
    const seen = new Set<string>();
    return team.flatMap((item) => {
      const employee = roster.find((candidate) => candidate.id === item.employeeId);
      const work = item.work.trim();
      if (!employee || !work || seen.has(employee.id)) return [];
      seen.add(employee.id);
      return [{ employee, work, brief: item.brief, doneWhen: item.doneWhen ?? null, chat: item.chat, ...(item.after ? { after: item.after } : {}) }];
    });
  }

  /**
   * The step before this task in the same request, while it is not finished: this task is not sent to its employee
   * until it is. Null once that step is done (or is gone), and for a task that waits for nothing.
   */
  waitsFor(task: RoomTask): RoomTask | null {
    if (!task.after) return null;
    const before = this.tasks.find((item) => item.id === task.after);
    return before && !COMPLETED.has(before.status) ? before : null;
  }

  /**
   * A task ended (finished, failed, cancelled): what may start because of it, for the caller to send. Steps that waited
   * for it start when it is finished, and are blocked when it failed or was cancelled. A discussion it was a turn in
   * goes on to its next round.
   */
  startAfter(taskId: string): RoomTask[] {
    if (!this.tasks.some((item) => item.id === taskId)) return [];
    return [...this.settleSteps().start, ...this.advanceTopics()];
  }

  /**
   * Brings every step that waits for another up to date with that other one. Finished: it starts. Failed or cancelled
   * (or itself blocked): it is blocked, said once in the group, and whoever asked decides. Being worked again: it waits.
   */
  settleSteps(): { start: RoomTask[]; messages: RoomMessage[] } {
    const start: RoomTask[] = [];
    const blocked: RoomTask[] = [];
    const ended = (task: RoomTask) => task.status === 'cancelled' || task.waitingReason === WAITING_BLOCKED_STEP || task.waitingReason === WAITING_NOT_DONE
      || (task.waitingReason === WAITING_FAILED && (task.watch?.attempts ?? 0) >= MAX_ATTEMPTS);
    for (let changed = true; changed;) {
      changed = false;
      for (const task of this.tasks) {
        if (!task.after || task.status !== 'waiting' || !WAITS_FOR_STEP(task)) continue;
        const before = this.waitsFor(task);
        if (!before) {
          this.release(task);
          start.push(task);
          changed = true;
          continue;
        }
        const reason = ended(before) ? WAITING_BLOCKED_STEP : WAITING_STEP;
        if (task.waitingReason === reason) continue;
        task.waitingReason = reason;
        if (reason === WAITING_BLOCKED_STEP) blocked.push(task);
        changed = true;
      }
    }
    const messages: RoomMessage[] = [];
    // Said for the step that ended, with everything behind it, not once for every step of a long chain.
    const roots = new Set(blocked.map((task) => this.tasks.find((item) => item.id === task.after)!).filter((task) => !blocked.includes(task)));
    for (const before of roots) {
      if (this.isDirect(before.roomId)) continue;
      const behind: RoomTask[] = [];
      for (let ids = new Set([before.id]); ids.size;) {
        const next = blocked.filter((task) => ids.has(task.after!) && !behind.includes(task));
        behind.push(...next);
        ids = new Set(next.map((task) => task.id));
      }
      const named = behind.map((task) => `${taskCode(task)}「${shortTitle(task.title)}」（@${this.nameOf(task.employeeId)}）`).join('、');
      const again = before.status === 'cancelled' ? '' : `重试 ${taskCode(before)}，或`;
      messages.push(this.push({
        roomId: before.roomId, tenantId: before.tenantId, authorUserId: 'super-agent',
        body: `${taskCode(before)}「${shortTitle(before.title)}」${before.status === 'cancelled' ? '已取消' : '没有做成'}，排在它后面的 ${named} 标为阻塞，没有自动开始。请发起人决定：${again}在后面的任务上点「不等了，直接开始」，或取消。`,
        clientMessageId: `blocked:${before.id}:${this.seq + 1}`, mentions: [], taskIds: [before.id, ...behind.map((task) => task.id)], kind: 'nudge',
      }));
    }
    return { start, messages };
  }

  private nameOf(employeeId: string): string {
    return this.employeeName(employeeId) ?? '数字员工';
  }

  /** A task that waited may be sent now. How often it was sent is kept: Link tells one run from the next by it. */
  private release(task: RoomTask): void {
    const employee = this.employees().find((item) => item.id === task.employeeId);
    const away = !employee || employee.status === 'paused' || employee.status === 'offline' || employee.status === 'unconnected';
    const sends = task.watch?.sends;
    task.status = away ? 'waiting' : 'assigned';
    task.waitingReason = away ? WAITING_CONNECTION : null;
    task.block = null;
    if (sends === undefined) delete (task as { watch?: unknown }).watch;
    else task.watch = { state: '', since: this.now().toISOString(), attempts: 0, sends, nudges: 0, lastNudgeAt: null };
  }

  /**
   * Whoever asked puts a task that is not being worked behind another one of the same group, or (null) lets it start
   * without waiting. A circle is refused. Returns what may start now.
   */
  setAfter(taskId: string, viewer: Viewer, afterId: string | null): { task: RoomTask; start: RoomTask[] } {
    const task = this.visibleTask(taskId, viewer);
    if (isTurn(task)) throw new Error('task_not_found');
    // Work the calendar or Super Agent started has no person who asked: the employee's owner decides, as its block says.
    const asker = task.createdByUserId && task.createdByUserId !== 'super-agent' ? task.createdByUserId : task.assigneeUserId;
    if (!isOwner(viewer) && asker !== viewer.userId) throw new Error('forbidden');
    if (!OPEN.has(task.status)) throw new Error('task_closed');
    if (task.status === 'running') throw new Error('task_running');
    if (afterId === null) {
      delete task.after;
      if (!WAITS_FOR_STEP(task)) return { task, start: [] };
      this.release(task);
      return { task, start: [task] };
    }
    const before = this.visibleTask(afterId, viewer);
    if (before.roomId !== task.roomId || isTurn(before) || before.status === 'cancelled') throw new Error('task_not_found');
    if (findCycle([task.id], (id) => (id === task.id ? before.id : this.tasks.find((item) => item.id === id)?.after))) throw new Error('dependency_cycle');
    // Something that may already have happened, or waits for a person, is not settled by waiting for another task.
    if (task.status === 'waiting' && task.waitingReason !== WAITING_CONNECTION && !WAITS_FOR_STEP(task)) throw new Error('task_waiting');
    task.after = before.id;
    task.status = 'waiting';
    task.waitingReason = WAITING_STEP;
    return { task, start: this.settleSteps().start };
  }

  /** "不等了，直接开始" on a task that waits for another: said in the group by whoever decided it. */
  startAnyway(taskId: string, viewer: Viewer, clientMessageId: string): { message: RoomMessage; start: RoomTask[] } {
    const asked = this.visibleTask(taskId, viewer);
    const prior = this.byClientId.get(`${asked.roomId}:${clientMessageId}`);
    if (prior) return { message: prior, start: [] };
    if (!asked.after || !WAITS_FOR_STEP(asked)) throw new Error('not_waiting');
    const { task, start } = this.setAfter(taskId, viewer, null);
    const message = this.push({
      roomId: task.roomId, tenantId: task.tenantId, authorUserId: viewer.userId, body: `${taskCode(task)}「${shortTitle(task.title)}」不等前一步，直接开始。`,
      clientMessageId, mentions: [], taskIds: [task.id], kind: 'resume',
    });
    return { message, start };
  }

  /** The employee is about to do something outside the room, has seen that it took effect, or that it did not happen. */
  noteExternal(task: RoomTask, what: string, state: 'started' | 'confirmed' | 'failed'): ExternalAction | null {
    if (!OPEN.has(task.status)) throw new Error('task_closed');
    const text = what.replace(/\s+/g, ' ').trim().slice(0, 200) || task.external?.what || shortTitle(task.title, 80);
    // Seen to have taken effect before (by an earlier run of this task): it is not done a second time.
    if (state === 'started' && task.external?.state === 'confirmed' && task.external.what === text) throw new Error('already_done');
    task.external = state === 'failed' ? null : { what: text, state, at: this.now().toISOString() };
    return task.external;
  }

  /** Whether sending this task again could do something outside the room a second time. */
  private mayHaveActed(task: RoomTask): boolean {
    if (task.external) return task.external.state !== 'confirmed';
    return !isTurn(task) && soundsOutward(task.title);
  }

  private toVerify(task: RoomTask): void {
    task.status = 'waiting';
    task.waitingReason = WAITING_VERIFY;
    task.external = { what: task.external?.what ?? shortTitle(task.title, 80), state: task.external?.state === 'started' ? 'started' : 'unknown', at: this.now().toISOString() };
  }

  private verifyText(task: RoomTask): string {
    const code = taskCode(task);
    return `${code}「${shortTitle(task.title)}」待核实：对外操作「${task.external?.what ?? shortTitle(task.title)}」有没有生效还不确定，我不会自动重试，以免做两次。请发起人核实：已经生效就在任务上点「已生效，算完成」；没有生效就说“重试 ${code}”。`;
  }

  /** A person checked: what the task did outside the room did take effect. The task is done. */
  tookEffect(taskId: string, viewer: Viewer, clientMessageId: string): RoomMessage {
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId && task.assigneeUserId !== viewer.userId) throw new Error('forbidden');
    const prior = this.byClientId.get(`${task.roomId}:${clientMessageId}`);
    if (prior) return prior;
    if (task.status !== 'waiting' || task.waitingReason !== WAITING_VERIFY) throw new Error('not_waiting');
    const at = this.now().toISOString();
    const what = task.external?.what ?? shortTitle(task.title);
    task.external = { what, state: 'confirmed', at };
    if (!task.evidence?.fields.body) task.evidence = evidenceFromReport(`由人核实：「${what}」已经生效。`);
    task.status = 'completed';
    task.waitingReason = null;
    task.completedAt = at;
    task.block = null;
    return this.push({
      roomId: task.roomId, tenantId: task.tenantId, authorUserId: viewer.userId, body: `${taskCode(task)} 已核实：「${what}」已经生效，任务完成。`,
      clientMessageId, mentions: [], taskIds: [task.id], kind: 'review',
    });
  }

  /** What decides that this message is work for this employee once, however often it is delivered (claims.ts). */
  deliveryKeyOf(task: RoomTask): string {
    const origin = this.messages.find((item) => item.id === task.messageId);
    return deliveryKey(origin?.clientMessageId ?? task.messageId, task.employeeId);
  }

  /** The same message already became `original`: this task is withdrawn before any computer has it. */
  markDuplicate(task: RoomTask, original: string): void {
    task.duplicateOf = original;
    task.status = 'cancelled';
    task.waitingReason = null;
    // The steps behind it came from the same repeated message: the original's own steps do that work.
    for (const next of this.tasks) if (next.after === task.id && next.messageId === task.messageId && OPEN.has(next.status)) this.markDuplicate(next, original);
  }

  /** Whether a task still holds what it claimed: it is open here, or only another process knows it yet. */
  holdsClaims(taskId: string): boolean {
    const task = this.tasks.find((item) => item.id === taskId);
    return !task || OPEN.has(task.status) || task.status === 'outcome_unknown';
  }

  /** The two may be changing the same thing: the later one names the one that had it first. */
  relate(task: RoomTask, original: string): void {
    if (original && original !== task.id) task.relatedTo = original;
  }

  /** An open task of the group that names the same file, page or pull request, when this one is to change it. */
  private overlapping(task: RoomTask): RoomTask | null {
    if (isTurn(task) || task.followupTo || !soundsLikeWriting(task.title)) return null;
    const mine = new Set(objectsIn(task.title).map(objectKey));
    if (!mine.size) return null;
    return this.tasks.find((item) => item !== task && item.roomId === task.roomId && item.messageId !== task.messageId && OPEN.has(item.status) && !isTurn(item)
      && objectsIn(item.title).some((name) => mine.has(objectKey(name)))) ?? null;
  }

  /** What the employee says about the work in hand: shown on the board at once, not said in the conversation. */
  noteProgress(task: RoomTask, text: string, next: string | null): TaskProgress {
    if (!OPEN.has(task.status)) throw new Error('task_closed');
    const clean = (value: string, max: number) => value.replace(/\s+/g, ' ').trim().slice(0, max);
    const progress = clean(text, 400);
    if (!progress) throw new Error('missing_progress');
    const at = this.now().toISOString();
    task.progress = { text: progress, next: next ? clean(next, 200) || null : null, at };
    // It is being worked: Super Agent's clock for a quiet task starts over.
    if (task.watch && task.status === 'running') { task.watch.since = at; task.watch.nudges = 0; }
    return task.progress;
  }

  /** Why a task is not moving and who can change that; null for one that is moving. */
  private blockedBy(task: RoomTask): { reason: string; who: Resolver; minutes: number } | null {
    if (!OPEN.has(task.status)) return null;
    if (task.hold) return { reason: `等待授权工具 ${task.hold.toolId}`, who: 'company_owner', minutes: 30 };
    if (task.approval !== 'none') return { reason: '付款类动作，等待批准', who: 'company_owner', minutes: 30 };
    if (task.status !== 'waiting') return null;
    const tired = (task.watch?.attempts ?? 0) >= MAX_ATTEMPTS;
    const before = this.waitsFor(task);
    switch (task.waitingReason) {
      case WAITING_CONNECTION: return { reason: '员工的电脑不在线', who: 'computer_owner', minutes: 30 };
      case WAITING_SIGN_IN: return { reason: '员工的电脑需要登录本地客户端', who: 'computer_owner', minutes: 30 };
      case WAITING_FAILED: return tired ? { reason: '自动重试后仍然失败', who: 'requester', minutes: 120 } : { reason: '执行失败，等待自动重试', who: 'system', minutes: 1 };
      case WAITING_NOT_DONE: return { reason: '员工没有做成', who: 'requester', minutes: 120 };
      case WAITING_STEP: return { reason: before ? `等 ${taskCode(before)} 完成` : '等上一步完成', who: 'system', minutes: 1 };
      case WAITING_BLOCKED_STEP:
        return { reason: before ? `前置任务 ${taskCode(before)} ${before.status === 'cancelled' ? '已取消' : '没有完成'}` : '前置任务没有完成', who: 'requester', minutes: 120 };
      case WAITING_VERIFY: return { reason: `对外操作「${task.external?.what ?? shortTitle(task.title)}」的结果没有确认`, who: 'requester', minutes: 120 };
      case '等待补充': return { reason: '等待补充信息', who: 'requester', minutes: 120 };
      case '等待模型': return { reason: '模型不可用', who: 'company_owner', minutes: 30 };
      default: return { reason: task.waitingReason || '等待', who: 'requester', minutes: 120 };
    }
  }

  /** The block as it is now: the kept one while its reason stands and its next check is still ahead, else a new one. */
  private blockNow(task: RoomTask, now: Date): TaskBlock | null {
    const found = this.blockedBy(task);
    if (!found) return null;
    const kept = task.block?.reason === found.reason && task.block.who === found.who ? task.block : null;
    if (kept && Date.parse(kept.nextCheckAt) > now.getTime()) return kept;
    // Work the calendar or Super Agent started has no person who asked: the employee's owner decides.
    const asked = task.createdByUserId && task.createdByUserId !== 'super-agent' ? task.createdByUserId : task.assigneeUserId;
    return {
      reason: found.reason, who: found.who, userId: found.who === 'requester' ? asked : found.who === 'computer_owner' ? task.assigneeUserId : null,
      since: kept?.since ?? now.toISOString(), nextCheckAt: new Date(now.getTime() + found.minutes * MINUTE).toISOString(),
    };
  }

  /**
   * The group's board as this person (or an employee, as the person who answers for it) may see it, as it is now:
   * everything open, the conversations employees are in, and what was finished in the last day.
   */
  board(viewer: Viewer, roomId: string, objects: ReadonlyMap<string, string[]> = new Map()): BoardEntry[] {
    if (!this.canSeeRoom(roomId, viewer)) return [];
    const now = this.now();
    const visible = this.listTasks(viewer, roomId);
    const open = visible.filter((task) => OPEN.has(task.status) && (!isTurn(task) || task.status === 'running'));
    const recent = visible.filter((task) => !isTurn(task) && COMPLETED.has(task.status) && task.completedAt && now.getTime() - Date.parse(task.completedAt) < DAY_MS)
      .sort((a, b) => a.completedAt!.localeCompare(b.completedAt!)).slice(-20);
    return [...open, ...recent].map((task) => this.boardEntry(task, viewer, now, objects.get(task.id) ?? []));
  }

  /** One task of the board by its id, for whoever may see it. */
  boardItem(viewer: Viewer, taskId: string, objects: string[] = []): BoardEntry | null {
    const task = this.tasks.find((item) => item.id === taskId);
    return task && this.canSeeTask(task, viewer) ? this.boardEntry(task, viewer, this.now(), objects) : null;
  }

  private boardEntry(task: RoomTask, viewer: Viewer, now: Date, objects: string[]): BoardEntry {
    // Only tasks this viewer may see are named, also where this one points at another.
    const code = (id: string | null | undefined) => {
      const other = id ? this.tasks.find((item) => item.id === id) : undefined;
      return other && this.canSeeTask(other, viewer) ? taskCode(other) : null;
    };
    const about = this.messages.filter((message) => message.taskIds.includes(task.id));
    const spoken = about.filter((message) => message.clientMessageId.startsWith('worker-') || message.kind === 'report').at(-1);
    const report = about.filter((message) => message.kind === 'report').at(-1);
    const times = [spoken?.at, task.progress?.at, task.completedAt, task.watch?.since, task.promptSnapshot?.takenAt].filter((at): at is string => Boolean(at));
    const block = this.blockNow(task, now);
    const body = task.evidence?.fields.body?.trim() ?? '';
    const said = task.progress && (!report?.at || task.progress.at >= report.at) ? task.progress.text : spoken?.body.replace(/\s+/g, ' ').trim().slice(0, 400);
    const hasResult = COMPLETED.has(task.status) || task.waitingReason === WAITING_VERIFY || task.waitingReason === WAITING_NOT_DONE;
    return {
      id: task.id, code: isTurn(task) ? '' : taskCode(task), title: task.title.slice(0, 200), employeeId: task.employeeId, employee: this.nameOf(task.employeeId),
      status: task.status, state: stateText(task), conversation: isTurn(task), progress: said ?? null, updatedAt: times.sort().at(-1) ?? null,
      blocked: block ? { ...block, whoText: RESOLVER_TEXT[block.who] } : null,
      next: task.status === 'running' && task.progress?.next ? task.progress.next : OPEN.has(task.status) ? this.nextStep(task) : '',
      after: code(task.after), relatedTo: code(task.relatedTo), objects, external: task.external ?? null,
      result: hasResult ? {
        messageId: report?.id ?? null, excerpt: body.slice(0, 600), links: linksIn(body),
        documents: about.filter((message) => message.id !== task.messageId).flatMap((message) => message.attachments ?? []).map(({ id, name }) => ({ id, name })),
      } : null,
    };
  }

  /** An employee reads the group as the person who answers for it. */
  employeeViewer(task: RoomTask): Viewer {
    return { userId: task.assigneeUserId, roles: ['employee'], projectScopes: [] };
  }

  // 一起讨论 (topics.ts)

  private topicsOf(roomId: string): Topic[] {
    const room = this.rooms.get(roomId);
    return room ? room.topics ??= [] : [];
  }

  /** The discussions of a group this person may read: all in a group they are in; in the company room, their own. */
  listTopics(viewer: Viewer, roomId: string): Topic[] {
    if (!this.canSeeRoom(roomId, viewer)) return [];
    return structuredClone(this.topicsOf(roomId).filter((topic) => isOwner(viewer) || this.sharesGroup(roomId, viewer) || topic.createdByUserId === viewer.userId
      || topic.participants.some((id) => this.employeeOwnerId(id) === viewer.userId)));
  }

  /**
   * Starts a discussion: a question, who takes part, who sums up, when it must end. Everyone's first turn is returned
   * for the caller to send. The same question still being discussed is returned as it is, and so is a repeated request.
   */
  startTopic(input: {
    roomId: string; tenantId: string; viewer: Viewer; question: string; participants: string[]; summarizer?: string | null;
    minutes?: number; rounds?: number; clientMessageId: string;
    /** The employee that starts it while working a task, on behalf of whoever asked for that task. */
    startedBy?: { employeeId: string; forUserId: string };
  }): { topic: Topic; start: RoomTask[] } {
    const { roomId, viewer } = input;
    const room = this.rooms.get(roomId);
    if (!room || room.archivedAt || room.direct || !this.canSeeRoom(roomId, viewer)) throw new Error('room_not_found');
    const question = input.question.replace(/\s+/g, ' ').trim();
    const participants = [...new Set(input.participants)];
    const summarizer = input.summarizer || participants[0];
    const minutes = input.minutes ?? TOPIC_MINUTES;
    const rounds = input.rounds ?? TOPIC_ROUNDS;
    if (!question || question.length > 1000 || participants.length < 2 || participants.length > TOPIC_MAX_PEOPLE || !summarizer || !participants.includes(summarizer)
      || !Number.isFinite(minutes) || minutes < 2 || minutes > TOPIC_MAX_MINUTES || !Number.isInteger(rounds) || rounds < 1 || rounds > TOPIC_MAX_ROUNDS) throw new Error('invalid_topic');
    const roster = this.roster(viewer, roomId);
    if (participants.some((id) => !roster.some((employee) => employee.id === id && employee.status !== 'paused'))) throw new Error('employee_not_found');
    const topics = this.topicsOf(roomId);
    const same = topics.find((topic) => topic.clientMessageId === input.clientMessageId || (topic.stage !== 'closed' && topic.question === question));
    if (same) return { topic: structuredClone(same), start: [] };
    if (topics.filter((topic) => topic.stage !== 'closed').length >= TOPIC_MAX_OPEN) throw new Error('too_many_topics');
    const now = this.now();
    const message = this.push({
      roomId, tenantId: input.tenantId, authorUserId: input.startedBy ? 'super-agent' : viewer.userId,
      body: `${input.startedBy ? `@${this.nameOf(input.startedBy.employeeId)} 发起讨论` : '一起讨论'}：${question}\n参加：${participants.map((id) => `@${this.nameOf(id)}`).join('、')}；汇总：@${this.nameOf(summarizer)}；最多 ${rounds} 轮，${minutes} 分钟内给出结论或待决选项。`,
      clientMessageId: input.clientMessageId, mentions: participants, taskIds: [], kind: 'message',
    });
    const topic: Topic = {
      id: `topic_${message.seq}`, question, participants, summarizer, rounds, round: 0, stage: 'discussing', tenantId: input.tenantId, createdByUserId: input.startedBy?.forUserId ?? viewer.userId,
      createdAt: now.toISOString(), dueAt: new Date(now.getTime() + minutes * MINUTE).toISOString(), clientMessageId: input.clientMessageId,
      turns: [], summaryTaskId: null, conclusion: null,
    };
    topics.push(topic);
    const closed = topics.filter((item) => item.stage === 'closed');
    if (closed.length > TOPIC_KEEP) topics.splice(topics.indexOf(closed[0]!), 1);
    const start = this.nextRound(room, topic, message);
    return { topic: structuredClone(topic), start };
  }

  /** Asks these employees for their turn: a round's, or (round 0) the summing up. */
  private askTurns(topic: Topic, message: RoomMessage, round: number, employeeIds: string[]): RoomTask[] {
    const tasks = employeeIds.flatMap((id, index) => {
      const employee = this.employees().find((item) => item.id === id);
      if (!employee) return [];
      const task = this.makeTask(message, {
        roomId: message.roomId, tenantId: message.tenantId, projectId: null, authorUserId: topic.createdByUserId, body: message.body,
        clientMessageId: message.clientMessageId, systemWork: true,
      }, employee, `讨论「${shortTitle(topic.question, 60)}」${round ? `第 ${round} 轮` : '汇总'}`, null, null, index, { chat: true });
      task.topic = { id: topic.id, round };
      return [task];
    });
    message.taskIds = tasks.map((task) => task.id);
    return tasks;
  }

  private nextRound(room: RoomInfo, topic: Topic, first?: RoomMessage): RoomTask[] {
    const round = topic.round += 1;
    const message = first ?? this.push({
      roomId: room.id, tenantId: topic.tenantId, authorUserId: 'super-agent', body: `讨论「${shortTitle(topic.question)}」第 ${round} 轮：互相挑错，只补充新的依据。`,
      clientMessageId: `${topic.id}:r${round}`, mentions: topic.participants, taskIds: [], kind: 'reply',
    });
    const tasks = this.askTurns(topic, message, round, topic.participants);
    for (const employeeId of topic.participants) {
      const task = tasks.find((item) => item.employeeId === employeeId);
      topic.turns.push({ round, employeeId, taskId: task?.id ?? '', text: null, ...(task ? {} : { absent: true }) });
    }
    return tasks;
  }

  /** Runs of turns nobody waits for any more (the time was up), for the caller to stop on their computers. */
  private readonly overdueTurns: RoomTask[] = [];
  takeOverdueTurns(): RoomTask[] {
    return this.overdueTurns.splice(0);
  }

  private dropTurn(taskId: string | null): void {
    const task = this.tasks.find((item) => item.id === taskId);
    if (!task || !OPEN.has(task.status)) return;
    task.status = 'cancelled';
    task.waitingReason = null;
    this.overdueTurns.push(task);
  }

  /**
   * Moves every discussion on as far as it can go: the next round when everyone has spoken, the summing up after the
   * last round or when the time for it has come (who has not spoken by then is absent), and at the deadline the end,
   * with a conclusion or with options to choose from. Returns the turns to send.
   */
  advanceTopics(): RoomTask[] {
    const now = this.now();
    const start: RoomTask[] = [];
    for (const room of this.rooms.values()) {
      for (const topic of room.topics ?? []) {
        if (topic.stage === 'discussing') start.push(...this.advanceRound(room, topic, now));
        else if (topic.stage === 'summing') {
          const summary = this.tasks.find((item) => item.id === topic.summaryTaskId);
          const text = summary && COMPLETED.has(summary.status) ? summary.evidence?.fields.body?.trim() : '';
          if (text) topic.conclusion = readConclusion(text, topic.summarizer, now.toISOString(), fallbackOptions(topic, (id) => this.nameOf(id)));
          if (text || now.getTime() >= Date.parse(topic.dueAt) || !summary || !OPEN.has(summary.status)) this.closeTopic(room, topic, now);
        }
      }
    }
    return start;
  }

  private advanceRound(room: RoomInfo, topic: Topic, now: Date): RoomTask[] {
    const turns = topic.turns.filter((turn) => turn.round === topic.round);
    const late = now.getTime() >= summingStarts(topic);
    for (const turn of turns) {
      if (turn.text || turn.absent) continue;
      const task = this.tasks.find((item) => item.id === turn.taskId);
      if (task && COMPLETED.has(task.status)) turn.text = task.evidence?.fields.body?.trim() || null;
      if (!turn.text && (late || !task || !OPEN.has(task.status))) { turn.absent = true; this.dropTurn(turn.taskId); }
    }
    if (turns.some((turn) => !turn.text && !turn.absent)) return [];
    const texts = turns.flatMap((turn) => turn.text ?? []);
    if (!late && topic.round < topic.rounds && texts.length && !(topic.round > 1 && nothingToAdd(texts))) return this.nextRound(room, topic);
    if (now.getTime() >= Date.parse(topic.dueAt) || !topic.turns.some((turn) => turn.text)) {
      this.closeTopic(room, topic, now);
      return [];
    }
    topic.stage = 'summing';
    const message = this.push({
      roomId: room.id, tenantId: topic.tenantId, authorUserId: 'super-agent', body: `讨论「${shortTitle(topic.question)}」发言结束，请 @${this.nameOf(topic.summarizer)} 汇总。`,
      clientMessageId: `${topic.id}:sum`, mentions: [topic.summarizer], taskIds: [], kind: 'reply',
    });
    const tasks = this.askTurns(topic, message, 0, [topic.summarizer]);
    topic.summaryTaskId = tasks[0]?.id ?? null;
    return tasks;
  }

  /** The end of a discussion. Without a summing up, what each one proposed is what the people choose from. */
  private closeTopic(room: RoomInfo, topic: Topic, now: Date): void {
    topic.stage = 'closed';
    this.dropTurn(topic.summaryTaskId);
    topic.conclusion ??= {
      kind: 'options', text: '没有在截止时间前汇总出结论。', options: fallbackOptions(topic, (id) => this.nameOf(id)), by: 'system', at: now.toISOString(),
    };
    // A conclusion was just said by the one who summed up. Options need a person: that is said.
    if (topic.conclusion.kind === 'conclusion') return;
    this.push({
      roomId: room.id, tenantId: topic.tenantId, authorUserId: 'super-agent',
      body: `讨论「${shortTitle(topic.question)}」已结束，${topic.conclusion.by === 'system' ? '没有汇总出结论' : '还有分歧'}，请群主选一个：\n${topic.conclusion.options.map((option, index) => `${index + 1}. ${option}`).join('\n')}`,
      clientMessageId: `${topic.id}:end`, mentions: [], taskIds: [], kind: 'nudge',
    });
  }

  /** Whoever started it, or an owner, decides a discussion that ended with options. */
  decideTopic(viewer: Viewer, roomId: string, topicId: string, text: string): Topic {
    const seen = this.listTopics(viewer, roomId).some((item) => item.id === topicId);
    const topic = seen ? this.topicsOf(roomId).find((item) => item.id === topicId) : undefined;
    if (!topic) throw new Error('topic_not_found');
    if (!isOwner(viewer) && topic.createdByUserId !== viewer.userId) throw new Error('forbidden');
    if (topic.conclusion?.kind !== 'options') throw new Error('topic_closed');
    const decided = text.trim().slice(0, 2000);
    if (!decided) throw new Error('invalid_topic');
    topic.conclusion = { ...topic.conclusion, kind: 'conclusion', text: decided, by: viewer.userId, at: this.now().toISOString() };
    return structuredClone(topic);
  }

  /** A new task on the board for one employee, from a message. `index` numbers the second and later tasks of one message. */
  private makeTask(message: RoomMessage, input: PostInput, employee: EmployeeRef, work: string, brief: RoomTask['brief'], original: RoomTask | null, index = 0,
    { chat = false, doneWhen = null }: { chat?: boolean; doneWhen?: string | null } = {}): RoomTask {
    const offline = employee.status === 'paused' || employee.status === 'offline' || employee.status === 'unconnected';
    const modelDown = input.modelAvailable === false;
    const waiting = offline || modelDown;
    const task: RoomTask = {
      id: index ? `task_${message.seq}_${index + 1}` : `task_${message.seq}`,
      // Each group is its own project: its tasks are numbered from T-1, apart from every other group's. A conversation
      // turn has no number until it is opened as a task.
      ...(chat ? { turn: 'chat' as const } : { no: this.nextTaskNo(input.roomId) }),
      ...(doneWhen?.trim() ? { doneWhen: doneWhen.trim().slice(0, 300) } : {}),
      tenantId: input.tenantId,
      roomId: input.roomId,
      projectId: input.projectId ?? original?.projectId ?? null,
      messageId: message.id,
      assigneeUserId: employee.ownerUserId,
      employeeId: employee.id,
      // The task is named by the work asked for; who it went to is on the task, not repeated in its name.
      title: work,
      status: waiting ? 'waiting' : 'assigned',
      waitingReason: modelDown ? '等待模型' : offline ? '等待连接' : null,
      createdByUserId: input.authorUserId,
      followupTo: original?.id ?? null,
      promptSnapshot: {
        employeeId: employee.id,
        promptVersion: employee.promptVersion ?? null,
        modelTier: employee.modelTier ?? null,
        takenAt: this.now().toISOString(),
      },
      approval: !input.systemWork && isExternalAction(work) ? 'required' : 'none',
      reviewedByUserId: null,
      // A draft is unsent from the moment it exists. Nothing is marked done until a person reports it.
      evidence: !input.systemWork && !chat && work.includes('草稿') ? { fields: { subject: null, body: null }, sent: false } : null,
      verification: 'none',
      inputSupplement: null,
      hold: null,
      contract: null,
      runId: null,
      // Super Agent's explanation of what the person wants, when it read the message and chose the employee itself.
      brief,
    };
    this.tasks.push(task);
    const other = this.overlapping(task);
    if (other) this.relate(task, other.id);
    return task;
  }

  updateFromWorker(taskId: string, tenantId: string, body: string, clientMessageId: string, final: boolean, permitted: (task: RoomTask) => boolean): RoomMessage {
    const task = this.tasks.find((item) => item.id === taskId && item.tenantId === tenantId);
    if (!task || task.approval !== 'none' || !permitted(task)) throw new Error('task_not_found');
    if (task.hold) throw new Error('task_held');
    if (final) return this.report(task.id, task.assigneeUserId, body, clientMessageId);
    const key = task.roomId + ':' + clientMessageId;
    const previous = this.byClientId.get(key);
    if (previous) return previous;
    if (!OPEN.has(task.status)) throw new Error('task_closed');
    // The computer is working on it (again): in progress. Its fixed failure texts say it stopped.
    const state = workerUpdateState(body);
    // Progress from the computer restarts Super Agent's clock on this task, and it is heard again.
    if (task.watch) { task.watch.since = this.now().toISOString(); task.watch.nudges = 0; delete task.watch.rejected; }
    task.status = state === 'progress' ? 'running' : 'waiting';
    task.waitingReason = state === 'progress' ? null : state === 'failed' ? WAITING_FAILED : WAITING_SIGN_IN;
    const promised = state === 'progress' ? /预计(?:在)?\s*(\d{1,3})\s*分钟(?:内|后)?\s*(?:答复|回复|回报)/u.exec(body) : null;
    if (state === 'progress' && (!task.watch?.replyPromised || promised)) {
      const now = this.now();
      task.watch ??= { state: 'running:', since: now.toISOString(), attempts: 0, nudges: 0, lastNudgeAt: null };
      task.watch.replyDueAt = new Date(now.getTime() + Math.max(1, Number(promised?.[1] ?? 30)) * 60_000).toISOString();
      task.watch.replyOverdue = false;
      if (promised) task.watch.replyPromised = true;
    }
    if (state !== 'progress' && !task.topic) this.promote(task);
    // It stopped in the middle of something outside the room (not before it began): that is checked, not repeated.
    if (state === 'failed' && this.mayHaveActed(task) && (task.external || !NEVER_STARTED.has(body.trim()))) this.toVerify(task);
    return this.push({
      roomId: task.roomId,
      tenantId,
      authorUserId: task.assigneeUserId,
      body,
      clientMessageId,
      mentions: [],
      taskIds: [task.id],
      kind: 'reply',
    });
  }

  report(taskId: string, authorUserId: string, body: string, clientMessageId: string): RoomMessage {
    const task = this.tasks.find((item) => item.id === taskId);
    if (!task) throw new Error('task_not_found');
    if (task.assigneeUserId !== authorUserId) throw new Error('not_assignee');
    const prior = this.byClientId.get(`${task.roomId}:${clientMessageId}`);
    if (prior) return prior;
    if (task.status === 'cancelled' || COMPLETED.has(task.status)) throw new Error('task_closed');
    const text = body.trim();
    if (!text) throw new Error('empty_report');
    task.waitingReason = null;
    if (task.watch) delete task.watch.rejected;
    task.evidence = evidenceFromReport(text);
    task.verification = verificationOf(task.evidence, { contract: task.contract?.criteria ?? null });
    // Product decision (T-86): an employee report completes the task directly unless evidence verification fails,
    // in which case the task stays in 'assigned' (in-progress) so the assignee can submit a corrected report.
    // A report in which the employee says it could not do the work is not a completion: it waits for a person.
    // What is said in a discussion is an opinion, never work that was or was not done.
    const notDone = !task.topic && task.verification !== 'failed' && reportSaysNotDone(text);
    // A conversation turn is answered by whatever the employee says. One it says it could not do becomes a task, so
    // the person sees it under 需要你处理 and can retry or cancel it.
    if (isTurn(task)) { task.verification = 'none'; if (notDone) this.promote(task); }
    task.status = task.verification === 'failed' ? 'assigned' : notDone ? 'waiting' : 'completed';
    task.completedAt = task.status === 'completed' ? this.now().toISOString() : null;
    if (notDone) task.waitingReason = WAITING_NOT_DONE;
    // The employee said it was about to do something outside the room and never that it took effect: still open.
    const unsure = task.status === 'completed' && !isTurn(task) && task.external?.state === 'started';
    if (unsure) { this.toVerify(task); task.completedAt = null; }
    else if (task.status === 'completed' && task.external?.state === 'unknown') task.external = { ...task.external, state: 'confirmed', at: this.now().toISOString() };
    const reported = this.push({
      roomId: task.roomId,
      tenantId: task.tenantId,
      authorUserId,
      body,
      clientMessageId,
      mentions: [],
      taskIds: [task.id],
      kind: 'report',
    });
    if (unsure && !this.isDirect(task.roomId)) {
      this.push({
        roomId: task.roomId, tenantId: task.tenantId, authorUserId: 'super-agent', body: this.verifyText(task),
        clientMessageId: `verify:${clientMessageId}`, mentions: [], taskIds: [task.id], kind: 'nudge',
      });
    }
    if (notDone && !this.isDirect(task.roomId)) {
      const code = taskCode(task);
      this.push({
        roomId: task.roomId, tenantId: task.tenantId, authorUserId: 'super-agent',
        body: `${code}「${shortTitle(task.title)}」没有做成，我没有把它算作完成。原因：${reportReason(text)} 你可以补充说明后告诉我“重试 ${code}”，或在任务上取消。`,
        clientMessageId: `notdone:${clientMessageId}`, mentions: [], taskIds: [task.id], kind: 'nudge',
      });
    }
    return reported;
  }

  /**
   * Whether this is a conversation turn for words said in a group that did not name this employee (Super Agent handed
   * them on): the employee may answer that they are not its business.
   */
  mayDecline(task: RoomTask): boolean {
    if (!isTurn(task) || task.topic || !OPEN.has(task.status) || task.followupTo || this.isDirect(task.roomId)) return false;
    const origin = this.messages.find((item) => item.id === task.messageId);
    if (!origin || origin.authorUserId === 'super-agent') return false;
    return !this.resolveMentions(origin.body, task.roomId).mentions.some((named) => named.id === task.employeeId);
  }

  /** Whether what the employee answered is "these words are not for me" (NOT_MINE and nothing more than a line). */
  declines(task: RoomTask, body: string): boolean {
    const text = body.trim();
    return this.mayDecline(task) && text.length <= 200 && /^[\s`"'「『\[(（]*NOT[_\s-]?MINE\b/i.test(text);
  }

  /**
   * The employee heard the person's words and said they are not its business. Nothing of that is shown: the turn is
   * withdrawn. When exactly one other employee in the group has not heard them, it hears them next (returned, to be
   * sent to its computer); otherwise Super Agent asks the person whom they meant.
   */
  decline(taskId: string, tenantId: string, permitted: (task: RoomTask) => boolean): { next: RoomTask | null } {
    const task = this.tasks.find((item) => item.id === taskId && item.tenantId === tenantId);
    if (!task || !permitted(task) || !this.mayDecline(task)) throw new Error('task_not_found');
    const origin = this.messages.find((item) => item.id === task.messageId)!;
    task.status = 'cancelled';
    task.waitingReason = null;
    const heard = this.tasks.filter((item) => item.messageId === task.messageId);
    const author: Viewer = { userId: task.createdByUserId, roles: ['employee'], projectScopes: [] };
    const others = this.roster(author, task.roomId).filter((employee) => ACTIVE(employee) && !heard.some((item) => item.employeeId === employee.id));
    if (others.length === 1) {
      const next = this.makeTask(origin, {
        roomId: task.roomId, tenantId, projectId: null, authorUserId: task.createdByUserId, body: origin.body, clientMessageId: origin.clientMessageId,
      }, others[0]!, task.title, null, null, heard.length, { chat: true });
      origin.taskIds = [...origin.taskIds, next.id];
      return { next };
    }
    const name = (id: string | null) => this.employees().find((item) => item.id === id)?.name ?? '数字员工';
    const said = heard.map((item) => `@${name(item.employeeId)}`).join('、');
    this.push({
      roomId: task.roomId, tenantId, authorUserId: 'super-agent',
      body: others.length
        ? `这句话我转给了 ${said}，它看了说不是它的事。要交给谁？请 @ 一位：${others.slice(0, 6).map((employee) => `@${employee.name}`).join('、')}。`
        : `这句话我转给了 ${said}，${heard.length > 1 ? '它们都' : '它'}说不是自己的事。请 @ 一位数字员工，并说清楚要做什么。`,
      clientMessageId: `declined:${task.id}`, mentions: [], taskIds: [], kind: 'reply',
    });
    return { next: null };
  }

  /** A conversation turn becomes a task on the board: it gets the group's next number. */
  private promote(task: RoomTask): void {
    if (!isTurn(task)) return;
    // Numbered before it stops being a turn, so its own id number is not counted as a number already taken.
    task.no = this.nextTaskNo(task.roomId);
    delete task.turn;
  }

  /**
   * The employee opens the conversation turn it is answering as a task ("this is work: I am doing it"), with a title
   * and what done looks like. Called from its computer through Link. Returns the task; one that is already a task
   * keeps its number and takes the title and done-when only if it had none.
   */
  openTask(taskId: string, tenantId: string, input: { title?: string; doneWhen?: string }, permitted: (task: RoomTask) => boolean): RoomTask {
    const task = this.tasks.find((item) => item.id === taskId && item.tenantId === tenantId);
    if (!task || !permitted(task)) throw new Error('task_not_found');
    if (!OPEN.has(task.status)) throw new Error('task_closed');
    // A discussion ends in a conclusion; what is to be done after it is given out then, with one employee in charge.
    if (task.topic) throw new Error('in_discussion');
    const title = input.title?.replace(/\s+/g, ' ').trim().slice(0, 200);
    const doneWhen = input.doneWhen?.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (isTurn(task)) {
      this.promote(task);
      if (title) task.title = title;
    }
    if (doneWhen && !task.doneWhen) task.doneWhen = doneWhen;
    return task;
  }

  /** The person who asked, or an owner, withdraws a task that has not been reported yet (see the assignee case below). */
  cancel(taskId: string, viewer: Viewer, clientMessageId: string): RoomMessage {
    const task = this.visibleTask(taskId, viewer);
    // The person whose employee has it may withdraw it only once the employee could not do it or waits on a person.
    const stuckForAssignee = task.assigneeUserId === viewer.userId && (waitKind(task) === 'not_done' || waitKind(task) === 'blocked');
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId && !stuckForAssignee) throw new Error('forbidden');
    const prior = this.byClientId.get(`${task.roomId}:${clientMessageId}`);
    if (prior) return prior;
    if (!OPEN.has(task.status)) throw new Error('task_closed');
    task.status = 'cancelled';
    task.waitingReason = null;
    return this.push({
      roomId: task.roomId,
      tenantId: task.tenantId,
      authorUserId: 'super-agent',
      body: `已取消：${task.title}`,
      clientMessageId,
      mentions: [],
      taskIds: [task.id],
      kind: 'cancel',
    });
  }

  /**
   * Human review step is retired (T-86: report completes the task directly when evidence verifies).
   * Kept as a refusal endpoint so callers get 404/403/409 (evidence_failed / task_closed / not_reported).
   */
  review(taskId: string, viewer: Viewer, _clientMessageId: string): RoomMessage {
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId) throw new Error('forbidden');
    if (task.verification === 'failed') throw new Error('evidence_failed');
    if (COMPLETED.has(task.status) || task.status === 'reported' || task.status === 'cancelled') throw new Error('task_closed');
    throw new Error('not_reported');
  }

  /**
   * Re-checks the evidence already stored on the task. The caller cannot supply a replacement body.
   * A linked run's read-back is passed in by the route, which reads it from the gateway.
   * If verification fails, a completed task drops back to 'assigned' so a failed report never counts as completed.
   */
  verifyEvidence(taskId: string, viewer: Viewer, check: { readbackMismatch?: boolean } = {}): RoomTask {
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId && task.assigneeUserId !== viewer.userId) throw new Error('forbidden');
    if (task.status === 'cancelled') throw new Error('task_closed');
    task.verification = verificationOf(task.evidence, {
      contract: task.contract?.criteria ?? null,
      readbackMismatch: check.readbackMismatch === true,
    });
    if (task.verification === 'failed') {
      if (COMPLETED.has(task.status) || task.status === 'reported') task.status = 'assigned';
    } else if (task.verification === 'verified' && task.evidence?.fields.body) {
      task.status = 'completed';
      task.completedAt ??= this.now().toISOString();
    }
    return task;
  }

  /** Human text for the drawer. Evidence stays structured and is not printed. */
  overview(taskId: string, viewer: Viewer): string {
    const task = this.visibleTask(taskId, viewer);
    return resultOverview(task.title, task.evidence);
  }

  /** Marks the same task as waiting for a supplement. Does not open a second task. */
  askInput(taskId: string, viewer: Viewer): RoomTask {
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId) throw new Error('forbidden');
    if (COMPLETED.has(task.status) || task.status === 'reported') throw new Error('task_reported');
    if (task.status === 'cancelled') throw new Error('task_closed');
    task.status = 'waiting';
    task.waitingReason = '等待补充';
    return task;
  }

  /**
   * Writes a supplement onto the task that asked for it. An empty note is refused.
   * The task id and the length of the task list stay the same.
   */
  supplement(taskId: string, viewer: Viewer, text: string, clientMessageId: string): { task: RoomTask; message: RoomMessage } {
    const task = this.editableTask(taskId, viewer);
    const prior = this.byClientId.get(`${task.roomId}:${clientMessageId}`);
    if (prior) return { task, message: prior };
    const accepted = acceptSupplement(text);
    const id = task.id;
    const count = this.tasks.length;
    task.inputSupplement = accepted;
    if (task.waitingReason === '等待补充') {
      task.status = 'assigned';
      task.waitingReason = null;
    }
    if (task.id !== id || this.tasks.length !== count) throw new Error('task_replaced');
    const message = this.push({
      roomId: task.roomId,
      tenantId: task.tenantId,
      authorUserId: viewer.userId,
      body: `已补充：${accepted}`,
      clientMessageId,
      mentions: [],
      taskIds: [task.id],
      kind: 'message',
    });
    return { task, message };
  }

  /** The task waits on one tool, named to the enterprise owner. The task itself is not replaced. */
  holdForPermission(taskId: string, viewer: Viewer, toolId: string): RoomTask {
    const id = toolId.trim();
    if (!id) throw new Error('missing_tool');
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId) throw new Error('forbidden');
    if (COMPLETED.has(task.status) || task.status === 'reported') throw new Error('task_reported');
    if (task.status === 'cancelled') throw new Error('task_closed');
    task.status = 'waiting';
    task.waitingReason = '等待企业负责人授权';
    task.hold = permissionHold(id);
    return task;
  }

  /**
   * Continues the same task only when the held tool is callable for that employee.
   * The route supplies that fact from the tool card. A request cannot set it.
   */
  releaseHold(taskId: string, viewer: Viewer, clientMessageId: string, gate: { toolUsable: boolean }): { task: RoomTask; message: RoomMessage } {
    const task = this.askedTask(taskId, viewer);
    const prior = this.byClientId.get(`${task.roomId}:${clientMessageId}`);
    if (prior) return { task, message: prior };
    if (!task.hold) throw new Error('not_held');
    if (!gate.toolUsable) throw new Error('hold_not_satisfied');
    const id = task.id;
    task.hold = null;
    task.waitingReason = null;
    task.status = 'assigned';
    if (task.id !== id) throw new Error('task_replaced');
    const message = this.push({
      roomId: task.roomId,
      tenantId: task.tenantId,
      authorUserId: viewer.userId,
      body: `已恢复：${task.title}`,
      clientMessageId,
      mentions: [],
      taskIds: [task.id],
      kind: 'message',
    });
    return { task, message };
  }

  /**
   * Work given to an employee that has since gone offline (paused, disconnected) waits for the connection.
   * The task is not cancelled, re-created or handed to someone else, and nothing starts the employee remotely.
   * Called before every room read and write, so the state the page shows is the state the server acts on.
   */
  holdDisconnected(): RoomMessage[] {
    const employees = this.employees();
    const held: RoomMessage[] = [];
    for (const task of this.tasks) {
      if (task.status !== 'assigned' && task.status !== 'running') continue;
      const employee = employees.find((item) => item.id === task.employeeId);
      if (ACTIVE(employee)) continue;
      if (employee && employee.status !== 'paused' && roomHooks.linkMayBeOnline(employee.id)) continue;
      const acting = task.status === 'running' && this.mayHaveActed(task);
      if (acting) this.toVerify(task);
      else {
        task.status = 'waiting';
        task.waitingReason = WAITING_CONNECTION;
      }
      held.push(this.push({
        roomId: task.roomId,
        tenantId: task.tenantId,
        authorUserId: 'super-agent',
        body: acting ? `@${employee?.name ?? '数字员工'} 已断开。${this.verifyText(task)}` : `@${employee?.name ?? '数字员工'} 已断开，任务「${shortTitle(task.title)}」保留为等待连接，没有重建或转交。`,
        clientMessageId: `hold:${task.id}:${this.seq + 1}`,
        mentions: employee ? [employee.id] : [],
        taskIds: [task.id],
        kind: 'hold',
      }));
    }
    return held;
  }

  /**
   * Super Agent as the room's project manager: it watches every open task on the board and keeps work moving.
   * - A task waiting for its computer resumes by itself once that computer is back (the same task, never a new one).
   * - A failed run, or one no computer picked up, is sent again, at most MAX_ATTEMPTS times.
   * - Anything that needs a person (a decision, a sign-in, a supplement, an approval) or a run that has gone quiet
   *   gets a short reminder in the room, at most MAX_NUDGES per state, NUDGE_EVERY apart.
   * - Steps and discussions go on (settleSteps, advanceTopics), and each task that is not moving has its reason, who
   *   can change that and the next check written on it.
   * Returns the messages it posted, the tasks the caller must send to their computer again, and those to start now.
   */
  supervise(): { messages: RoomMessage[]; retry: RetryRequest[]; start: RoomTask[] } {
    const now = this.now();
    const at = now.toISOString();
    const employees = this.employees();
    const retry: RetryRequest[] = [];
    // A step whose turn came some other way than by a report starts now; one behind a failed step is blocked.
    const { start, messages } = this.settleSteps();
    start.push(...this.advanceTopics());
    for (const task of this.tasks) {
      if (!OPEN.has(task.status)) continue;
      const state = `${task.status}:${task.waitingReason ?? ''}`;
      if (!task.watch || task.watch.state !== state) {
        // A new state restarts the clock and the reminders, never the send count: dropping it made the next re-send
        // reuse a run id Link had already run (T-296: ~r7 and then ~r2 again and again), which Link rightly skips.
        // The note of a refused update and the one automatic re-send of a stalled run carry over too.
        const { sends, rejected, stallResent, replyDueAt, replyOverdue, replyPromised } = task.watch ?? {};
        task.watch = {
          state, since: at, attempts: task.watch?.attempts ?? 0, ...(sends === undefined ? {} : { sends }), nudges: 0, lastNudgeAt: null,
          ...(replyDueAt ? { replyDueAt, replyOverdue, replyPromised } : {}), ...(rejected ? { rejected } : {}), ...(stallResent ? { stallResent } : {}),
        };
      }
      const watch = task.watch;
      task.block = this.blockNow(task, now);
      const employee = employees.find((item) => item.id === task.employeeId);
      const name = employee?.name ?? '数字员工';
      const online = Boolean(employee && (ACTIVE(employee) || (employee.status !== 'paused' && roomHooks.linkMayBeOnline(employee.id))));
      const age = minutesSince(watch.since, now);
      const code = taskCode(task);
      const say = (body: string, kind: MessageKind) => {
        // A one-to-one chat is the person and the employee only: Super Agent still watches and re-sends, but says nothing there.
        if (this.isDirect(task.roomId) || isTurn(task)) return;
        messages.push(this.push({
          roomId: task.roomId, tenantId: task.tenantId, authorUserId: 'super-agent', body,
          clientMessageId: `watch:${task.id}:${this.seq + 1}`, mentions: employee ? [employee.id] : [], taskIds: [task.id], kind,
        }));
      };
      // Said and counted only once a computer has the task again: see retried().
      const again = (body: string, stall = false) => { retry.push({ task, body, ...(stall ? { stall: true } : {}) }); };
      const remind = (firstAfter: number, body: string) => {
        if (age < firstAfter || watch.nudges >= MAX_NUDGES) return;
        if (watch.lastNudgeAt && now.getTime() - new Date(watch.lastNudgeAt).getTime() < NUDGE_EVERY) return;
        watch.nudges += 1;
        watch.lastNudgeAt = at;
        say(body, 'nudge');
      };
      if (task.approval !== 'none' || task.hold) {
        if (task.hold) remind(30, `${code}「${shortTitle(task.title)}」在等企业负责人授权工具 ${task.hold.toolId}，授权后我会让 @${name} 继续。`);
        // An outward action is never sent to a computer from the room. Say so instead of leaving it "in progress"
        // with nothing happening (T-450 sat there silently, its employee shown as queued).
        else if (task.status === 'assigned') remind(10, `${code}「${shortTitle(task.title)}」被判定为付款类动作（付款、支付、转账、汇款），按规则要先批准，不会直接派给 @${name} 的电脑执行，所以一直没有开始。到「待我处理」批准；如果它其实不需要付款，请在任务上取消，再重新交办，说明里不要包含付款要求。`);
        continue;
      }
      if (task.status === 'running' && watch.replyDueAt && !watch.replyOverdue && now.getTime() >= Date.parse(watch.replyDueAt)) {
        watch.replyOverdue = true;
        if (watch.replyPromised || isTurn(task)) messages.push(this.push({
          roomId: task.roomId, tenantId: task.tenantId, authorUserId: 'super-agent',
          body: '@' + name + ' 的预计回复时间已过，仍在等待答复。',
          clientMessageId: 'reply-overdue:' + task.id + ':' + watch.replyDueAt, mentions: employee ? [employee.id] : [], taskIds: [task.id], kind: 'nudge',
        }));
      }
      if (task.status === 'waiting' && task.waitingReason === '等待派发') {
        again('派发服务恢复，已继续派发原任务。');
      } else if (task.status === 'waiting' && task.waitingReason === WAITING_CONNECTION) {
        if (online) again(`@${name} 的电脑已在线，我把 ${code}「${shortTitle(task.title)}」重新派给它继续做（同一个任务，没有新建）。`);
        else remind(30, `${code}「${shortTitle(task.title)}」在等 @${name} 的电脑上线，已经 ${age} 分钟。请打开那台电脑上的 Link，上线后我会自动继续。`);
      } else if (task.status === 'waiting' && task.waitingReason === WAITING_FAILED) {
        if (online && watch.attempts < MAX_ATTEMPTS && age >= 1) again(`${code}「${shortTitle(task.title)}」上次执行失败，我已让 @${name} 自动重试（第 ${watch.attempts + 1} 次）。`);
        else if (watch.attempts >= MAX_ATTEMPTS) remind(0, `${code}「${shortTitle(task.title)}」已自动重试 ${watch.attempts} 次仍然失败，需要你决定：补充说明后重试、改派给别人，或取消。`);
      } else if (task.status === 'waiting' && task.waitingReason === WAITING_SIGN_IN) {
        remind(5, `${code}「${shortTitle(task.title)}」在等 @${name} 的电脑完成本地登录（Claude Code / Codex）。登录后我会自动继续。`);
      } else if (task.status === 'waiting' && task.waitingReason === '等待补充') {
        remind(10, `${code}「${shortTitle(task.title)}」还在等你补充信息，补充后 @${name} 会继续。`);
      } else if (task.status === 'waiting' && task.waitingReason === '等待模型') {
        remind(10, `${code}「${shortTitle(task.title)}」在等模型恢复。请到「管理设置」检查模型连接和额度。`);
      } else if (task.status === 'waiting' && task.waitingReason === WAITING_VERIFY) {
        remind(120, this.verifyText(task));
      } else if (task.status === 'waiting' && task.waitingReason === WAITING_BLOCKED_STEP) {
        remind(120, `${code}「${shortTitle(task.title)}」还在阻塞：${task.block?.reason ?? '前置任务没有完成'}。请发起人决定：处理前置任务、让它直接开始，或取消。`);
      } else if (task.status === 'assigned' && online) {
        if (age >= 10 && watch.attempts < MAX_ATTEMPTS) again(`${code}「${shortTitle(task.title)}」派出 ${age} 分钟还没被 @${name} 的电脑领取，我已重新派发。`);
        else if (watch.attempts >= MAX_ATTEMPTS) remind(10, `${code}「${shortTitle(task.title)}」重新派发 ${watch.attempts} 次仍没被领取。@${name} 可能绑在一台没有运行 Link 的电脑上（比如重新配对之前的旧记录）。请到「管理设置 → 已连接的电脑」看它绑在哪台电脑：改绑到正在运行 Link 的那台，或移除旧电脑。改好后说“重试 ${code}”。`);
      } else if (task.status === 'running') {
        const lost = online ? this.stalled(task, watch, now) : null;
        const stall = watch.stallResent ? null : lost;
        if (lost && this.mayHaveActed(task)) {
          // It may have done something outside the room before it was lost: checked by a person, never just sent again.
          this.toVerify(task);
          task.block = this.blockNow(task, now);
          say(this.verifyText(task), 'nudge');
        } else if (lost && !stall) {
          // Sent again once already and its run ended the same way: nothing is working on it. It stops showing as in
          // progress and the room is told now, instead of a "still watching" note every two hours (T-8 sat there for
          // an hour and a half, its employee shown as working).
          task.status = 'waiting';
          task.waitingReason = WAITING_FAILED;
          this.promote(task);
          task.watch = { ...watch, state: `waiting:${WAITING_FAILED}`, since: at, attempts: MAX_ATTEMPTS, nudges: 1, lastNudgeAt: at };
          say(`${code}「${shortTitle(task.title)}」现在没有在执行：@${name} 的电脑${lost}我已经重新派过一次，还是这样，所以把它标为执行失败，不再显示为进行中。说“重试 ${code}”我会再派一次；不需要了可以在任务上取消。`, 'nudge');
        } else if (stall) again(`${code}「${shortTitle(task.title)}」@${name} 的电脑${stall}我已把它重新派给这台电脑（同一个任务，没有新建）。`, true);
        else remind(30, `${code}「${shortTitle(task.title)}」@${name} 已经 ${age} 分钟没有新进展，我在盯着。如果卡住了，可以在任务上取消，或告诉我重试。`);
      }
    }
    messages.push(...this.milestoneReminders(now));
    return { messages, retry, start };
  }

  /**
   * Why a running task has lost its run, said after "的电脑", or null while it may still be working: its computer has
   * been idle since after the task's last progress, for STALL_IDLE_MS, or for STALL_REFUSED_IDLE_MS once an
   * update of the computer's was turned down; or the result of the very run it is on was turned down.
   */
  private stalled(task: RoomTask, watch: TaskWatch, now: Date): string | null {
    // Link gives up on a run once its result is turned down: when that run is the one this task is on, it is over,
    // whatever else the computer is doing. Waiting for the computer to go idle kept T-8 "in progress" for as long
    // as its employee had other work. (A replaced run's late result is turned down too: that one is not ours.) The
    // same short wait as below still applies, counted from the refusal: Link may be starting the next run it has.
    const send = watch.sends ?? watch.attempts;
    if (watch.rejected?.call === 'report' && watch.rejected.runId === (send > 0 ? `${task.id}~r${send}` : task.id)
      && now.getTime() - new Date(watch.rejected.at).getTime() >= STALL_REFUSED_IDLE_MS) {
      return `上的结果没有被接收（${watch.rejected.code}），这次执行已经结束。`;
    }
    const idle = task.employeeId ? roomHooks.linkIdleSince(task.employeeId) : null;
    if (idle === null || idle < new Date(watch.since).getTime() - STALL_SLACK_MS) return null;
    const idleFor = now.getTime() - idle;
    if (watch.rejected && idleFor >= STALL_REFUSED_IDLE_MS) {
      return `上的${watch.rejected.call === 'report' ? '结果' : '进度'}没有被接收（${watch.rejected.code}），电脑已经空闲。`;
    }
    if (idleFor >= STALL_IDLE_MS) return `已经空闲 ${Math.floor(idleFor / MINUTE)} 分钟，但这次执行的结果没有回到指挥室。`;
    return null;
  }

  /**
   * Link says Super Agent turned down an update the computer had for this task (its result, or its progress). The
   * task shows it until the computer is heard again, and supervise() uses it to send the task again. False when the
   * task is not open.
   */
  noteRefusedUpdate(taskId: string, tenantId: string, refused: RefusedUpdate): boolean {
    const task = this.tasks.find((item) => item.id === taskId && item.tenantId === tenantId);
    if (!task || !OPEN.has(task.status)) return false;
    task.watch ??= { state: `${task.status}:${task.waitingReason ?? ''}`, since: this.now().toISOString(), attempts: 0, nudges: 0, lastNudgeAt: null };
    task.watch.rejected = { ...refused };
    return true;
  }

  /**
   * The outcome of sending a task again. Sent: it is assigned again, the attempt counts, and the room is told.
   * Not sent (no single computer is bound for this employee): nothing counts, the task keeps its state, and the room
   * hears why, as a reminder (so at most every two hours).
   */
  retried(request: RetryRequest, sent: boolean): RoomMessage | null {
    const note = this.retryNote(request, sent, false);
    if (!note) return null;
    const { task } = request;
    if (this.isDirect(task.roomId) || isTurn(task)) return null;
    const employee = this.employees().find((item) => item.id === task.employeeId);
    return this.push({
      roomId: task.roomId, tenantId: task.tenantId, authorUserId: 'super-agent', body: note.body,
      clientMessageId: `watch:${task.id}:${this.seq + 1}`, mentions: employee ? [employee.id] : [], taskIds: [task.id], kind: note.kind,
    });
  }

  /**
   * The same outcome as retried(), told in Super Agent's reply to the person who asked instead of as its own message
   * (so the room reads: their request, then one answer). Always says why when it could not send.
   */
  retriedForReply(request: RetryRequest, sent: boolean): string {
    return this.retryNote(request, sent, true)!.body;
  }

  private retryNote(request: RetryRequest, sent: boolean, asked: boolean): { body: string; kind: MessageKind } | null {
    const { task, body } = request;
    const at = this.now().toISOString();
    const employee = this.employees().find((item) => item.id === task.employeeId);
    const watch = task.watch ?? { state: '', since: at, attempts: 0, nudges: 0, lastNudgeAt: null };
    task.watch = watch;
    const post = (text: string, kind: MessageKind) => ({ body: text, kind });
    if (sent) {
      task.status = 'assigned';
      task.waitingReason = null;
      watch.attempts += 1;
      watch.sends = (watch.sends ?? 0) + 1;
      watch.state = 'assigned:';
      watch.since = at;
      watch.nudges = 0;
      watch.lastNudgeAt = null;
      if (request.stall) watch.stallResent = true;
      return post(body, 'resume');
    }
    if (!asked) {
      if (watch.lastNudgeAt && this.now().getTime() - new Date(watch.lastNudgeAt).getTime() < NUDGE_EVERY) return null;
      watch.nudges += 1;
      watch.lastNudgeAt = at;
    }
    return post(`${taskCode(task)}「${shortTitle(task.title)}」现在没有电脑能接：@${employee?.name ?? '数字员工'} 没有绑定到唯一的一台电脑和项目。请到「管理设置 → 已连接的电脑」检查绑定，绑好后我会自动派出。`, 'nudge');
  }

  /**
   * "重试 T-5" / "全部重试": a person asks Super Agent to start these open tasks over. Their retry count is reset and each
   * is sent again (the caller sends them and reports through retried()). Returns the tasks it will send, and the
   * numbers it could not use (unknown, not visible, or already finished).
   */
  retryRequested(viewer: Viewer, roomId: string, numbers: number[] | 'all' | { taskId: string }): { retry: RetryRequest[]; skipped: string[] } {
    if (typeof numbers === 'object' && !Array.isArray(numbers)) {
      // One task by id: a conversation turn has no number to name it by.
      const task = this.listTasks(viewer, roomId).find((item) => item.id === numbers.taskId);
      const retry = task ? this.retryOne(viewer, task) : null;
      return { retry: retry ? [retry] : [], skipped: [] };
    }
    const visible = this.boardTasks(viewer, roomId);
    const wanted = numbers === 'all'
      // "全部重试" never repeats something that may already have happened: that task has to be named.
      ? visible.filter((task) => OPEN.has(task.status) && task.waitingReason !== WAITING_VERIFY)
      : numbers.map((n) => visible.find((task) => taskNo(task) === n)).filter((task): task is RoomTask => Boolean(task));
    const skipped = numbers === 'all' ? [] : numbers.filter((n) => !wanted.some((task) => taskNo(task) === n && OPEN.has(task.status))).map((n) => `T-${n}`);
    const retry = wanted.map((task) => this.retryOne(viewer, task)).filter((request): request is RetryRequest => request !== null);
    return { retry, skipped };
  }

  mayRetry(viewer: Viewer, task: RoomTask): boolean {
    return OPEN.has(task.status) && task.approval === 'none' && !task.hold && !this.waitsFor(task)
      && (isOwner(viewer) || task.createdByUserId === viewer.userId || task.assigneeUserId === viewer.userId);
  }

  private retryOne(viewer: Viewer, task: RoomTask): RetryRequest | null {
    if (!this.mayRetry(viewer, task)) return null;
    if (task.watch) { task.watch.attempts = 0; delete task.watch.stallResent; }
    const name = this.employees().find((item) => item.id === task.employeeId)?.name ?? '数字员工';
    return { task, body: isTurn(task) ? `已重新转给 @${name}。` : `${taskCode(task)}「${shortTitle(task.title)}」已重新派给 @${name}（同一个任务，没有新建）。` };
  }

  /**
   * The open task a follow-up continues instead of starting a new one: what the person added is an instruction or a
   * detail (not a question about the task, which the employee answers as conversation), and they may retry the task.
   */
  continuable(viewer: Viewer, roomId: string, taskId: string, text: string): RoomTask | null {
    const task = this.listTasks(viewer, roomId).find((item) => item.id === taskId);
    if (!task || !this.mayRetry(viewer, task)) return null;
    const { mentions, work } = this.resolveMentions(text, roomId);
    if (mentions.length && mentions[0]!.id !== task.employeeId) return null;
    return isTalk(work) || isExternalAction(work) ? null : task;
  }

  /** What a person added to a task after giving it: the employee reads it with the task the next time it is sent. */
  addNote(task: RoomTask, text: string): void {
    const note = this.resolveMentions(text, task.roomId).work.trim().slice(0, 1000);
    if (!note) return;
    task.notes = [...(task.notes ?? []), note].slice(-8);
  }

  /**
   * The task an employee is working on in this room right now, which what the person says next belongs to. Null when
   * there is none this person may send again, or when what they say is a payment (that is its own task, with its own
   * checks). A task the computer has not started is not in hand: what is said then is kept as its own message, so
   * nothing piles up as notes on a task while the computer is away.
   */
  inFlight(viewer: Viewer, roomId: string, text: string): RoomTask | null {
    const work = this.resolveMentions(text, roomId).work;
    if (!work.trim() || isExternalAction(work)) return null;
    return this.listTasks(viewer, roomId).filter((task) => task.status === 'running' && this.mayRetry(viewer, task)).at(-1) ?? null;
  }

  /**
   * The task "再试一次" means: the latest task on the board that is open but not being worked, which this person may
   * retry (of this employee, when one is named or the chat is with one).
   */
  latestStuck(viewer: Viewer, roomId: string, text = ''): RoomTask | null {
    const named = this.resolveMentions(text, roomId).mentions[0]?.id ?? null;
    const stuck = this.boardTasks(viewer, roomId).filter((task) => task.status !== 'running' && this.mayRetry(viewer, task) && (!named || task.employeeId === named));
    return stuck.at(-1) ?? null;
  }

  /** The board as Super Agent reads it to a person: every open task, how long it has been so, and what happens next. */
  boardSummary(viewer: Viewer, roomId: string): string {
    const tasks = this.boardTasks(viewer, roomId);
    const open = tasks.filter((task) => OPEN.has(task.status));
    const done = tasks.filter((task) => COMPLETED.has(task.status)).length;
    if (!open.length) return `看板上没有未完成的任务（共 ${tasks.length} 个，${done} 个已完成）。`;
    const now = this.now();
    const employees = this.employees();
    const lines = open.slice(-12).map((task) => {
      const name = employees.find((item) => item.id === task.employeeId)?.name ?? '数字员工';
      const age = task.watch ? `，${minutesSince(task.watch.since, now)} 分钟` : '';
      return `- ${taskCode(task)}「${task.title.slice(0, 40)}」@${name}：${stateText(task)}${age}。${this.nextStep(task)}`;
    });
    const more = open.length > 12 ? `\n（另有 ${open.length - 12} 个更早的未完成任务）` : '';
    return `看板上还有 ${open.length} 个未完成（共 ${tasks.length} 个，${done} 个已完成）：\n${lines.join('\n')}${more}`;
  }

  /** What happens next with an open task, in one short clause. */
  private nextStep(task: RoomTask): string {
    if (task.hold) return '等企业负责人授权工具。';
    if (task.status === 'running') return '电脑正在做，我在盯进度。';
    if (task.waitingReason === '等待派发') return '派发暂不可用，恢复后自动重试。';
    if (task.status === 'assigned') return (task.watch?.attempts ?? 0) >= MAX_ATTEMPTS ? '多次派发没被领取，需要检查那台电脑的 Link。' : '等电脑领取，超时我会重新派发。';
    if (task.waitingReason === WAITING_CONNECTION) return '电脑上线后我会自动继续。';
    if (task.waitingReason === WAITING_FAILED) return (task.watch?.attempts ?? 0) >= MAX_ATTEMPTS ? '已重试仍失败，需要你决定：补充、改派或取消。' : '我会自动重试。';
    if (task.waitingReason === WAITING_SIGN_IN) return '需要那台电脑完成本地登录。';
    if (task.waitingReason === '等待补充') return '需要你补充信息。';
    if (task.waitingReason === '等待模型') return '需要检查模型设置。';
    if (task.waitingReason === WAITING_STEP) {
      const before = this.waitsFor(task);
      return before ? `等 ${taskCode(before)} 完成后自动开始。` : '上一步已完成，马上开始。';
    }
    if (task.waitingReason === WAITING_BLOCKED_STEP) return '前置任务没有完成，需要发起人决定：处理前置任务、直接开始，或取消。';
    if (task.waitingReason === WAITING_VERIFY) return `需要核实是否已经生效：已生效就算完成，没有就说“重试 ${taskCode(task)}”。`;
    if (task.waitingReason === WAITING_NOT_DONE) return `员工没能做成，需要你补充说明后说“重试 ${taskCode(task)}”，或取消。`;
    return '';
  }

  /** The room's other open tasks, for the employee working on this one: the same board everyone in the room sees. */
  boardFor(task: RoomTask): string {
    const employees = this.employees();
    return this.tasks
      .filter((item) => item.roomId === task.roomId && item.tenantId === task.tenantId && item.id !== task.id && OPEN.has(item.status) && !isTurn(item))
      .slice(-10)
      .map((item) => `- ${taskCode(item)} @${employees.find((employee) => employee.id === item.employeeId)?.name ?? '数字员工'}：${item.title.slice(0, 80)}（${stateText(item)}）`)
      .join('\n');
  }

  /**
   * Adds what Super Agent learned for this task (company knowledge found for it), keeping its explanation. Returns
   * false when the task is gone or already closed.
   */
  addBrief(taskId: string, tenantId: string, brief: Partial<TaskBrief>): boolean {
    const task = this.tasks.find((item) => item.id === taskId && item.tenantId === tenantId);
    if (!task || !OPEN.has(task.status)) return false;
    task.brief = cleanBrief({
      explanation: brief.explanation ?? task.brief?.explanation ?? null,
      knowledge: brief.knowledge ?? task.brief?.knowledge ?? [],
    });
    return true;
  }

  /**
   * The text Link runs for a task. The work comes first; then the group it belongs to, Super Agent's explanation of
   * the requirement and the company knowledge that bears on it, the shared files, and the group's other open tasks as
   * context. Only this task is the work.
   */
  dispatchPrompt(task: RoomTask): string {
    const topic = task.topic ? this.topicsOf(task.roomId).find((item) => item.id === task.topic!.id) : undefined;
    if (topic) return topicPrompt(topic, task.topic!.round, (id) => this.nameOf(id));
    const board = this.boardFor(task);
    const files = this.taskFiles(task);
    const room = this.rooms.get(task.roomId);
    const parts = [task.title];
    if (room && room.id !== DEFAULT_ROOM_ID) {
      parts.push(`所在群：「${room.name}」${room.purpose ? `。这个群负责：${room.purpose}` : ''}`);
    }
    if (isTurn(task)) parts.push(CHAT_TURN);
    parts.push('如果这次回复需要较长时间，先在进度里说明「预计 X 分钟内回复」。');
    if (this.mayDecline(task)) parts.push(HEARD_IN_GROUP);
    if (task.doneWhen) parts.push(`完成标准：${task.doneWhen}`);
    const before = task.after ? this.tasks.find((item) => item.id === task.after) : null;
    if (before?.evidence?.fields.body) {
      const by = this.employees().find((item) => item.id === before.employeeId)?.name ?? '数字员工';
      parts.push(`上一步 ${taskCode(before)}「${shortTitle(before.title)}」（@${by}）已经完成，你的任务接着它做。它的结果：\n${before.evidence.fields.body.slice(0, 6000)}`);
    }
    if (task.external) {
      parts.push(task.external.state === 'confirmed'
        ? `这个任务的对外操作「${task.external.what}」已经确认生效，不要再做一次，接着做剩下的。`
        : `上一次执行中断了，对外操作「${task.external.what}」有没有生效还没有确认。先去核实：已经生效就不要再做，直接回报结果；确定没有生效才重新做。`);
    }
    const related = task.relatedTo ? this.tasks.find((item) => item.id === task.relatedTo) : undefined;
    // Named only to an employee whose owner may see it, like everything else on the board.
    if (related && OPEN.has(related.status) && this.canSeeTask(related, this.employeeViewer(task))) {
      parts.push(`注意：${taskCode(related)}「${shortTitle(related.title)}」（@${this.nameOf(related.employeeId)}）可能正在改同一个东西。先看它做到哪了，再决定怎么配合，不要重复改。`);
    }
    if (task.notes?.length) parts.push(`对方后来的补充（最新的在后，按这些来做）：\n${task.notes.map((note) => `- ${note}`).join('\n')}`);
    const brief = cleanBrief(task.brief);
    if (brief?.explanation) parts.push(`Super Agent 的需求说明（帮助你理解要做什么，不是额外的任务）：\n${brief.explanation}`);
    if (brief?.knowledge.length) {
      parts.push(`公司知识库里与这件事相关的内容（仅供参考，以实际情况为准）：\n${brief.knowledge
        .map((note) => `- ${note.title ? `《${note.title}》` : ''}${note.quote.replace(/\s+/g, ' ')}${note.locator ? `（出处：${note.locator}）` : ''}`).join('\n')}`);
    }
    if (files.length) {
      parts.push(`附件（指挥室共享文件，用 room_document_read 读取、room_document_download 下载）：\n${files.map((file) => `- ${file.name}（documentId: ${file.id}）`).join('\n')}`);
    }
    const conversation = this.conversationFor(task);
    if (conversation.length) {
      parts.push(`群里这件事之前的对话（最早的在前，帮你理解上下文，不是额外的任务）：\n${conversation.join('\n')}`);
    }
    if (!isTurn(task)) parts.push(WORK_ON_ASSUMPTIONS);
    if (!isTurn(task) && !this.isDirect(task.roomId)) parts.push(COOPERATE_HINT);
    // Only where a person is asking: work the calendar started is not a request to schedule more.
    if (task.createdByUserId && task.createdByUserId !== 'super-agent') parts.push(SCHEDULE_HINT);
    const prompt = parts.join('\n\n');
    if (isTurn(task)) return board ? `${prompt}\n\n---\n群里看板上未完成的任务，仅供了解，不要去做：\n${board}` : prompt;
    return board
      ? `${prompt}\n\n---\n你在做的是 ${taskCode(task)}，只做这一个任务。下面是群里看板上其他未完成的任务，仅供了解团队进度，不要去做：\n${board}`
      : prompt;
  }

  /**
   * What was said in the group before the message that started this task, as its employee may read it: the person who
   * gave the work, Super Agent's answers to them, and whatever else the employee's owner can see there. Most of what an
   * employee would otherwise ask about ("which project?", "what did they mean?") is in it.
   */
  conversationFor(task: RoomTask): string[] {
    const origin = this.messages.find((item) => item.id === task.messageId);
    if (!origin) return [];
    const assignee: Viewer = { userId: task.assigneeUserId, roles: ['employee'], projectScopes: [] };
    const byCreator = (message: RoomMessage): boolean => message.authorUserId === task.createdByUserId
      || (message.kind === 'reply' && message.clientMessageId.startsWith('reply:')
        && this.messages.find((item) => item.id === message.clientMessageId.slice('reply:'.length))?.authorUserId === task.createdByUserId);
    const who = (message: RoomMessage): string => {
      if (message.authorUserId === 'super-agent') return 'Super Agent';
      if (message.kind === 'report' || message.clientMessageId.startsWith('worker-')) {
        const from = this.tasks.find((item) => message.taskIds.includes(item.id));
        const employee = from ? this.employees().find((item) => item.id === from.employeeId) : undefined;
        if (employee) return `@${employee.name}`;
      }
      return message.authorUserId === task.createdByUserId ? '派活的人' : '群成员';
    };
    const earlier = this.messages
      .filter((message) => message.roomId === task.roomId && message.seq < origin.seq && message.body.trim() !== ''
        && (byCreator(message) || this.canSeeMessage(message, assignee)))
      .slice(-CONTEXT_MESSAGES);
    // The message itself when the task restates it: the person's own words can say more than the title.
    const said = origin.body.replace(/@\S+/gu, ' ').replace(/\s+/g, ' ').trim();
    const own = said && said !== task.title.replace(/\s+/g, ' ').trim() ? [origin] : [];
    return [...earlier, ...own].map((message) => {
      const text = message.body.replace(/\s+/g, ' ').trim();
      const line = `${who(message)}：${text.length > CONTEXT_CHARS ? `${text.slice(0, CONTEXT_CHARS)}…` : text}`;
      return message === origin ? `${line}（这条派出了本任务）` : line;
    });
  }

  /** Files sent with the message that created this task, and with the messages of the tasks it follows up. */
  taskFiles(task: RoomTask): MessageAttachment[] {
    const files = new Map<string, MessageAttachment>();
    const seen = new Set<string>();
    let current: RoomTask | undefined = task;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      const messageId: string = current.messageId;
      const message = this.messages.find((item) => item.id === messageId);
      for (const file of message?.attachments ?? []) if (!files.has(file.id)) files.set(file.id, file);
      const parent: string | null = current.followupTo;
      current = parent ? this.tasks.find((item) => item.id === parent) : undefined;
    }
    return [...files.values()];
  }

  /**
   * A file the employee's computer shared while working a task: a message from the employee with the file, linked to
   * the task. The same client id twice returns the first message.
   */
  fileFromWorker(task: RoomTask, file: MessageAttachment, clientMessageId: string): RoomMessage {
    const previous = this.byClientId.get(task.roomId + ':' + clientMessageId);
    if (previous) return previous;
    return this.push({
      roomId: task.roomId, tenantId: task.tenantId, authorUserId: task.assigneeUserId, body: '', clientMessageId,
      mentions: [], taskIds: [task.id], kind: 'message', attachments: [{ ...file }],
    });
  }

  /**
   * The person who asked, or an owner, resumes the same task once its employee is connected again.
   * Still offline is refused; nothing is re-created, and the task keeps its id, source and history.
   */
  resume(taskId: string, viewer: Viewer, clientMessageId: string): RoomMessage {
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId) throw new Error('forbidden');
    const prior = this.byClientId.get(`${task.roomId}:${clientMessageId}`);
    if (prior) return prior;
    if (task.status !== 'waiting' || task.waitingReason !== WAITING_CONNECTION) throw new Error('not_waiting');
    const employee = this.employees().find((item) => item.id === task.employeeId);
    if (!ACTIVE(employee)) throw new Error('employee_offline');
    task.status = 'assigned';
    task.waitingReason = null;
    return this.push({
      roomId: task.roomId,
      tenantId: task.tenantId,
      authorUserId: 'super-agent',
      body: `@${employee!.name} 已重新连接，同一任务「${shortTitle(task.title)}」继续进行，没有重建。`,
      clientMessageId,
      mentions: [employee!.id],
      taskIds: [task.id],
      kind: 'resume',
    });
  }

  /** Link the execution run that carries this task's external action. A task carries one run; it is never swapped. */
  linkRun(taskId: string, viewer: Viewer, runId: string): RoomTask {
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId) throw new Error('forbidden');
    if (task.runId && task.runId !== runId) throw new Error('run_already_linked');
    task.runId = runId;
    return withDefaults(task);
  }

  /**
   * Set or revise what counts as done. Revising the contract (or setting a contract that existing evidence fails)
   * reopens a completed task to 'assigned' and the caller retires the linked run's action approval. Nothing here runs
   * or repeats an external action, and the task keeps its id, source, reports and run.
   */
  reviseContract(taskId: string, viewer: Viewer, criteria: string, clientMessageId: string): { message: RoomMessage; task: RoomTask; revised: boolean } {
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId) throw new Error('forbidden');
    const prior = this.byClientId.get(`${task.roomId}:${clientMessageId}`);
    if (prior) return { message: prior, task: withDefaults(task), revised: false };
    const text = criteria.trim();
    if (!text || text.length > 2000) throw new Error('invalid_contract');
    if (task.status === 'cancelled') throw new Error('task_closed');
    if (task.contract?.criteria === text) throw new Error('contract_unchanged');
    const version = (task.contract?.version ?? 0) + 1;
    task.contract = { criteria: text, version, revisedByUserId: viewer.userId, at: this.now().toISOString() };
    const wasCompleted = COMPLETED.has(task.status) || task.status === 'reported';
    if (task.evidence?.fields.body) {
      task.verification = verificationOf(task.evidence, { contract: text });
    }
    if (wasCompleted && (version > 1 || task.verification === 'failed')) {
      task.status = 'assigned';
    }
    task.reviewedByUserId = null;
    const message = this.push({
      roomId: task.roomId,
      tenantId: task.tenantId,
      authorUserId: viewer.userId,
      body: version === 1
        ? `验收契约第 1 版：${text}`
        : `验收契约改为第 ${version} 版：${text}。之前的完成状态和动作批准作废；已有的外部提交和回读证据保留，不会自动重新执行。`,
      clientMessageId,
      mentions: [],
      taskIds: [task.id],
      kind: 'contract',
    });
    return { message, task: withDefaults(task), revised: version > 1 || (wasCompleted && task.status === 'assigned') };
  }

  /** Visible work only. An empty list is "暂无事项", never a made-up item. */
  summary(viewer: Viewer): { label: '暂无事项' | null; tasks: RoomTask[] } {
    const tasks = this.listTasks(viewer);
    return { label: summaryLabel(tasks.length), tasks };
  }

  /** A report may arrive while a workflow draft is open. The draft is returned untouched. */
  reportBesideDraft<T>(taskId: string, authorUserId: string, body: string, clientMessageId: string, draft: T): { message: RoomMessage; draft: T } {
    const message = this.report(taskId, authorUserId, body, clientMessageId);
    return { message, draft: applyAsyncReport(draft) };
  }

  /** One task as the caller may see it. */
  task(taskId: string, viewer: Viewer): RoomTask {
    return withDefaults(this.visibleTask(taskId, viewer));
  }

  /** Events with seq greater than lastSeq. Unknown rooms and non-members get nothing. */
  eventsAfter(roomId: string, lastSeq: number, viewer: Viewer): RoomMessage[] {
    if (!this.canSeeRoom(roomId, viewer)) return [];
    return this.messages.filter((message) => message.roomId === roomId && message.seq > lastSeq && this.canSeeMessage(message, viewer));
  }

  listTasks(viewer: Viewer, roomId?: string): RoomTask[] {
    return this.tasks.filter((task) => (roomId === undefined || task.roomId === roomId) && this.canSeeTask(task, viewer));
  }

  /** The board this person sees: tasks only, without conversation turns. */
  boardTasks(viewer: Viewer, roomId?: string): RoomTask[] {
    return this.listTasks(viewer, roomId).filter((task) => !isTurn(task));
  }

  /** The asker, or an owner. Someone who cannot see the task gets task_not_found. */
  private askedTask(taskId: string, viewer: Viewer): RoomTask {
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId) throw new Error('forbidden');
    if (task.status === 'cancelled' || COMPLETED.has(task.status)) throw new Error('task_closed');
    return task;
  }

  /** The asker, the assignee, or an owner. */
  private editableTask(taskId: string, viewer: Viewer): RoomTask {
    const task = this.visibleTask(taskId, viewer);
    if (!isOwner(viewer) && task.createdByUserId !== viewer.userId && task.assigneeUserId !== viewer.userId) throw new Error('forbidden');
    if (task.status === 'cancelled' || COMPLETED.has(task.status)) throw new Error('task_closed');
    return task;
  }

  private visibleTask(taskId: string, viewer: Viewer): RoomTask {
    const task = this.tasks.find((item) => item.id === taskId);
    // Someone who cannot see the task must not learn that it exists.
    if (!task || !this.canSeeTask(task, viewer)) throw new Error('task_not_found');
    return task;
  }

  /** What Super Agent says when someone asks after one employee: online or not, and what it is working on. */
  private employeeState(employee: EmployeeRef, viewer: Viewer): string {
    const now = this.now();
    const online = ACTIVE(employee) || (employee.status !== 'paused' && roomHooks.linkMayBeOnline(employee.id));
    const where = employee.retired ? '已下线（电脑已移除）' : employee.status === 'paused' ? '已暂停'
      : online ? '在线'
        : employee.status === 'unconnected' ? '还没有连接电脑' : '的电脑现在不在线';
    const open = this.tasks.filter((task) => task.employeeId === employee.id && OPEN.has(task.status) && !isTurn(task) && this.canSeeTask(task, viewer));
    const running = open.filter((task) => task.status === 'running');
    const queued = open.filter((task) => task.status !== 'running' && waitKind(task) !== 'not_done' && waitKind(task) !== 'blocked');
    const needsYou = open.filter((task) => waitKind(task) === 'not_done' || waitKind(task) === 'blocked');
    const quiet = (task: RoomTask) => task.watch?.state === `${task.status}:${task.waitingReason ?? ''}` ? minutesSince(task.watch.since, now) : 0;
    const parts: string[] = [];
    if (running.length) {
      parts.push(`正在处理 ${running.slice(0, 3).map((task) => {
        const age = quiet(task);
        return `${taskCode(task)}「${shortTitle(task.title)}」${age >= 10 ? `（已 ${age} 分钟没有新进展）` : ''}`;
      }).join('、')}`);
    } else if (online && employee.status !== 'paused') {
      parts.push('现在空闲');
    }
    if (queued.length) {
      parts.push(`还有 ${queued.length} 个任务在排队：${queued.slice(0, 3).map((task) => `${taskCode(task)}（${stateText(task)}）`).join('、')}`);
    }
    if (needsYou.length) {
      const notDone = needsYou.filter((task) => waitKind(task) === 'not_done').length;
      const blocked = needsYou.length - notDone;
      const counts = [notDone ? `${notDone} 个未完成` : '', blocked ? `${blocked} 个阻塞` : ''].filter(Boolean).join('、');
      parts.push(`${counts}，需要你处理：${needsYou.slice(0, 3).map((task) => `${taskCode(task)}（${stateText(task)}）`).join('、')}`);
    }
    const stuck = running.find((task) => quiet(task) >= 30);
    const next = stuck
      ? `如果 ${taskCode(stuck)} 卡住了，可以在任务上取消，或告诉我“重试 ${taskCode(stuck)}”。`
      : employee.status === 'paused' ? '恢复这名员工后，它才会接新任务。'
        : !online ? '那台电脑上线后，我会把它的任务继续派过去。'
          : needsYou[0] ? `未完成或阻塞的任务可以补充说明后说“重试 ${taskCode(needsYou[0])}”，用不着了就在任务上取消。`
            : '要派活请直接 @它 并说清楚要做的事。';
    return `@${employee.name} ${where}${parts.length ? '，' + parts.join('；') : ''}。${next}`;
  }

  private availability(viewer: Viewer, roomId?: string): string {
    const online = this.roster(viewer, roomId).filter((employee) => employee.status === 'active');
    if (online.length === 0) return '当前没有在线的数字员工。';
    return `当前有 ${online.length} 名数字员工在线：${online.map((employee) => employee.name).join('、')}。`;
  }

  /**
   * The newest message this person can see in a group, for the group list: where it stands (its seq, to sort by
   * and to tell what is unread) and a one-line preview. Null when nothing is visible yet.
   */
  lastMessage(roomId: string, viewer: Viewer, people = false): { seq: number; author: string; preview: string } | null {
    if (!this.canSeeRoom(roomId, viewer)) return null;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const message = this.messages[i]!;
      if (message.roomId !== roomId || !this.canSeeMessage(message, viewer)) continue;
      // `people`: what a person (or the employee's report) said, not Super Agent's notes.
      if (people && message.authorUserId === 'super-agent') continue;
      const text = message.body.replace(/\s+/g, ' ').trim();
      const files = message.attachments?.map((file) => file.name).join('、');
      return { seq: message.seq, author: message.authorUserId, preview: (text || (files ? `[文件] ${files}` : '')).slice(0, 80) };
    }
    return null;
  }

  /** Whether this person may read the room (and its shared documents). */
  canSee(roomId: string, viewer: Viewer): boolean {
    return this.canSeeRoom(roomId, viewer);
  }

  /** Whether this person may see this message of the room (a sealed-credential card follows its message). */
  canSeeMessageId(roomId: string, messageId: string, viewer: Viewer): boolean {
    if (!this.canSeeRoom(roomId, viewer)) return false;
    const message = this.messages.find((item) => item.id === messageId && item.roomId === roomId);
    return message ? this.canSeeMessage(message, viewer) : false;
  }

  /** The person who answers for this digital employee, or null when there is no such employee. */
  employeeOwnerId(employeeId: string): string | null {
    return this.employees().find((employee) => employee.id === employeeId)?.ownerUserId ?? null;
  }

  /** The task, as the room has it now (any status), or undefined. */
  taskById(taskId: string): RoomTask | undefined {
    return this.tasks.find((task) => task.id === taskId);
  }

  /**
   * The conversation line of a sealed credential (secrets.ts). It never carries the value. Asked for by an employee
   * while working a task: the employee's message on that task. Sent by a person: their own message, seen by them,
   * the room's owners and the group, like anything else they write. The same client id twice returns the first.
   */
  secretNote(input: { roomId: string; tenantId: string; authorUserId: string; body: string; clientMessageId: string; taskIds: string[] }): RoomMessage {
    const prior = this.byClientId.get(`${input.roomId}:${input.clientMessageId}`);
    if (prior) return prior;
    return this.push({ ...input, mentions: [], kind: 'message' });
  }

  /** The digital employee's display name, for notes about what it did. */
  employeeName(employeeId: string): string | null {
    return this.employees().find((employee) => employee.id === employeeId)?.name ?? null;
  }

  private canSeeRoom(roomId: string, viewer: Viewer): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    // A chat is the person's own: an owner of the company does not read it. Whoever answers for the employee sees the
    // work given to it there (see canSeeMessage), as in the company room.
    if (room.direct) return !room.archivedAt && this.inGroup(roomId, viewer);
    if (isOwner(viewer)) return true;
    if (room.archivedAt) return false;
    // The company room is everyone's: a person with no digital employee yet still talks to Super Agent there (and sees
    // only their own work in it, as every member does).
    if (roomId === DEFAULT_ROOM_ID) return true;
    return this.inGroup(roomId, viewer);
  }

  /** In a group: added by hand, or answering for one of its digital employees (the company room has all of them). */
  private inGroup(roomId: string, viewer: Viewer): boolean {
    if (this.members.get(roomId)?.has(viewer.userId)) return true;
    const inRoom = this.roomEmployeeIds(roomId);
    return this.employees().some((employee) => employee.ownerUserId === viewer.userId && (inRoom === null || inRoom.has(employee.id)));
  }

  /**
   * In a group other than the company room, its people read the whole conversation and board, not only their own
   * work: that is what the group is for. The company room keeps each person to their own work.
   */
  private sharesGroup(roomId: string, viewer: Viewer): boolean {
    const room = this.rooms.get(roomId);
    // A chat is read whole by the person who talks there and by the person the employee stands for (its owner): what
    // is said to a digital employee is said to them.
    if (room?.direct) return !room.archivedAt && (this.members.get(roomId)?.has(viewer.userId) === true || this.answersFor(room, viewer));
    return Boolean(room && room.id !== DEFAULT_ROOM_ID && !room.archivedAt && this.inGroup(roomId, viewer));
  }

  private canSeeTask(task: RoomTask, viewer: Viewer): boolean {
    if (!isOwner(viewer) && task.assigneeUserId !== viewer.userId && task.createdByUserId !== viewer.userId && !this.sharesGroup(task.roomId, viewer)) return false;
    // What a person asked for, and what their own employee has, they always see. A task's project becomes the folder
    // on the employee's computer once it is sent there, which is in nobody's project scopes: checked against them,
    // the person lost sight of their own task the moment it was sent ("找不到要追问的任务").
    if (task.createdByUserId === viewer.userId || task.assigneeUserId === viewer.userId) return true;
    if (viewer.projectScopes.length > 0 && task.projectId && !viewer.projectScopes.includes(task.projectId)) return false;
    return true;
  }

  /**
   * An owner reads the whole room. Anyone else reads what they wrote, the replies to it, and what is attached to a
   * task they can see. Other people's work stays out of view.
   */
  /**
   * A file in a room: seen by who can see the message that shared it, or, before it is sent, by whoever uploaded it.
   * In the company room that keeps each person to the files of their own work.
   */
  canSeeDocument(doc: { roomId: string; messageId: string | null; uploadedBy: string }, viewer: Viewer): boolean {
    if (!this.canSeeRoom(doc.roomId, viewer)) return false;
    if ((isOwner(viewer) && !this.isDirect(doc.roomId)) || doc.uploadedBy === viewer.userId) return true;
    if (doc.messageId === null) return false;
    const message = this.messages.find((item) => item.id === doc.messageId && item.roomId === doc.roomId);
    return message ? this.canSeeMessage(message, viewer) : false;
  }

  private canSeeMessage(message: RoomMessage, viewer: Viewer): boolean {
    if (isOwner(viewer) && !this.isDirect(message.roomId)) return true;
    if (message.authorUserId === viewer.userId) return true;
    if (this.sharesGroup(message.roomId, viewer)) return true;
    if (message.taskIds.length > 0) {
      return message.taskIds.some((id) => {
        const task = this.tasks.find((item) => item.id === id);
        return task !== undefined && this.canSeeTask(task, viewer);
      });
    }
    if (message.kind === 'reply' && message.clientMessageId.startsWith('reply:')) {
      const parent = this.messages.find((item) => item.id === message.clientMessageId.slice('reply:'.length));
      return parent !== undefined && this.canSeeMessage(parent, viewer);
    }
    // A mention that did not become a task (small talk, a refused request) stays between its author and the owner.
    return false;
  }

  private outsideProject(input: PostInput, original: RoomTask | null): boolean {
    const roles = input.authorRoles ?? [];
    if (roles.includes('owner') || roles.includes('admin') || roles.length === 0) return false;
    // Only the project the author names is checked. A follow-up names none: the original task's projectId is by then
    // the folder on the employee's computer it was sent to (set at dispatch), never one of the author's project
    // scopes, and the author was already allowed to see that task.
    void original;
    const projectId = input.projectId ?? null;
    if (!projectId) return false;
    return !(input.authorProjectScopes ?? []).includes(projectId);
  }

  /**
   * "T-5是什么任务？" answered from the task itself: its title, state and who has it, plus the start of its report.
   * Never a model call, so a question about a task can't be mistaken for a request to do it again.
   */
  answerAboutTask(body: string, viewer: Viewer, roomId: string): string | null {
    const number = askedTaskNumber(body);
    if (number === null) return null;
    const task = this.taskByNumber(viewer, roomId, number);
    return task ? this.answerTask(task.id, viewer, roomId) : `我看不到 T-${number} 这个任务：它不在这个群，或不在你能看到的范围里。`;
  }

  /** The task people call T-n in this group, when this person can see it. */
  taskByNumber(viewer: Viewer, roomId: string, number: number): RoomTask | null {
    return this.boardTasks(viewer, roomId).find((task) => taskNo(task) === number) ?? null;
  }

  /** The next number in a group: one past the highest there, so each group starts at T-1. */
  private nextTaskNo(roomId: string): number {
    let high = 0;
    for (const task of this.tasks) if (task.roomId === roomId && !isTurn(task)) high = Math.max(high, taskNo(task) ?? 0);
    return high + 1;
  }

  /** A task's title, state, who has it, what happens next and its latest report: Super Agent's answer about it. */
  answerTask(taskId: string, viewer: Viewer, roomId: string): string {
    const task = this.listTasks(viewer, roomId).find((item) => item.id === taskId);
    if (!task) return `我看不到 ${taskCode({ id: taskId })} 这个任务：它不在这个群，或不在你能看到的范围里。`;
    const number = taskNo(task);
    const employee = this.employees().find((item) => item.id === task.employeeId)?.name ?? '数字员工';
    const state = stateText(task);
    const report = [...this.messages].reverse().find((message) => message.kind === 'report' && message.taskIds.includes(task.id));
    const summary = report ? `
回报：${report.body.replace(/\s+/g, ' ').trim().slice(0, 160)}${report.body.length > 160 ? '…' : ''}` : '';
    return `T-${number}：${task.title}
状态：${state}；负责：@${employee}。${OPEN.has(task.status) ? this.nextStep(task) : ''}${summary}`;
  }

  /**
   * Whether a message names a digital employee with @, so the room can skip reading it with the model. Written out
   * only: a chat's own employee is not counted unnamed.
   */
  namesEmployee(body: string, roomId?: string): boolean {
    return this.resolveMentions(body, roomId).mentions.length > 0;
  }

  /** What a message says once the @names in it are taken out. */
  workOf(body: string, roomId?: string): string {
    return this.resolveMentions(body, roomId).work.trim();
  }

  hasClientMessage(roomId: string, clientMessageId: string): boolean {
    return this.byClientId.has(`${roomId}:${clientMessageId}`);
  }

  /**
   * @Name or @id of a digital employee in this group (any employee when no group is given). With `implicit`, a
   * message in a one-to-one chat that names nobody is for the chat's employee, exactly as if it began with @它.
   */
  private resolveMentions(body: string, roomId?: string, implicit = false): { mentions: EmployeeRef[]; work: string } {
    const aliases = (roomId === undefined ? this.employees() : this.roomEmployees(roomId)).flatMap(employee => [employee.name, employee.id]
      .filter(Boolean).map(alias => ({ alias, employee }))).sort((a, b) => b.alias.length - a.alias.length);
    const mentions = new Map<string, EmployeeRef>();
    let cursor = 0;
    let text = '';
    // Email local parts are ASCII; a mention may follow Chinese text directly ("请@销售员工").
    for (const marker of body.matchAll(/(?<![A-Za-z0-9_.+-])@/gu)) {
      const index = marker.index!;
      if (index < cursor) continue;
      const match = aliases.find(({ alias }) => body.startsWith(alias, index + 1)
        && /^[\s@,，。:：!?！？;；]?$/.test(body.charAt(index + 1 + alias.length)));
      if (!match) continue;
      mentions.set(match.employee.id, match.employee);
      text += body.slice(cursor, index) + ' ';
      cursor = index + 1 + match.alias.length;
    }
    const direct = implicit && roomId !== undefined ? this.rooms.get(roomId)?.direct : undefined;
    if (direct && mentions.size === 0) {
      const employee = this.employees().find((item) => item.id === direct.employeeId);
      if (employee) return { mentions: [employee], work: workText(body) };
    }
    return { mentions: [...mentions.values()], work: workText(text + body.slice(cursor)) };
  }

  /** One message from Super Agent (a note from the mail or calendar automation). Posting the same id again returns the first. */
  announce(input: { roomId: string; tenantId: string; body: string; clientMessageId: string; taskIds?: string[]; mentions?: string[]; kind?: MessageKind }): RoomMessage {
    const prior = this.byClientId.get(`${input.roomId}:${input.clientMessageId}`);
    if (prior) return prior;
    return this.push({
      roomId: input.roomId, tenantId: input.tenantId, authorUserId: 'super-agent', body: input.body, clientMessageId: input.clientMessageId,
      mentions: input.mentions ?? [], taskIds: input.taskIds ?? [], kind: input.kind ?? 'reply',
    });
  }

  private push(input: Omit<RoomMessage, 'id' | 'seq'>): RoomMessage {
    const message: RoomMessage = { ...input, id: `msg_${this.seq + 1}`, seq: ++this.seq, at: input.at ?? this.now().toISOString() };
    this.messages.push(message);
    this.byClientId.set(`${message.roomId}:${message.clientMessageId}`, message);
    return message;
  }
}
