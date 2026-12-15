import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import './execution.css';
import { authHeaders } from '../api';
import { useLang, type Lang } from '../i18n';
import { roomMessage, roomText } from './command-room-copy';
import { CommandWorkflowPanel } from './CommandWorkflowPanel';
import { WorkerApprovals } from './WorkerApprovals';
import { Icon } from '../components/Icon';
import { RichText } from '../components/RichText';
import { McpSignIn } from './McpSignIn';
import { RoomKnowledge } from './RoomKnowledge';
import { RoomTimeline } from './RoomTimeline';
import { loadRoomSecrets, SecretCard, type RoomSecret } from './RoomSecrets';
import { chooseRoom, DEFAULT_ROOM_ID, markSeen, presenceLabel, type IncomingChat, rememberedRoom, rememberRoom, RoomGroupSheet, RoomList, roomLabel, standsFor, type DirectChat, type RoomGroup } from './RoomGroups';
import { memberLabel } from './EmployeeOwner';
import { api } from '../api';
import { sendWithRetry } from './room-send';
import { messageTime } from './room-time';
import {
  carriesFiles, discardRoomFile, FilePreview, MAX_FILES_PER_MESSAGE, MessageFiles, PendingFiles, RoomFilesList, sizeLabel, uploadRoomFile,
  DEFAULT_MAX_BYTES, type FileRef, type PendingFile, type RoomFile,
} from './RoomFiles';

/**
 * Command room (PRD §3.7), layout and copy from the accepted v12 prototype. Everything on the page comes from the
 * server: the people and digital employees from /room/roster (which reads the employee module), the conversation
 * from /room/stream, the tasks from /room/tasks. There is no sample transcript; an empty room is shown as empty.
 * Root stays fixed; the transcript and the task list scroll.
 */
const POLL_MS = 4000;

export type MessageKind = 'message' | 'reply' | 'report' | 'review' | 'cancel' | 'hold' | 'resume' | 'contract' | 'nudge';

function TypingBubble({ who, what, data }: { who: string; what: string; data: string }) {
  return <div className="room-typing" data-typing={data} role="status">
    <strong>{who}</strong>
    <span className="room-typing-what">{what}</span>
    <span className="room-dots" aria-hidden="true"><i /><i /><i /></span>
  </div>;
}

export interface ApiMessage {
  id: string;
  seq: number;
  authorUserId: string;
  body: string;
  taskIds: string[];
  kind?: MessageKind;
  clientMessageId?: string;
  /** When it was said (ISO time); absent on messages from before times were kept. */
  at?: string;
  /** Files sent with the message. */
  attachments?: FileRef[];
}


/**
 * A computer reports several steps per task (received, started, processing). The conversation keeps only the
 * latest step of each task, and none once the task has its report: progress is a state, not a thread.
 */
export function collapseProgress<T extends Pick<ApiMessage, 'id' | 'kind' | 'taskIds' | 'clientMessageId' | 'attachments'>>(messages: readonly T[]): T[] {
  const reported = new Set(messages.filter((message) => message.kind === 'report').flatMap((message) => message.taskIds));
  const latest = new Map<string, string>();
  // A report, a file, and an employee's request for a sealed credential (its card) stay; progress lines collapse.
  const kept = (message: T) => !fromComputer(message) || message.kind === 'report' || (message.attachments?.length ?? 0) > 0
    || (message.clientMessageId?.startsWith('worker-secret:') ?? false);
  for (const message of messages) {
    if (kept(message)) continue;
    for (const taskId of message.taskIds) latest.set(taskId, message.id);
  }
  return messages.filter((message) => {
    if (kept(message)) return true;
    return message.taskIds.every((taskId) => !reported.has(taskId) && latest.get(taskId) === message.id);
  });
}

/** Sent by the employee's Link computer (progress or report), not typed by a person. */
export function fromComputer(message: Pick<ApiMessage, 'clientMessageId'>): boolean {
  return message.clientMessageId?.startsWith('worker-') ?? false;
}

/** Link's fixed status lines (apps/link), shown in the reader's language. */
const LINK_TEXT_ZH: Record<string, string> = {
  'Link received the task.': '电脑已领取任务。',
  'Agent started.': '已开始执行。',
  'Agent is processing the task.': '正在处理任务…',
  'Agent returned a response.': '已得到结果，正在整理。',
  'claude-code requires sign-in.': '电脑上的 Claude Code 需要重新登录，已在那台电脑上打开登录。登录后会自动重试。',
  'codex requires sign-in.': '电脑上的 Codex 需要重新登录，已在那台电脑上打开登录。登录后会自动重试。',
  'cursor requires sign-in.': '电脑上的 Cursor CLI 需要重新登录，已在那台电脑上打开登录。登录后会自动重试。',
  'copilot requires sign-in.': '电脑上的 GitHub Copilot CLI 需要重新登录，已在那台电脑上打开登录。登录后会自动重试。',
  'gemini requires sign-in.': '电脑上的 Gemini CLI 需要重新登录，已在那台电脑上打开登录。登录后会自动重试。',
  'qwen requires sign-in.': '电脑上的 Qwen Code 需要重新登录，已在那台电脑上打开登录。登录后会自动重试。',
  'Project directory or local agent is unavailable.': '电脑上找不到项目文件夹或本地 Agent。',
  'Agent CLI could not be started.': '本地 Agent 没能启动。',
};

export function computerText(body: string, lang: Lang): string {
  if (lang !== 'zh') return body;
  const exact = LINK_TEXT_ZH[body.trim()];
  if (exact) return exact;
  const failed = /^Agent CLI did not return a completed result\.\s*(.*)$/s.exec(body.trim());
  return failed ? '本地 Agent 没有给出结果。' + (failed[1] ? ' ' + failed[1] : '') : body;
}

export interface ApiTask {
  id: string;
  title: string;
  status: string;
  assigneeUserId: string;
  waitingReason: string | null;
  employeeId?: string;
  messageId?: string;
  createdByUserId?: string;
  followupTo?: string | null;
  promptSnapshot?: { employeeId: string; promptVersion: number | null; modelTier: string | null; takenAt: string } | null;
  /** Its number in its group (T-1, T-2, …); older tasks have none and use the number in their id. */
  no?: number | null;
  approval?: 'none' | 'required';
  reviewedByUserId?: string | null;
  evidence?: { fields: { subject: string | null; body: string | null }; sent: boolean } | null;
  verification?: 'none' | 'verified' | 'failed';
  inputSupplement?: string | null;
  hold?: { reason: string; responsible: string } | null;
  contract?: { criteria: string; version: number; revisedByUserId: string; at: string } | null;
  runId?: string | null;
  /** Super Agent's notes on the open task; `rejected` is the computer's update it turned down (Link reports it). */
  watch?: { replyDueAt?: string; replyOverdue?: boolean; rejected?: { runId: string; call: 'progress' | 'report'; status: number; code: string; at: string } | null } | null;
  /** What Super Agent told the employee with the task: the requirement explained, and company knowledge for it. */
  brief?: { explanation: string | null; knowledge: Array<{ title: string; quote: string; locator: string }> } | null;
  /** 'chat': something said to the employee for it to answer, not a task: never on the board, no number. */
  turn?: 'chat' | null;
  /** One line: what must be true for the task to count as finished. */
  doneWhen?: string | null;
  /** What the person added to the task after giving it. */
  notes?: string[] | null;
  /** Why it is not moving, who can change that, and when it is looked at next. */
  block?: { reason: string; who: string; since: string; nextCheckAt: string } | null;
  /** What the employee last said about the work in hand. */
  progress?: { text: string; next: string | null; at: string } | null;
}

/** A conversation turn (a question or remark for an employee), as opposed to a task on the board. */
export const isTurn = (task: Pick<ApiTask, 'turn'>): boolean => task.turn === 'chat';

/**
 * The computer had a result (or an update) for this task that Super Agent did not take, e.g. "run_replaced": said on
 * the task until the computer is heard again. Null when there is none.
 */
export function refusedLine(task: Pick<ApiTask, 'watch'>, lang: Lang = 'zh'): string | null {
  const refused = task.watch?.rejected;
  if (!refused) return null;
  if (lang === 'en') return `${refused.call === 'report' ? 'The result' : 'An update'} from the computer was not accepted (${refused.code}).`;
  return `电脑上的${refused.call === 'report' ? '结果' : '进度'}没有被接收（${refused.code}）`;
}

/** The linked run as the server reports it: its approvals and the external attempts the gateway recorded. */
export interface TaskOutcome {
  runId: string;
  runStatus: string;
  eventId: string;
  approvals: Array<{ id: string; status: string; standing: boolean; actionStatus: string | null }>;
  attempts: number;
  actions: Array<{ stepId: string; status: string; calls: number; externalRef: string | null; readback: unknown }>;
}

const RUN_STATUS: Record<string, string> = {
  completed: '已完成', running: '进行中', waiting_human: '等待人工', blocked: '已阻塞', outcome_unknown: '结果未知', failed: '失败',
};

/** Whether an approval still authorises anything. A retired one is closed with no decision. */
export function approvalLine(approval: TaskOutcome['approvals'][number], lang: Lang = 'zh'): string {
  if (approval.standing) return roomText('批准有效', lang);
  return roomText(approval.status === 'closed' || approval.status === 'withdrawn' ? '批准已作废' : '尚未批准', lang);
}

/** The external attempts the gateway recorded for the run, and what the read-back said. */
export function attemptsLine(outcome: Pick<TaskOutcome, 'attempts' | 'actions'>, lang: Lang = 'zh'): string {
  const statuses = outcome.actions.map((action) => action.status);
  if (lang === 'en') {
    const read = statuses.includes('outcome_unknown') ? ' Outcome unknown.' : statuses.includes('confirmed') ? ' Readback verified.' : '';
    return 'External attempts: ' + outcome.attempts + '.' + read + ' Editing the acceptance criteria will not resubmit.';
  }
  const read = statuses.includes('outcome_unknown') ? '，结果未知' : statuses.includes('confirmed') ? '，回读一致' : '';
  return `外部提交 ${outcome.attempts} 次${read}。修改验收契约不会重新提交。`;
}

export function runStatusLabel(status: string, lang: Lang = 'zh'): string {
  return roomText(RUN_STATUS[status] ?? status, lang);
}


export interface RosterEmployee {
  id: string;
  name: string;
  duty: string;
  status: 'active' | 'paused' | 'offline' | 'unconnected';
  ownerUserId: string;
}

export interface RoomViewer {
  userId: string;
  roles: string[];
  owner: boolean;
}

interface Roster {
  viewer: RoomViewer;
  employees: RosterEmployee[];
}

/** One-shot SSE body from GET /api/v1/room/stream. A broken frame is skipped. */
export function roomEventsFromSse(body: string): ApiMessage[] {
  return body.split('\n\n').flatMap((block) => {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(line.startsWith('data: ') ? 6 : 5))
      .join('\n');
    if (!data) return [];
    try {
      const message = JSON.parse(data) as ApiMessage;
      if (typeof message?.id !== 'string' || typeof message.body !== 'string') return [];
      return [{ ...message, taskIds: Array.isArray(message.taskIds) ? message.taskIds : [] }];
    } catch {
      return [];
    }
  });
}

export function roomDraftKey(key: string, shift: boolean): 'send' | 'newline' {
  return key === 'Enter' && !shift ? 'send' : 'newline';
}

export function nextRoomCursor(messages: readonly ApiMessage[], after: number): number {
  return messages.reduce((max, message) => (Number.isFinite(message.seq) ? Math.max(max, message.seq) : max), after);
}

/** Adds messages the page does not have yet and keeps the room's order. A message already shown is not replaced. */
export function mergeRoomMessages(current: readonly ApiMessage[], incoming: readonly ApiMessage[]): ApiMessage[] {
  const seen = new Set(current.map((message) => message.id));
  const added = incoming.filter((message) => !seen.has(message.id) && (seen.add(message.id), true));
  if (added.length === 0) return current as ApiMessage[];
  const order = (message: ApiMessage) => (Number.isFinite(message.seq) ? message.seq : Number.MAX_SAFE_INTEGER);
  return [...current, ...added].sort((a, b) => order(a) - order(b));
}

/**
 * What a key does while the @ list is open: arrows move the highlight (wrapping round), Enter or Tab picks the
 * highlighted employee instead of sending, Escape closes the list. Any other key is left to the text box.
 */
export function mentionKey(key: string, active: number, count: number): { move: number } | 'pick' | 'close' | null {
  if (key === 'Escape') return 'close';
  if (count === 0) return null;
  if (key === 'ArrowDown') return { move: (active + 1) % count };
  if (key === 'ArrowUp') return { move: (active - 1 + count) % count };
  if (key === 'Enter' || key === 'Tab') return 'pick';
  return null;
}

/** Whether a message names a digital employee itself: then the person assigns the work, not Super Agent. */
export function namesAnEmployee(body: string, employees: { name: string }[]): boolean {
  return employees.some((employee) => employee.name && body.includes(`@${employee.name}`));
}

/**
 * The task card shown under a message. A person's own message shows the task it created when Super Agent did not
 * answer it (they assigned it themselves); everyone else's message shows the task it is about.
 */
export function messageTask<T extends { id: string; messageId?: string }>(
  message: { id: string; taskIds: string[] }, mine: boolean, tasks: T[], messages: { clientMessageId?: string }[],
): T | undefined {
  const linked = message.taskIds.map((id) => tasks.find((task) => task.id === id)).filter((task): task is T => Boolean(task)).slice(-1)[0];
  if (!mine) return linked;
  if (!linked || linked.messageId !== message.id) return undefined;
  return messages.some((other) => other.clientMessageId === `reply:${message.id}`) ? undefined : linked;
}

/** Picking an employee writes "@name " into the draft. A trailing "@" the person just typed is not doubled. */
export function insertMention(draft: string, name: string): string {
  return mentionAt(draft, name, draft.length).text;
}

/** Whether the character just before the caret is an "@" (or the full-width "＠" a Chinese keyboard may type). */
export function atSignBefore(draft: string, caret: number): boolean {
  return caret > 0 && (draft[caret - 1] === '@' || draft[caret - 1] === '＠');
}

/**
 * The same, where the caret is: a person may write the words first and go back to name someone. The "@" typed just
 * before the caret is not doubled, and the text after the caret stays. Returns the draft and where typing continues.
 */
export function mentionAt(draft: string, name: string, caret: number): { text: string; caret: number } {
  const at = Math.max(0, Math.min(caret, draft.length));
  const before = atSignBefore(draft, at) ? draft.slice(0, at - 1) : draft.slice(0, at);
  const after = draft.slice(at).replace(/^[ \t]/u, '');
  const head = `${before}${before === '' || /\s$/u.test(before) ? '' : ' '}@${name} `;
  return { text: head + after, caret: head.length };
}

/** Drafts are kept per signed-in person, so one person's unsent text never shows up under another identity. */
export function draftStorageKey(userId: string, roomId: string = DEFAULT_ROOM_ID): string {
  return `superagent.room-draft.${roomId}.${userId}`;
}

function readDraft(userId: string, roomId: string): string {
  try {
    return window.localStorage.getItem(draftStorageKey(userId, roomId)) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(userId: string, roomId: string, value: string): void {
  try {
    if (value) window.localStorage.setItem(draftStorageKey(userId, roomId), value);
    else window.localStorage.removeItem(draftStorageKey(userId, roomId));
  } catch {
    // Storage can be unavailable (private window); the draft then lives only in this page.
  }
}

/** What an agent in the room is doing right now, from the roster, the tasks and whether a message is being read. */
export type AgentState = 'thinking' | 'working' | 'queued' | 'idle' | 'offline' | 'paused' | 'unconnected';

export function agentStates(
  employees: readonly RosterEmployee[],
  tasks: readonly Pick<ApiTask, 'employeeId' | 'status'>[],
  superAgentThinking: boolean,
): { superAgent: AgentState; employees: Record<string, { state: AgentState; open: number }> } {
  const result: Record<string, { state: AgentState; open: number }> = {};
  for (const employee of employees) {
    const mine = tasks.filter((task) => task.employeeId === employee.id);
    const open = mine.filter((task) => task.status === 'assigned' || task.status === 'waiting' || task.status === 'running').length;
    const state: AgentState = employee.status === 'paused' ? 'paused'
      : employee.status === 'unconnected' ? 'unconnected'
        : employee.status === 'offline' ? 'offline'
          : mine.some((task) => task.status === 'running') ? 'working'
            : open > 0 ? 'queued' : 'idle';
    result[employee.id] = { state, open };
  }
  return { superAgent: superAgentThinking ? 'thinking' : 'idle', employees: result };
}

const AGENT_STATE_LABEL: Record<AgentState, string> = {
  thinking: '思考中', working: '干活中', queued: '排队中', idle: '空闲', offline: '掉线', paused: '已暂停', unconnected: '未连接电脑',
};

/** A short, stable task number people can say out loud: its number in its group (T-3), or task_24 → T-24 for older tasks. */
export function taskCode(task: string | { id: string; no?: number | null }): string {
  if (typeof task !== 'string' && typeof task.no === 'number') return `T-${task.no}`;
  const id = typeof task === 'string' ? task : task.id;
  const match = /(\d+)$/.exec(id);
  return match ? `T-${match[1]}` : id;
}

/** How long ago something started, in the reader's language: 刚刚, 4 分钟, 2 小时. */
export function elapsedLabel(since: string | undefined, now: number, lang: Lang = 'zh'): string {
  const started = since ? Date.parse(since) : NaN;
  if (Number.isNaN(started)) return '';
  const minutes = Math.max(0, Math.floor((now - started) / 60_000));
  if (minutes < 1) return lang === 'zh' ? '刚刚' : 'just now';
  if (minutes < 60) return lang === 'zh' ? `${minutes} 分钟` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return lang === 'zh' ? `${hours} 小时` : `${hours} h`;
  return lang === 'zh' ? `${Math.floor(hours / 24)} 天` : `${Math.floor(hours / 24)} d`;
}

/** Two letters for an avatar: SA for Super Agent, initials of a name otherwise. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length > 1 && /^[A-Za-z]/.test(words[0]!)) return (words[0]![0]! + words[1]![0]!).toUpperCase();
  return name.trim().slice(0, /^[A-Za-z]/.test(name.trim()) ? 2 : 1).toUpperCase();
}

function AgentRow({ id, name, role, state, extra, detail, tag, speaking, onPick, icon }: {
  id: string; name: string; role: string; state: AgentState; extra?: string; detail?: string; tag?: string; speaking: boolean; onPick?: () => void; icon: ReactNode;
}) {
  const [lang] = useLang();
  const t = (copy: string) => roomText(copy, lang);
  const busy = state === 'thinking' || state === 'working';
  const body = <>
    <span className={`room-agent-avatar is-${state}`} aria-hidden="true">{icon}</span>
    <span className="room-agent-text">
      <span className="room-agent-name"><strong>{name}</strong>{tag ? <span className="room-tag is-accent">{tag}</span> : null}</span>
      <small>{role}</small>
    </span>
    <span className={`room-agent-state is-${state}`}>
      {busy ? <span className="room-dots" aria-hidden="true"><i /><i /><i /></span> : <i className="room-agent-dot" aria-hidden="true" />}
      {t(AGENT_STATE_LABEL[state])}{extra ? <em>{extra}</em> : null}{detail ? <em>· {detail}</em> : null}
    </span>
  </>;
  return <li className={`room-agent${speaking ? ' is-speaking' : ''}`} data-agent={id} data-state={state}>
    {onPick ? <button type="button" onClick={onPick} title={t('交办')}>{body}</button> : <div>{body}</div>}
  </li>;
}

const EMPLOYEE_STATE: Record<RosterEmployee['status'], string> = {
  active: '在线',
  paused: '已暂停',
  offline: '不在线',
  unconnected: '未连接',
};

export function employeeName(employees: readonly RosterEmployee[], employeeId: string | undefined, lang: Lang = 'zh'): string {
  return employees.find((employee) => employee.id === employeeId)?.name ?? roomText('数字员工', lang);
}

export function taskStatusLabel(task: Pick<ApiTask, 'status' | 'waitingReason'>, lang: Lang = 'zh'): string {
  if (task.status === 'completed' || task.status === 'reviewed') return roomText('已完成', lang);
  if (task.status === 'reported') return roomText('待复核', lang);
  if (task.status === 'cancelled') return roomText('已取消', lang);
  if (task.status === 'rejected') return roomText('已退回', lang);
  if (task.status === 'outcome_unknown') return roomText('结果未知', lang);
  if (task.status === 'waiting') {
    const kind = taskWaitKind(task);
    const reason = task.waitingReason ?? '等待';
    if (kind === 'not_done') return task.waitingReason === '没有做成' ? roomText('未完成', lang) : `${roomText('未完成', lang)} · ${roomText(reason, lang)}`;
    if (kind === 'blocked') return `${roomText('阻塞', lang)} · ${roomText(reason, lang)}`;
    return roomText(reason, lang);
  }
  return roomText('进行中', lang);
}

/**
 * What a waiting task is really waiting on (the server classifies it the same way): it resumes by itself ("waiting"),
 * a person has to act ("blocked"), or the employee tried and could not do it ("not_done").
 */
export function taskWaitKind(task: Pick<ApiTask, 'status' | 'waitingReason'>): 'waiting' | 'blocked' | 'not_done' | null {
  if (task.status !== 'waiting') return null;
  if (task.waitingReason === '没有做成' || task.waitingReason === '执行失败') return 'not_done';
  if (task.waitingReason === '等待连接' || task.waitingReason === '等待上一步' || !task.waitingReason) return 'waiting';
  return 'blocked';
}

export function taskLine(task: ApiTask, employees: readonly RosterEmployee[], lang: Lang = 'zh'): string {
  return `${taskStatusLabel(task, lang)} · ${employeeName(employees, task.employeeId, lang)}`;
}

/** An unsent draft says so. The evidence object itself is never printed. */
export function unsentDraftBoundary(task: Pick<ApiTask, 'title' | 'evidence'>): '尚未发送' | null {
  if (!task.evidence || task.evidence.sent) return null;
  if (!task.title.includes('草稿')) return null;
  return '尚未发送';
}

/** Drawer overview: the title and, for an unsent draft, the boundary. No implementation JSON. */
export function resultOverview(task: Pick<ApiTask, 'title' | 'evidence'>, lang: Lang = 'zh'): string {
  const boundary = unsentDraftBoundary(task);
  if (boundary && lang === 'en') return task.title + ' (' + roomText(boundary, lang) + ')';
  return boundary ? `${task.title}。${boundary}` : task.title;
}

export function supplementError(text: string): '请填写' | null {
  return text.trim() ? null : '请填写';
}

/** Incoming room events do not replace a workflow draft the person is still editing. */
export function applyAsyncReport<T>(draft: T): T {
  return draft;
}

/** The reports attached to a task, oldest first. Only a report counts: follow-ups and notices are not results. */
export function taskReports(task: Pick<ApiTask, 'id'>, messages: readonly ApiMessage[]): ApiMessage[] {
  return messages.filter((message) => message.kind === 'report' && message.taskIds.includes(task.id));
}

const OPEN_STATUS = new Set(['assigned', 'running', 'waiting']);

/** What this person may do with a task. The server decides again on every call; this only hides dead buttons. */
export interface TaskActions { report: boolean; review: boolean; cancel: boolean; followup: boolean; resume: boolean; contract: boolean; retry: boolean; startAnyway: boolean; tookEffect: boolean }

/** A task held because its employee disconnected. Only reconnecting the employee and resuming it moves it on. */
export function waitingForConnection(task: Pick<ApiTask, 'status' | 'waitingReason'>): boolean {
  return task.status === 'waiting' && task.waitingReason === '等待连接';
}

export function taskActions(task: ApiTask, viewer: RoomViewer | null): TaskActions {
  if (!viewer) return { report: false, review: false, cancel: false, followup: false, resume: false, contract: false, retry: false, startAnyway: false, tookEffect: false };
  const asked = viewer.owner || task.createdByUserId === viewer.userId;
  return {
    report: task.assigneeUserId === viewer.userId && OPEN_STATUS.has(task.status),
    review: false,
    // The person whose employee has it may withdraw it once the employee could not do it, and send it again.
    cancel: (asked || (task.assigneeUserId === viewer.userId && needsPerson(task))) && OPEN_STATUS.has(task.status),
    followup: (asked || task.assigneeUserId === viewer.userId) && task.status !== 'cancelled',
    resume: asked && waitingForConnection(task),
    contract: asked && task.status !== 'cancelled',
    // Not done, or stuck on something a person fixed outside the room (a sign-in): send the same task again.
    retry: (asked || task.assigneeUserId === viewer.userId) && needsPerson(task) && task.status === 'waiting' && task.approval !== 'required' && !task.hold
      && task.waitingReason !== '前置未完成',
    // It waits for another task: whoever asked (for work Super Agent started, the employee's owner) may let it start.
    startAnyway: (asked || (task.createdByUserId === 'super-agent' && task.assigneeUserId === viewer.userId))
      && task.status === 'waiting' && (task.waitingReason === '前置未完成' || task.waitingReason === '等待上一步'),
    // Something outside may have happened already: a person checked, and it did.
    tookEffect: (asked || task.assigneeUserId === viewer.userId) && task.status === 'waiting' && task.waitingReason === '待核实',
  };
}

/** For a task that needs a person: what that person does next, in one sentence. */
export function nextStepHint(task: Pick<ApiTask, 'status' | 'waitingReason'>): string | null {
  const kind = taskWaitKind(task);
  if (task.waitingReason === '待核实' && kind) return '对外操作有没有生效还不确定，不会自动重试。先去核实：已经生效就点「已生效，算完成」，没有生效再点「重试」。';
  if (task.waitingReason === '前置未完成' && kind) return '它等的前一个任务没有完成或已取消。可以先处理那个任务，也可以点「不等了，直接开始」，或取消。';
  if (kind === 'not_done') return '员工试过但没做成，原因见下方「结果与证据」。先把它说的问题解决（例如按提示登录），再点「重试」；不需要了就点「取消任务」。';
  if (kind === 'blocked') return '员工在等人处理（见状态里的原因）。处理好后点「重试」；不需要了就点「取消任务」。';
  if (task.status === 'reported' || task.status === 'outcome_unknown') return '员工已回报，看一下下方的结果是否符合要求；有问题就点「追问」。';
  return null;
}

/**
 * Where a task sits on the board, by who has to act next.
 * - attention: a person must act: the employee could not do it (未完成), it is blocked on a person (阻塞), or a report
 *   waits to be checked (待复核).
 * - open: the employee has it or it resumes by itself: sent, working, waiting for its computer to connect.
 * - done / cancelled.
 */
export type BoardLane = 'attention' | 'open' | 'done' | 'cancelled';
export function boardLane(task: Pick<ApiTask, 'status' | 'waitingReason'>): BoardLane {
  if (task.status === 'cancelled' || task.status === 'rejected') return 'cancelled';
  if (task.status === 'completed' || task.status === 'reviewed') return 'done';
  if (needsPerson(task) || task.status === 'reported' || task.status === 'outcome_unknown') return 'attention';
  return 'open';
}

function needsPerson(task: Pick<ApiTask, 'status' | 'waitingReason'>): boolean {
  const kind = taskWaitKind(task);
  return kind === 'not_done' || kind === 'blocked';
}

export function messageKindLabel(message: ApiMessage, tasks: readonly ApiTask[], lang: Lang = 'zh'): string {
  // What an employee answers in conversation is a reply; only a task has a report.
  const about = message.taskIds.map((id) => tasks.find((task) => task.id === id)).filter((task): task is ApiTask => Boolean(task));
  const talk = about.length > 0 && about.every(isTurn);
  if (message.kind === 'report') return roomText(talk ? '回复' : '回报', lang);
  if (message.kind === 'review') return roomText('复核', lang);
  if (message.kind === 'cancel') return roomText('取消', lang);
  if (message.kind === 'hold') return roomText('等待连接', lang);
  if (message.kind === 'resume') return roomText('恢复', lang);
  if (message.kind === 'contract') return roomText('验收契约', lang);
  if (message.kind === 'nudge') return roomText('提醒', lang);
  if (message.kind === 'reply') return roomText(fromComputer(message) ? '进度' : message.taskIds.length > 0 && !talk ? '任务' : '回复', lang);
  return roomText(tasks.some((task) => task.messageId === message.id && !isTurn(task)) ? '派活' : '消息', lang);
}

export function actorLabel(message: ApiMessage, viewer: RoomViewer | null, tasks: readonly ApiTask[], employees: readonly RosterEmployee[], lang: Lang = 'zh'): string {
  if (message.authorUserId === 'super-agent') return roomText('超级智能体', lang);
  if (message.kind === 'report' || fromComputer(message)) {
    const task = tasks.find((item) => message.taskIds.includes(item.id));
    return employeeName(employees, task?.employeeId, lang);
  }
  return roomText(viewer && message.authorUserId === viewer.userId ? '我' : '同事', lang);
}

/** Who can move a blocked task on, as the server names them (room/board.ts). */
const BLOCK_WHO: Record<string, string> = { requester: '发起人', computer_owner: '员工电脑的负责人', company_owner: '企业负责人', system: '系统自动处理' };

const REFUSALS: Record<string, string> = {
  not_assignee: '只有被指派的同事能回报这条任务。',
  task_closed: '这条任务已经结束，不能再改。',
  task_reported: '这条任务已经回报完成，不能挂起或要求补充。',
  not_reported: '还没有回报，不能操作。',
  evidence_failed: '证据核验未通过，不能算完成。',
  empty_supplement: '请填写要补充的内容。',
  forbidden: '你不能对这条任务做这个操作。',
  task_not_found: '找不到这条任务。',
  employee_offline: '数字员工还没有重新连接。请先在「数字员工」里恢复它，再恢复这条任务。',
  contract_unchanged: '验收契约没有变化。',
  invalid_contract: '请写清楚怎样才算完成（不超过 2000 字）。',
  not_waiting: '这条任务现在不在等待这个操作的状态，可能刚刚已经变了。',
};

function newId(prefix: string): string {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
}

/**
 * The command room: the group picker on the title row and the open group's conversation. Switching groups starts the
 * conversation afresh (its own messages, tasks, files and draft). The groups come from /room/rooms.
 */
export function CommandRoomPage() {
  const [lang] = useLang();
  const [rooms, setRooms] = useState<RoomGroup[]>([]);
  const [canCreate, setCanCreate] = useState(false);
  const [current, setCurrent] = useState<string>(() => (typeof window === 'undefined' ? DEFAULT_ROOM_ID : rememberedRoom() ?? DEFAULT_ROOM_ID));
  const [sheet, setSheet] = useState<'create' | 'edit' | null>(null);
  const [viewerId, setViewerId] = useState<string | null>(null);
  /** Every digital employee, with this person's one-to-one chat with it once there is one. */
  const [chats, setChats] = useState<DirectChat[]>([]);
  /** Chats other people started with a digital employee this person stands for. */
  const [incoming, setIncoming] = useState<IncomingChat[]>([]);
  /** The company's people by id, to say whom each digital employee stands for. */
  const [owners, setOwners] = useState<ReadonlyMap<string, string>>(new Map());

  const loadRooms = useCallback(async (select?: string) => {
    const [res, direct] = await Promise.all([
      api<{ rooms?: RoomGroup[]; canCreate?: boolean }>('/api/v1/room/rooms').catch(() => null),
      api<{ chats?: DirectChat[]; incoming?: IncomingChat[] }>('/api/v1/room/direct').catch(() => null),
    ]);
    if (!res || res.status >= 300 || !res.body.rooms) return;
    const list = res.body.rooms;
    const people = direct && direct.status < 300 && Array.isArray(direct.body.chats) ? direct.body.chats : [];
    setRooms(list);
    const asking = direct && direct.status < 300 && Array.isArray(direct.body.incoming) ? direct.body.incoming : [];
    setChats(people);
    setIncoming(asking);
    setCanCreate(res.body.canCreate === true);
    // A chat can be the open conversation too.
    const open = [...list, ...people.filter((chat) => chat.roomId).map((chat) => ({ id: chat.roomId! })), ...asking.map((chat) => ({ id: chat.roomId }))];
    setCurrent((previous) => chooseRoom(open, select ?? previous));
  }, []);

  /** Opens the chat with a digital employee, making it the first time (the server keeps one per person and employee). */
  const openChat = useCallback(async (employeeId: string) => {
    const res = await api<{ room?: RoomGroup }>('/api/v1/room/direct', { method: 'POST', body: JSON.stringify({ employeeId }) }).catch(() => null);
    if (res?.body.room && res.status < 300) await loadRooms(res.body.room.id);
  }, [loadRooms]);

  useEffect(() => { void loadRooms(); }, [loadRooms]);
  // The people's names, read again whenever a digital employee answers to someone not looked up yet (a new member, or
  // an employee handed over).
  const askedOwners = useRef(new Set<string>());
  useEffect(() => {
    const unknown = [...chats.map((item) => item.employee.ownerUserId), ...incoming.map((item) => item.fromUserId)]
      .filter((id) => id && !owners.has(id) && !askedOwners.current.has(id));
    if (!unknown.length) return;
    for (const id of unknown) askedOwners.current.add(id);
    // Not cancelled when the list refreshes meanwhile: the answer is still the newest directory.
    void api<{ members?: Array<{ userId: string; displayName?: string | null; email?: string | null; roles: string[] }> }>('/api/v1/tenancy/members').then((res) => {
      if (res.status >= 300 || !Array.isArray(res.body.members)) return;
      setOwners(new Map(res.body.members.map((member) => [member.userId, memberLabel(member)])));
    }, () => undefined);
  }, [chats, incoming, owners]);
  useEffect(() => { if (rooms.length) rememberRoom(current); }, [current, rooms.length]);
  // The list keeps up with the other groups' conversations (previews and unread dots), as a chat app does.
  useEffect(() => {
    const tick = window.setInterval(() => { void loadRooms(); }, 8_000);
    return () => window.clearInterval(tick);
  }, [loadRooms]);

  const room = rooms.find((item) => item.id === current) ?? null;
  const chat = room ? null : chats.find((item) => item.roomId === current) ?? null;
  const asked = room || chat ? null : incoming.find((item) => item.roomId === current) ?? null;
  const askedBy = asked ? owners.get(asked.fromUserId) ?? asked.fromUserId : '';
  // The open group's name on the conversation's title row, with its settings for whoever manages it. A chat shows the
  // digital employee, the person it stands for, and whether it is online.
  const title = chat ? (
    <div className="room-title-row room-title-direct" data-room={current} data-direct-employee={chat.employee.id}>
      <span className="room-list-avatar is-person" aria-hidden="true">
        {[...chat.employee.name.trim()][0] ?? '?'}
        <i className={`room-list-presence${chat.employee.status === 'active' ? ' is-online' : ''}`} />
      </span>
      <h2 className="room-title">
        <span className="room-title-name">{chat.employee.name}</span>
        <small className="room-title-purpose">
          {standsFor(chat, owners, viewerId, lang)} · {chat.employee.retired ? (lang === 'en' ? 'Offline (its computer was removed)' : '已下线（所在电脑已移除）') : presenceLabel(chat.employee.status, lang)}{chat.employee.duty ? ` · ${chat.employee.duty}` : ''}
        </small>
      </h2>
    </div>
  ) : asked ? (
    <div className="room-title-row room-title-direct" data-room={current} data-incoming-chat={asked.roomId}>
      <span className="room-list-avatar is-person" aria-hidden="true">{[...askedBy.trim()][0] ?? '?'}</span>
      <h2 className="room-title">
        <span className="room-title-name">{askedBy}</span>
        <small className="room-title-purpose">{(lang === 'en' ? 'Talking to your digital employee {employee}. You answer as yourself.' : '在和你的数字员工 {employee} 私聊。你在这里回复，是你本人在说话。').replace('{employee}', asked.employee.name)}</small>
      </h2>
    </div>
  ) : room ? (
    <div className="room-title-row" data-room={room.id}>
      <h2 className="room-title">
        <span className="room-title-name">{roomLabel(room, lang)}</span>
        {room.purpose ? <small className="room-title-purpose">{room.purpose}</small> : null}
      </h2>
      {room.canManage && !room.isDefault ? (
        <button type="button" className="btn room-group-settings" onClick={() => setSheet('edit')} title={lang === 'en' ? 'Group settings' : '群设置'} aria-label={lang === 'en' ? 'Group settings' : '群设置'}>
          <Icon name="settings" size={14} />
        </button>
      ) : null}
    </div>
  ) : null;
  return <div className="room-shell">
    <RoomList rooms={rooms} chats={chats} incoming={incoming} owners={owners} viewerId={viewerId} current={current} canCreate={canCreate} lang={lang}
      onSelect={(roomId) => setCurrent(roomId)} onOpenChat={(employeeId) => void openChat(employeeId)} onCreate={() => setSheet('create')} />
    <RoomConversation key={current} roomId={current} switcher={title} onViewer={setViewerId}
      direct={chat ? { name: chat.employee.name, owner: standsFor(chat, owners, viewerId, lang), ...(chat.employee.retired ? { retired: {
        successor: (() => { const by = chat.employee.retired.takenOverBy; const next = by ? chats.find((item) => item.employee.id === by) : null; return next ? { id: next.employee.id, name: next.employee.name } : null; })(),
        open: (employeeId: string) => void openChat(employeeId),
      } } : {}) } : asked ? { name: asked.employee.name, owner: '', from: askedBy } : null} />
    {sheet ? (
      <RoomGroupSheet room={sheet === 'edit' ? room : null} viewerId={viewerId} lang={lang} onClose={() => setSheet(null)}
        onSaved={(saved) => { setSheet(null); void loadRooms(saved.id); }}
        onArchived={() => { setSheet(null); void loadRooms(DEFAULT_ROOM_ID); }} />
    ) : null}
  </div>;
}

/**
 * One conversation: a group's, or a one-to-one chat with a digital employee (`direct`). In a chat everything said goes
 * to that employee without an @, and its replies and reports come back the same way they do in a group.
 */
function RoomConversation({ roomId, switcher, onViewer, direct = null }: {
  roomId: string; switcher: ReactNode; onViewer?: (userId: string | null) => void;
  /** A chat with a digital employee; `from` is set when someone else started it with one this person stands for. */
  direct?: { name: string; owner: string; from?: string; retired?: { successor: { id: string; name: string } | null; open: (employeeId: string) => void } } | null;
}) {
  const [roster, setRoster] = useState<Roster | null>(null);
  const [offline, setOffline] = useState(false);
  const [messages, setMessages] = useState<ApiMessage[]>([]);
  const [tasks, setTasks] = useState<ApiTask[]>([]);
  const [draft, setDraft] = useState('');
  const [followupId, setFollowupId] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [routingMessage, setRoutingMessage] = useState<string | null>(null);
  const [mentionOpen, setMentionOpen] = useState(false);
  /** The highlighted row of the @ list, moved with the arrow keys. */
  const [mentionActive, setMentionActive] = useState(0);
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [reportDraft, setReportDraft] = useState('');
  const [supplementDraft, setSupplementDraft] = useState('');
  const [supplementHelp, setSupplementHelp] = useState('');
  const [contractDraft, setContractDraft] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ taskId: string; data: TaskOutcome | null } | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  // The task drawer closes like a side sheet: a click anywhere outside it, or Escape. Opening another task, a dialog
  // over the page, or something half-written in the drawer (a report, a supplement, a contract) keeps it open.
  useEffect(() => {
    if (!openTaskId) return;
    const writing = () => Boolean(reportDraft.trim() || supplementDraft.trim() || (contractDraft ?? '').trim());
    const away = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || !target.isConnected || drawerRef.current?.contains(target)) return;
      if (target.closest('[data-task], [data-open-task], [role="dialog"], .room-sheet-backdrop')) return;
      if (writing()) return;
      setContractDraft(null);
      setOpenTaskId(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('[role="dialog"]') || writing()) return;
      setContractDraft(null);
      setOpenTaskId(null);
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', escape); };
  }, [openTaskId, reportDraft, supplementDraft, contractDraft]);
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const [acting, setActing] = useState(false);
  /** Which agent just spoke: its row in the roster pulses for a moment. */
  const [speaking, setSpeaking] = useState<string | null>(null);
  /** Files in the composer (uploaded, sent with the next message), the room's file list, and the open preview. */
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [roomFiles, setRoomFiles] = useState<RoomFile[] | null>(null);
  const [maxFileBytes, setMaxFileBytes] = useState(DEFAULT_MAX_BYTES);
  const [previewFile, setPreviewFile] = useState<FileRef | null>(null);
  /** Sealed credential cards in this room (RoomSecrets.tsx): an employee's request, with its field, in the chat. */
  const [secrets, setSecrets] = useState<RoomSecret[]>([]);
  const [sideTab, setSideTab] = useState<'tasks' | 'members' | 'files' | 'knowledge' | 'timeline'>('tasks');
  const [dragging, setDragging] = useState(false);
  const filePicker = useRef<HTMLInputElement | null>(null);
  const lastSeq = useRef(0);
  // Business workflows live behind a header button (prototype); a #room?workflow= link opens them directly.
  const linkedWorkflow = () => {
    if (typeof window === 'undefined') return false;
    const query = new URLSearchParams(window.location.hash.split('?')[1]);
    return query.has('workflow') || query.has('workflows');
  };
  const [flowsOpen, setFlowsOpen] = useState(linkedWorkflow);
  useEffect(() => {
    const open = () => { if (linkedWorkflow()) setFlowsOpen(true); };
    window.addEventListener('hashchange', open);
    return () => window.removeEventListener('hashchange', open);
  }, []);
  const [showAllTasks, setShowAllTasks] = useState(false);
  /** Which part of the conversation to show, and a text search over it. */
  const [streamFilter, setStreamFilter] = useState<'all' | 'tasks' | 'reports' | 'progress' | 'mine'>('all');
  const [streamQuery, setStreamQuery] = useState('');
  const [showCancelled, setShowCancelled] = useState(false);
  /** A minute clock for "working for 4 分钟". */
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(tick);
  }, []);
  const summaryRef = useRef<HTMLDivElement | null>(null);

  const cursor = useRef(0);
  const pulling = useRef(false);
  const pullAgain = useRef(false);
  const pending = useRef<{ id: string; body: string; followupTo: string | null; replyTo?: string | null; files?: string } | null>(null);
  const actionId = useRef<{ key: string; id: string } | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  const input = useRef<HTMLTextAreaElement | null>(null);
  // The composer starts at one line and grows with the draft up to a third of the screen.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, Math.round(window.innerHeight / 3))}px`;
  });
  const caretAfterMention = useRef<{ text: string; caret: number } | null>(null);

  const viewer = roster?.viewer ?? null;
  const viewerId = viewer?.userId ?? null;
  useEffect(() => { onViewer?.(viewerId); }, [viewerId, onViewer]);
  const employees = roster?.employees ?? [];

  const pull = useCallback(async () => {
    if (pulling.current) {
      pullAgain.current = true;
      return;
    }
    pulling.current = true;
    try {
      const headers = await authHeaders();
      const [rosterRes, streamRes, tasksRes, filesRes, sealed] = await Promise.all([
        fetch(`/api/v1/room/roster?roomId=${encodeURIComponent(roomId)}`, { headers }),
        fetch(`/api/v1/room/stream?roomId=${encodeURIComponent(roomId)}&after=${cursor.current}`, { headers }),
        fetch(`/api/v1/room/tasks?roomId=${encodeURIComponent(roomId)}`, { headers }),
        fetch(`/api/v1/room/documents?roomId=${encodeURIComponent(roomId)}`, { headers }).catch(() => null),
        loadRoomSecrets(roomId),
      ]);
      if (!rosterRes.ok || !streamRes.ok || !tasksRes.ok) {
        setOffline(true);
        return;
      }
      const nextRoster = (await rosterRes.json()) as Roster;
      const incoming = roomEventsFromSse(await streamRes.text());
      const data = (await tasksRes.json()) as { tasks?: ApiTask[] };
      setOffline(false);
      setRoster(nextRoster);
      cursor.current = nextRoomCursor(incoming, cursor.current);
      markSeen(roomId, cursor.current);
      setMessages((current) => mergeRoomMessages(current, incoming));
      setTasks((data.tasks ?? []).filter((task) => typeof task.id === 'string' && typeof task.title === 'string'));
      if (filesRes?.ok) {
        const list = (await filesRes.json()) as { documents?: RoomFile[]; maxBytes?: number };
        setRoomFiles(Array.isArray(list.documents) ? list.documents : []);
        if (typeof list.maxBytes === 'number') setMaxFileBytes(list.maxBytes);
      }
      if (sealed) setSecrets(sealed);
    } catch {
      setOffline(true);
    } finally {
      pulling.current = false;
      if (pullAgain.current) {
        pullAgain.current = false;
        void pull();
      }
    }
  }, []);

  useEffect(() => {
    void pull();
    const timer = setInterval(() => void pull(), POLL_MS);
    return () => clearInterval(timer);
  }, [pull]);

  // The saved draft belongs to the signed-in person. It is restored once they are known and never over typed text.
  useEffect(() => {
    if (!viewerId) return;
    const saved = readDraft(viewerId, roomId);
    if (saved) setDraft((current) => (current === '' ? saved : current));
  }, [viewerId]);

  // New messages keep the view at the latest line only while the reader is already there (or has just sent one).
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages]);
  // The pane can change size after the messages arrived (a checklist above it, a narrower window): stay at the
  // latest line while the reader was there.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight; });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  /** Uploads files into the composer; they are shared when the message is sent. */
  const pendingRef = useRef<PendingFile[]>([]);
  pendingRef.current = pendingFiles;
  const addFiles = useCallback((list: readonly File[]) => {
    const room = Math.max(0, MAX_FILES_PER_MESSAGE - pendingRef.current.length);
    const accepted = list.slice(0, room);
    if (list.length > room) setNotice(`一条消息最多带 ${MAX_FILES_PER_MESSAGE} 个文件。`);
    const added: PendingFile[] = accepted.map((file) => ({
      key: newId('file'), name: file.name, size: file.size,
      state: file.size > maxFileBytes || file.size === 0 ? 'failed' : 'uploading',
      ...(file.size > maxFileBytes ? { reason: `> ${sizeLabel(maxFileBytes)}` } : file.size === 0 ? { reason: '空文件' } : {}),
    }));
    pendingRef.current = [...pendingRef.current, ...added];
    setPendingFiles((current) => [...current, ...added]);
    added.forEach((entry, index) => {
      if (entry.state !== 'uploading') return;
      void uploadRoomFile(roomId, accepted[index]!).then((ref) => {
        // Removed while it was uploading: nobody will send it.
        if (!pendingRef.current.some((item) => item.key === entry.key)) { void discardRoomFile(ref.id); return; }
        setPendingFiles((now) => now.map((item) => (item.key === entry.key ? { ...item, state: 'ready', file: ref } : item)));
      }, () => setPendingFiles((now) => now.map((item) => (item.key === entry.key ? { ...item, state: 'failed' } : item))));
    });
    input.current?.focus();
  }, [maxFileBytes]);

  function removePendingFile(key: string) {
    const gone = pendingRef.current.find((item) => item.key === key);
    if (gone?.file) void discardRoomFile(gone.file.id);
    pendingRef.current = pendingRef.current.filter((item) => item.key !== key);
    setPendingFiles((current) => current.filter((item) => item.key !== key));
  }

  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  useEffect(() => {
    let depth = 0;
    const enter = (event: DragEvent) => {
      if (!carriesFiles(event.dataTransfer?.types)) return;
      event.preventDefault();
      depth++;
      setDragging(true);
    };
    const over = (event: DragEvent) => {
      if (!carriesFiles(event.dataTransfer?.types)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = 'copy';
    };
    const leave = (event: DragEvent) => {
      if (!carriesFiles(event.dataTransfer?.types)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event.dataTransfer?.types)) return;
      // The browser must not open the file in place of the room.
      event.preventDefault();
      depth = 0;
      setDragging(false);
      const files = [...(event.dataTransfer?.files ?? [])];
      if (files.length) addFilesRef.current(files);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, []);

  function changeDraft(value: string) {
    setDraft(value);
    if (viewerId) writeDraft(viewerId, roomId, value);
    // The "@" just typed, wherever the caret is: at the end, or in front of words already written.
    const el = input.current;
    if (atSignBefore(value, el && el.value === value ? el.selectionStart ?? value.length : value.length)) { setMentionOpen(true); setMentionActive(0); }
  }

  function pickMention(name: string) {
    const el = input.current;
    const next = mentionAt(draft, name, el && el.value === draft ? el.selectionStart ?? draft.length : draft.length);
    caretAfterMention.current = next;
    setDraft(next.text);
    if (viewerId) writeDraft(viewerId, roomId, next.text);
    setMentionOpen(false);
    input.current?.focus();
  }

  // Typing continues right after the inserted name. The caret moves only if the box still holds exactly what the
  // picker wrote: once the person has typed, moving it would split their text and break the mention.
  useEffect(() => {
    const el = input.current;
    const want = caretAfterMention.current;
    if (!el || want === null) return;
    caretAfterMention.current = null;
    if (el.value === want.text) el.setSelectionRange(want.caret, want.caret);
  }, [draft]);

  /** The message just sent, shown at once while the server (and Super Agent) answer. */
  const [outbox, setOutbox] = useState<{ id: string; body: string; files?: FileRef[] } | null>(null);
  /** A stored message still awaiting a reply or a dispatch result, with a deadline fixed at send time. */
  const [awaiting, setAwaiting] = useState<{ messageId: string; expiresAt: number } | null>(null);
  useEffect(() => {
    if (!awaiting) return;
    if (messages.some((message) => message.clientMessageId === `reply:${awaiting.messageId}`)
      || tasks.some((task) => task.messageId === awaiting.messageId)) setAwaiting(null);
  }, [awaiting, messages, tasks]);
  useEffect(() => {
    if (!awaiting) return;
    const tick = window.setInterval(() => void pull(), 1000);
    const stop = window.setTimeout(() => setAwaiting(null), Math.max(0, awaiting.expiresAt - Date.now()));
    return () => { window.clearInterval(tick); window.clearTimeout(stop); };
  }, [awaiting, pull]);
  // My message on its way and the typing bubbles are part of the latest lines: keep them in view.
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [outbox, awaiting, tasks]);

  async function sendDraft() {
    const body = draft.trim();
    if (pendingFiles.some((file) => file.state === 'uploading')) { setNotice('文件还在上传，稍等一下再发送。'); return; }
    const sentFiles = pendingFiles.filter((file) => file.state === 'ready' && file.file).map((file) => file.file!);
    if ((!body && sentFiles.length === 0) || sending || !viewerId) return;
    const fileKey = sentFiles.map((file) => file.id).join(',');
    const same = pending.current && pending.current.body === body && pending.current.followupTo === followupId && pending.current.replyTo === replyTo && pending.current.files === fileKey;
    const id = same ? pending.current!.id : newId('web');
    pending.current = { id, body, followupTo: followupId, replyTo, files: fileKey };
    setSending(true);
    setNotice('');
    // Show it straight away and clear the box; the reply arrives under it.
    const held = pendingFiles;
    const expiresAt = Date.now() + 180_000;
    setOutbox({ id, body, files: sentFiles });
    setDraft('');
    setPendingFiles([]);
    stick.current = true;
    const restore = () => { setDraft(body); setPendingFiles(held); setOutbox(null); };
    try {
      // A try that gets no answer is given up and made again; the same id means it lands once (room-send.ts).
      const payload = JSON.stringify({ roomId, body, clientMessageId: id, followupTo: followupId, replyTo, ...(sentFiles.length ? { attachments: sentFiles.map((file) => file.id) } : {}) });
      const response = await sendWithRetry(async (signal) => fetch('/api/v1/room/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(await authHeaders()) },
        body: payload,
        signal,
      }));
      if (!response.ok) {
        restore();
        setNotice('这条消息没有发出去，草稿还在，可以再发一次。');
        return;
      }
      const data = (await response.json()) as { message: ApiMessage; reply: ApiMessage | null; awaiting?: boolean };
      if (data.awaiting) setAwaiting({ messageId: data.message.id, expiresAt });
      pending.current = null;
      stick.current = true;
      setMessages((current) => mergeRoomMessages(current, [data.message, ...(data.reply ? [data.reply] : [])]));
      setOutbox(null);
      writeDraft(viewerId, roomId, '');
      setFollowupId(null);
      setReplyTo(null);
      setMentionOpen(false);
      void pull();
    } catch {
      restore();
      setNotice('这条消息没有发出去，草稿还在，可以再发一次。');
    } finally {
      setSending(false);
    }
  }

  /** "重试 T-5" said in the room for the person: Super Agent sends the same task again and says so under it. */
  async function retryTask(task: ApiTask) {
    if (sending || !viewerId) return;
    setSending(true);
    setNotice('');
    try {
      const response = await fetch('/api/v1/room/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(await authHeaders()) },
        body: JSON.stringify({ roomId, body: `重试 ${taskCode(task)}`, clientMessageId: newId('web-retry') }),
      });
      if (!response.ok) { setNotice('这个操作没有成功。'); return; }
      const data = (await response.json()) as { message: ApiMessage; reply: ApiMessage | null };
      stick.current = true;
      setMessages((current) => mergeRoomMessages(current, [data.message, ...(data.reply ? [data.reply] : [])]));
      void pull();
    } catch {
      setNotice('这个操作没有成功。');
    } finally {
      setSending(false);
    }
  }

  /** report / review / cancel. The same click retried keeps its client id, so it lands once. */
  async function act(task: ApiTask, action: 'report' | 'review' | 'cancel' | 'resume' | 'start-anyway' | 'took-effect', text?: string) {
    if (acting) return;
    const key = `${action}:${task.id}:${text ?? ''}`;
    const id = actionId.current?.key === key ? actionId.current.id : newId(`web-${action}`);
    actionId.current = { key, id };
    setActing(true);
    setNotice('');
    try {
      const response = await fetch(`/api/v1/room/tasks/${encodeURIComponent(task.id)}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(await authHeaders()) },
        body: JSON.stringify({ clientMessageId: id, ...(action === 'report' ? { body: text } : {}) }),
      });
      if (!response.ok) {
        const error = (await response.json().catch(() => null)) as { error?: string } | null;
        setNotice(REFUSALS[error?.error ?? ''] ?? '这个操作没有成功。');
        return;
      }
      const message = (await response.json()) as ApiMessage;
      actionId.current = null;
      setMessages((current) => mergeRoomMessages(current, [message]));
      if (action === 'report') setReportDraft('');
      void pull();
    } catch {
      setNotice('这个操作没有成功，可以再试一次。');
    } finally {
      setActing(false);
    }
  }

  async function saveSupplement(task: ApiTask) {
    const help = supplementError(supplementDraft);
    if (help) {
      setSupplementHelp(help);
      return;
    }
    if (acting) return;
    const key = `supplement:${task.id}:${supplementDraft.trim()}`;
    const id = actionId.current?.key === key ? actionId.current.id : newId('web-supplement');
    actionId.current = { key, id };
    setActing(true);
    setSupplementHelp('');
    try {
      const response = await fetch(`/api/v1/room/tasks/${encodeURIComponent(task.id)}/supplement`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(await authHeaders()) },
        body: JSON.stringify({ text: supplementDraft.trim(), clientMessageId: id }),
      });
      if (!response.ok) {
        const error = (await response.json().catch(() => null)) as { error?: string } | null;
        setSupplementHelp(error?.error === 'empty_supplement' ? '请填写' : '补充没有保存。');
        return;
      }
      actionId.current = null;
      setSupplementDraft('');
      void pull();
    } catch {
      setSupplementHelp('补充没有保存。');
    } finally {
      setActing(false);
    }
  }

  // The linked run's approvals and attempts, read again whenever the task list refreshes while the drawer is open.
  useEffect(() => {
    if (!openTaskId) return;
    let stop = false;
    void (async () => {
      try {
        const response = await fetch(`/api/v1/room/tasks/${encodeURIComponent(openTaskId)}/outcome`, { headers: await authHeaders() });
        if (!response.ok || stop) return;
        const data = (await response.json()) as { outcome: TaskOutcome | null };
        if (!stop) setOutcome({ taskId: openTaskId, data: data.outcome });
      } catch {
        // The drawer keeps the last outcome it had.
      }
    })();
    return () => {
      stop = true;
    };
  }, [openTaskId, tasks]);

  async function saveContract(task: ApiTask) {
    const criteria = (contractDraft ?? '').trim();
    if (acting || !criteria) return;
    const key = `contract:${task.id}:${criteria}`;
    const id = actionId.current?.key === key ? actionId.current.id : newId('web-contract');
    actionId.current = { key, id };
    setActing(true);
    setNotice('');
    try {
      const response = await fetch(`/api/v1/room/tasks/${encodeURIComponent(task.id)}/contract`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(await authHeaders()) },
        body: JSON.stringify({ criteria, clientMessageId: id }),
      });
      if (!response.ok) {
        const error = (await response.json().catch(() => null)) as { error?: string } | null;
        setNotice(REFUSALS[error?.error ?? ''] ?? '验收契约没有保存。');
        return;
      }
      const data = (await response.json()) as { message: ApiMessage };
      actionId.current = null;
      setContractDraft(null);
      setMessages((current) => mergeRoomMessages(current, [data.message]));
      void pull();
    } catch {
      setNotice('验收契约没有保存，可以再试一次。');
    } finally {
      setActing(false);
    }
  }

  async function correctRoute(messageId: string, employeeId: string) {
    if (!employeeId) return;
    try {
      const response = await fetch('/api/v1/room/messages/' + encodeURIComponent(messageId) + '/route', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(await authHeaders()) },
        body: JSON.stringify({ roomId, employeeId }),
      });
      if (!response.ok) {
        setNotice(lang === 'zh' ? '无法改派。若已有进行中的任务，请先核对进度并取消原任务。' : 'Could not redirect. Check and cancel any active task first.');
        return;
      }
      setRoutingMessage(null);
      void pull();
    } catch {
      setNotice(lang === 'zh' ? '改派未确认，请刷新后查看。' : 'Redirect was not confirmed. Refresh to check.');
    }
  }

  function jumpTo(messageId: string) {
    stick.current = false;
    setFocusMessageId(messageId);
    document.getElementById(`room-msg-${messageId}`)?.scrollIntoView({ block: 'center' });
  }

  function openTaskDrawer(id: string | null) {
    setContractDraft(null);
    setOpenTaskId(id);
  }

  function startFollowup(task: ApiTask) {
    setFollowupId(task.id);
    input.current?.focus();
  }

  // The board shows tasks only: what was said to an employee in conversation is in the conversation.
  const board = tasks.filter((task) => !isTurn(task));
  const openTask = tasks.find((task) => task.id === openTaskId) ?? null;
  const openOutcome = outcome && openTask && outcome.taskId === openTask.id ? outcome.data : null;
  const followupTask = tasks.find((task) => task.id === followupId) ?? null;
  const source = openTask ? messages.find((message) => message.id === openTask.messageId) ?? null : null;
  const original = openTask?.followupTo ? tasks.find((task) => task.id === openTask.followupTo) ?? null : null;
  const reports = openTask ? taskReports(openTask, messages) : [];
  const may = openTask ? taskActions(openTask, viewer) : null;
  const [lang] = useLang();
  const t = (copy: string) => roomText(copy, lang);

  const firstEmployee = employees.find((employee) => employee.status === 'active') ?? employees[0];
  const thinking = awaiting !== null || (outbox !== null && outbox.body.trim() !== '' && !direct && !namesAnEmployee(outbox.body, employees));
  const states = agentStates(employees, tasks, thinking);
  // Who holds the floor: Super Agent while it reads a message, else the employee whose computer is working.
  const runningTask = tasks.find((task) => task.status === 'running') ?? null;
  const floor = thinking
    ? { id: 'super-agent', name: t('超级智能体'), what: t('正在思考'), since: '', icon: <Icon name="brain" size={16} /> }
    : runningTask
      ? {
          id: runningTask.employeeId ?? runningTask.id,
          name: employeeName(employees, runningTask.employeeId, lang),
          what: `${t('处理')} ${taskCode(runningTask)}`,
          since: elapsedLabel(runningTask.promptSnapshot?.takenAt, now, lang),
          icon: <span>{initials(employeeName(employees, runningTask.employeeId, lang))}</span>,
        }
      : null;

  // The conversation, narrowed by the chips above it and the search box.
  const streamAll = collapseProgress(messages);
  const isMine = (message: ApiMessage) => message.authorUserId === viewerId && !fromComputer(message) && message.kind !== 'report';
  const STREAM_FILTERS = {
    all: () => true,
    tasks: (message: ApiMessage) => message.authorUserId === 'super-agent' && message.taskIds.some((id) => board.some((task) => task.id === id)),
    reports: (message: ApiMessage) => message.kind === 'report',
    progress: (message: ApiMessage) => fromComputer(message) && message.kind !== 'report',
    mine: isMine,
  } as const;
  const streamCounts = {
    tasks: streamAll.filter(STREAM_FILTERS.tasks).length,
    reports: streamAll.filter(STREAM_FILTERS.reports).length,
    progress: streamAll.filter(STREAM_FILTERS.progress).length,
    mine: streamAll.filter(STREAM_FILTERS.mine).length,
  };
  const needle = streamQuery.trim().toLowerCase();
  const streamShown = streamAll.filter(STREAM_FILTERS[streamFilter]).filter((message) => !needle || message.body.toLowerCase().includes(needle));
  const narrowed = streamFilter !== 'all' || needle !== '';

  // The task column: progress, then groups by what each task needs.
  const liveTasks = board.filter((task) => task.status !== 'cancelled');
  const doneTasks = board.filter((task) => task.status === 'completed' || task.status === 'reviewed');
  // Needs a person first (not done, then blocked, then a report to check; newest first in each), then the work the
  // employees have (working first). 未完成 is never shown as 进行中.
  const attentionRank = (task: ApiTask) => taskWaitKind(task) === 'not_done' ? 0 : taskWaitKind(task) === 'blocked' ? 1 : 2;
  const attentionTasks = board.filter((task) => boardLane(task) === 'attention').reverse()
    .sort((a, b) => attentionRank(a) - attentionRank(b));
  const openTasks = board.filter((task) => boardLane(task) === 'open')
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'));
  const cancelledTasks = board.filter((task) => task.status === 'cancelled');
  // Short lists show whole; a long one folds to the latest three until asked.
  // The board shows the latest dozen at once (the column scrolls); the rest are one click away.
  const doneShown = showAllTasks || doneTasks.length <= 12 ? [...doneTasks].reverse() : doneTasks.slice(-10).reverse();
  const cancelledOpen = showCancelled || cancelledTasks.length <= 3;

  /**
   * Who is speaking right now: my message on its way, Super Agent reading it, and each digital employee whose
   * computer is working on a task. They sit at the end of the conversation like a chat app's typing bubbles.
   */
  function liveBubbles() {
    const bubbles = [];
    // Once the room has the message itself (a refresh can bring it before the send call returns), the saved one
    // takes the outbox's place: never both, and nothing below it shifts when the call returns.
    const outboxSaved = outbox !== null && messages.some((message) => message.clientMessageId === outbox.id);
    if (outbox && !outboxSaved) {
      // Built exactly like a sent message of mine, so the saved one replaces it without anything moving.
      bubbles.push(<article key="outbox" className="exec-message room-outbox" data-mine="yes" data-outbox="" aria-label={t('发送中')}>
        <div className="room-msg-body">
          <header><strong>{t('我')}</strong><span>{t('发送中')}</span></header>
          {outbox.body ? <p>{outbox.body}</p> : null}
          {outbox.files?.length ? <MessageFiles files={outbox.files} onOpen={setPreviewFile} /> : null}
        </div>
      </article>);
    }
    if (thinking) bubbles.push(<TypingBubble key="super-agent" who={t('超级智能体')} what={t('正在思考')} data="super-agent" />);
    for (const task of tasks.filter((item) => item.status === 'running').slice(0, 3)) {
      const name = employees.find((employee) => employee.id === task.employeeId)?.name ?? t('数字员工');
      bubbles.push(<TypingBubble key={`task-${task.id}`} who={name} what={`${t('正在处理')}「${task.title}」`} data={task.id} />);
    }
    return bubbles;
  }

  // When an agent posts something new, its row in the roster pulses for a moment, like a chat app's activity cue.
  useEffect(() => {
    const newest = messages[messages.length - 1];
    if (!newest || newest.seq <= lastSeq.current) return;
    const first = lastSeq.current === 0;
    lastSeq.current = newest.seq;
    if (first) return;
    const who = newest.authorUserId === 'super-agent' ? 'super-agent'
      : newest.kind === 'report' || fromComputer(newest)
        ? tasks.find((task) => newest.taskIds.includes(task.id))?.employeeId ?? null
        : null;
    if (!who) return;
    setSpeaking(who);
    const timer = window.setTimeout(() => setSpeaking(null), 2400);
    return () => window.clearTimeout(timer);
  }, [messages, tasks]);

  // The @ list closes on a click or tap anywhere outside it, or on Escape wherever the focus is, like any menu.
  // The @ button toggles it itself, so a press on it is left to its own click.
  useEffect(() => {
    if (!mentionOpen) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.('#room-mentions, [data-mention-toggle]')) return;
      setMentionOpen(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setMentionOpen(false); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [mentionOpen]);

  function startWith(text: string) {
    changeDraft(text);
    window.setTimeout(() => { const el = input.current; if (el) { el.focus(); el.setSelectionRange(text.length, text.length); } }, 0);
  }

  return (
    <section className="exec-room room" aria-label={t('Agent Room 指挥室')} data-view={viewer ? (viewer.owner ? 'owner' : 'employee') : 'loading'}>
      <div className="page-head room-head">
        {switcher}
        <div className="page-head-actions room-head-actions">
          <span className="room-faces" aria-label={`${t('成员')} ${employees.length + (direct ? 0 : 1)}`}>
            {/* A one-to-one chat is the person and the employee: Super Agent is not in it. */}
            {direct ? null : <span className="room-face is-agent" aria-hidden="true">SA</span>}
            {/* Decorative: the initial is drawn by CSS from data-initials, so a name never reads as page text. */}
            {employees.slice(0, 4).map((employee) => <span key={employee.id} className="room-face" aria-hidden="true" data-initials={initials(employee.name)} />)}
          </span>
          {viewer?.owner ? <button type="button" className="btn" aria-expanded={flowsOpen} aria-controls="room-flows" onClick={() => setFlowsOpen((open) => !open)}><Icon name="flow" /><span>{t('业务流程')}</span></button> : null}
        </div>
        {messages.length > 0 ? (
          <div className="room-filters" role="toolbar" aria-label={t('筛选对话')}>
            {([['all', '全部'], ['tasks', '任务消息'], ['reports', '交付'], ['progress', '进度'], ['mine', '我发的']] as const).map(([key, label]) => (
              key !== 'all' && streamCounts[key] === 0 ? null : (
                <button key={key} type="button" className="room-chip" aria-pressed={streamFilter === key} data-filter={key} onClick={() => setStreamFilter(key)}>
                  {t(label)}{key !== 'all' ? <span>{streamCounts[key]}</span> : null}
                </button>
              )
            ))}
            <label className="room-search">
              <span className="sr-only">{t('搜索对话')}</span>
              <Icon name="search" size={14} />
              <input type="search" value={streamQuery} placeholder={t('搜索对话')} onChange={(event) => setStreamQuery(event.target.value)} />
            </label>
          </div>
        ) : null}
      </div>
      {viewer?.owner ? <>
        {/* A connection on an employee's computer that needs signing in: one click opens it there, steps follow. */}
        <McpSignIn />
        {flowsOpen ? (
          <div className="room-sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) setFlowsOpen(false); }}>
            <aside id="room-flows" className="room-sheet" role="dialog" aria-modal="true" aria-label={t('业务流程')}
              onKeyDown={(event) => { if (event.key === 'Escape') setFlowsOpen(false); }}>
              <button type="button" autoFocus className="room-icon-btn room-sheet-close" aria-label={t('关闭')} onClick={() => setFlowsOpen(false)}><Icon name="close" size={16} /></button>
              <CommandWorkflowPanel defaultOpen roomId={roomId} />
            </aside>
          </div>
        ) : null}
      </> : null}
      <div className="exec-grid">
        <section className="panel exec-pane room-chat" aria-label={t('共享协作记录')}>
          <h2 className="sr-only">{t('共享协作记录')}</h2>
          <div
            className="exec-scroll exec-stream"
            ref={scroller}
            onScroll={(event) => {
              const el = event.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}
          >
            {messages.length === 0 && !outbox ? (
              roster && viewer && direct ? (
                <div className="room-welcome" data-direct-welcome>
                  <span className="room-avatar room-avatar-lg" aria-hidden="true">{initials(direct.name)}</span>
                  <h3>{t('和 {name} 私聊').replace('{name}', direct.from ?? direct.name)}</h3>
                  <p className="exec-empty">{direct.from
                    ? t('{from} 还没说话。TA 找你的数字员工 {name} 时，这里会提示有新消息。').replace('{from}', direct.from).replace('{name}', direct.name)
                    : t('{name} {owner}。直接说要做的事，不用 @，它会在电脑上做完并回复你。').replace('{name}', direct.name).replace('{owner}', direct.owner)}</p>
                </div>
              ) : roster && viewer ? (
                <div className="room-welcome">
                  <span className="room-avatar room-avatar-lg" aria-hidden="true"><Icon name="brain" size={26} /></span>
                  <h3>{t('今天，有什么工作要推进？')}</h3>
                  <p className="exec-empty">{t('还没有对话。闲聊只会得到回复；要派活请 @数字员工 并说清楚要做的事。')}</p>
                  <div className="room-starts">
                    <button type="button" className="room-start" onClick={() => startWith(firstEmployee ? `@${firstEmployee.name} ` : '@')}>
                      <Icon name="mail" /><span><strong>{t('交办一项工作')}</strong><small>{firstEmployee ? `@${firstEmployee.name} · ${t('写清要做的事和交付物')}` : t('先在数字员工页确认组织')}</small></span><Icon name="arrow" />
                    </button>
                    <button type="button" className="room-start" onClick={() => startWith(t('今天要推进的目标是：'))}>
                      <Icon name="box" /><span><strong>{t('说说今天的目标')}</strong><small>{t('超级智能体会拆解并建议分工')}</small></span><Icon name="arrow" />
                    </button>
                    <button type="button" className="room-start" onClick={() => document.getElementById('room-agents')?.scrollIntoView({ block: 'nearest' })}>
                      <Icon name="team" /><span><strong>{t('看看团队状态')}</strong><small>{t('了解谁在线、谁可以接单')}</small></span><Icon name="arrow" />
                    </button>
                  </div>
                </div>
              ) : <p className="exec-empty">{offline ? t('暂时连不上指挥室，稍后会自动重试。') : t('正在读取指挥室…')}</p>
            ) : (narrowed && streamShown.length === 0 ? [<p key="none" className="exec-empty room-stream-none">{t('没有符合条件的消息。')}</p>] : streamShown.map((message) => {
              const mine = isMine(message);
              const who = actorLabel(message, viewer, tasks, employees, lang);
              const linked = messageTask(message, mine, board, messages);
              // Said to an employee who is away: the person sees it is waiting, without a task card.
              const awaited = mine && tasks.some((task) => isTurn(task) && task.messageId === message.id && task.status === 'waiting');
              const routes = mine ? tasks.filter((task) => task.messageId === message.id && task.status !== 'cancelled') : [];
              const routeReply = mine && messages.find((item) => item.clientMessageId === 'reply:' + message.id);
              const needsRouting = routes.length === 0 && routeReply && routeReply.body.startsWith('待确认分派');
              const sentAt = messageTime(message.at, lang);
              // A one-to-one chat is the person and the employee only: what the platform has to say there (a task was
              // cancelled, something could not be passed on) is a plain system line, not Super Agent speaking.
              const systemNote = Boolean(direct) && message.authorUserId === 'super-agent';
              return (
              <article
                key={message.id}
                id={`room-msg-${message.id}`}
                data-message={message.id}
                data-kind={message.kind ?? 'message'}
                data-mine={mine ? 'yes' : undefined}
                data-author={systemNote ? 'system' : message.authorUserId === 'super-agent' ? 'super-agent' : undefined}
                data-computer={fromComputer(message) && message.kind !== 'report' ? 'yes' : undefined}
                className={`exec-message${focusMessageId === message.id ? ' exec-message-focus' : ''}${systemNote ? ' is-system-note' : ''}`}
              >
                {mine || systemNote ? null : (
                  <span className={`room-msg-avatar${message.authorUserId === 'super-agent' ? ' is-agent' : ''}`} aria-hidden="true">
                    {message.authorUserId === 'super-agent' ? 'SA' : initials(who)}
                  </span>
                )}
                <div className="room-msg-body">
                  <header>
                    {systemNote ? null : <strong>{who}</strong>}
                    <span className={`room-tag kind-${message.kind ?? 'message'}`}>{systemNote && message.kind === 'reply' ? t('系统提示') : messageKindLabel(message, tasks, lang)}</span>
                    {sentAt ? <time className="room-msg-time" dateTime={message.at} title={sentAt.full}>{sentAt.short}</time> : null}
                  </header>
                  {message.authorUserId === 'super-agent'
                    ? <RichText text={roomMessage(message.body, lang)} />
                    : message.kind === 'report' || fromComputer(message)
                      ? <RichText text={message.kind === 'report' ? message.body : computerText(message.body, lang)} />
                      : message.body ? <RichText text={message.body} /> : null}
                  {message.attachments?.length ? <MessageFiles files={message.attachments} onOpen={setPreviewFile} /> : null}
                  {secrets.filter((secret) => secret.messageId === message.id).map((secret) => (
                    <SecretCard key={secret.id} secret={secret} employee={employeeName(employees, secret.employeeId, lang)} onChanged={() => void pull()} />
                  ))}
                  {mine && !direct && message.kind === 'message' ? <div className="helper" data-message-receipt>
                    <span>{lang === 'zh' ? '已接收' : 'Received'}</span>
                    {needsRouting ? <span> · {lang === 'zh' ? '待确认分派，请补充说明或点名' : 'Routing needs clarification or a named employee'}</span> : null}
                    {routes.map((task) => {
                      const due = task.watch?.replyDueAt ? messageTime(task.watch.replyDueAt, lang)?.short : null;
                      const state = task.waitingReason === '等待派发'
                        ? (lang === 'zh' ? '待派' : 'Pending dispatch')
                        : task.waitingReason === '等待连接'
                          ? (lang === 'zh' ? '等待上线' : 'Waiting for connection')
                          : task.status === 'running' && task.watch?.replyOverdue
                            ? (lang === 'zh' ? '答复逾时' : 'Reply overdue')
                            : task.status === 'assigned' ? (lang === 'zh' ? '已派发' : 'Assigned') : taskStatusLabel(task, lang);
                      return <div key={task.id} data-message-recipient={task.employeeId}>
                        {employeeName(employees, task.employeeId, lang)} · {state}
                        {due && task.status === 'running' ? ' · ' + (lang === 'zh' ? '预计答复 ' : 'Reply expected ') + due : null}
                        {isTurn(task) && taskActions(task, viewer).cancel ? <button type="button" className="exec-link" disabled={acting}
                          onClick={() => { if (window.confirm(lang === 'zh' ? '取消这次派发？如已开工，请先核对进度。' : 'Cancel this dispatch? Check any work already started.')) void act(task, 'cancel'); }}>
                          {lang === 'zh' ? '取消派发' : 'Cancel dispatch'}
                        </button> : null}
                      </div>;
                    })}
                    {employees.length > 0 && message.body ? (routingMessage === message.id
                      ? <select aria-label={lang === 'zh' ? '选择改派员工' : 'Select recipient'} value="" onChange={(event) => void correctRoute(message.id, event.target.value)}>
                        <option value="">{lang === 'zh' ? '选择改派员工' : 'Select recipient'}</option>
                        {employees.map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
                      </select>
                      : <button type="button" className="exec-link" onClick={() => setRoutingMessage(message.id)}>{lang === 'zh' ? '指定或改派' : 'Route or redirect'}</button>) : null}
                  </div> : null}
                  {!mine && !direct && (message.kind === 'report' || fromComputer(message)) ? <button type="button" className="exec-link"
                    onClick={() => { setFollowupId(null); setReplyTo(message.id); input.current?.focus(); }}>
                    {lang === 'zh' ? '回复此消息' : 'Reply to message'}
                  </button> : null}
                  {awaited ? <p className="room-turn-wait" data-turn-waiting>{t('对方现在不在线，上线后会回复。')}</p> : null}
                  {mine && sentAt ? <time className="room-msg-time room-msg-time-mine" dateTime={message.at} title={sentAt.full}>{sentAt.short}</time> : null}
                  {linked ? (
                    <div className="room-task-ref" data-status={linked.status}>
                      <span className="room-task-ref-meta"><i aria-hidden="true" />{taskCode(linked)} · {taskStatusLabel(linked, lang)}</span>
                      <span className="room-task-ref-title">{linked.title}</span>
                      <span className="room-task-ref-who">{employeeName(employees, linked.employeeId, lang)}</span>
                      <button type="button" className="exec-link" data-open-task={linked.id} onClick={() => openTaskDrawer(linked.id)}>{t('查看任务')}</button>
                    </div>
                  ) : null}
                </div>
              </article>
              );
            })).concat(liveBubbles())}
          </div>
          {direct?.retired ? (() => {
            // An offline employee takes no work: what is said here would get no answer. Point to the one that carries on.
            const name = direct.name;
            const next = direct.retired.successor?.name ?? null;
            const by = direct.retired.successor?.id ?? null;
            const openChat = direct.retired.open;
            return (
              <div className="exec-composer room-retired-note" data-retired-note={roomId}>
                <p className="helper">{lang === 'en'
                  ? (next ? `${name} is offline and no longer answers. @${next} took over its work.` : `${name} is offline: its computer was removed. Create a new employee in My console and take it over.`)
                  : (next ? `${name} 已下线，不会再回复。它的工作已由 @${next} 接手。` : `${name} 已下线（所在电脑已移除）。在「我的控制台」新建一个数字员工并接手它。`)}</p>
                {by && next ? <button type="button" className="btn primary" data-open-successor={by} onClick={() => void openChat(by)}>{lang === 'en' ? `Chat with @${next}` : `和 @${next} 私聊`}</button>
                  : <a className="btn" href="#console">{lang === 'en' ? 'Open My console' : '打开我的控制台'}</a>}
              </div>
            );
          })() : null}
          {direct?.retired ? null : <form className="exec-composer room-composer" onSubmit={(event) => { event.preventDefault(); void sendDraft(); }}>
            <label htmlFor="room-draft" className="sr-only">{t('发给指挥室')}</label>
            {followupTask ? (
              <p className="exec-followup" data-followup={followupTask.id}>
                <span>{t('追问：')}{followupTask.title}</span>
                <button type="button" onClick={() => setFollowupId(null)}>{t('不追问了')}</button>
              </p>
            ) : null}
            <div className="room-composer-box">
              <PendingFiles files={pendingFiles} onRemove={removePendingFile} />
              {replyTo ? <div className="helper">{lang === 'zh' ? '正在回复员工消息' : 'Replying to an employee message'} <button type="button" onClick={() => setReplyTo(null)}>{lang === 'zh' ? '取消回复' : 'Cancel reply'}</button></div> : null}
              <textarea
                id="room-draft"
                rows={1}
                ref={input}
                value={draft}
                disabled={!viewer}
                onChange={(event) => changeDraft(event.target.value)}
                onPaste={(event) => {
                  const files = [...event.clipboardData.files];
                  if (!files.length) return;
                  event.preventDefault();
                  addFiles(files);
                }}
                aria-controls={mentionOpen ? 'room-mentions' : undefined}
                aria-activedescendant={mentionOpen && employees[mentionActive] ? `mention-${employees[mentionActive]!.id}` : undefined}
                onKeyDown={(event) => {
                  const step = mentionOpen && !event.nativeEvent.isComposing && !event.shiftKey ? mentionKey(event.key, mentionActive, employees.length) : null;
                  if (step) {
                    event.preventDefault();
                    if (step === 'close') setMentionOpen(false);
                    else if (step === 'pick') pickMention(employees[mentionActive]!.name);
                    else {
                      setMentionActive(step.move);
                      document.getElementById(`mention-${employees[step.move]!.id}`)?.scrollIntoView({ block: 'nearest' });
                    }
                    return;
                  }
                  if (event.nativeEvent.isComposing || roomDraftKey(event.key, event.shiftKey) !== 'send') return;
                  event.preventDefault();
                  void sendDraft();
                }}
                placeholder={followupTask ? t('写下要追问的内容，原任务的员工和上下文会带上。') : direct?.from ? t('以你本人的身份回复 {name}…').replace('{name}', direct.from) : direct ? t('发消息给 {name}…').replace('{name}', direct.name) : t('发消息，或 @数字员工…')}
              />
              {mentionOpen ? (
                <div className="exec-mentions" id="room-mentions" role="listbox" aria-label={t('选择数字员工')}>
                  {employees.length === 0 ? (
                    <p>{t('还没有可以指派的数字员工。')}</p>
                  ) : employees.map((employee, index) => (
                    <button type="button" role="option" id={`mention-${employee.id}`} aria-selected={index === mentionActive} className={index === mentionActive ? 'is-active' : undefined}
                      key={employee.id} data-mention={employee.id} title={employee.duty || undefined}
                      onMouseEnter={() => setMentionActive(index)} onClick={() => pickMention(employee.name)}>
                      {/* Name and state only: the full duty is long, and shows on hover. */}
                      <strong>@{employee.name}</strong>
                      <span>{t(EMPLOYEE_STATE[employee.status])}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="exec-composer-actions room-composer-bar">
                <input ref={filePicker} type="file" multiple hidden data-room-file-input onChange={(event) => { if (event.target.files) addFiles([...event.target.files]); event.target.value = ''; }} />
                <button type="button" className="room-chip room-chip-action" data-attach disabled={!viewer || pendingFiles.length >= MAX_FILES_PER_MESSAGE}
                  title={`${t('添加文件')}（${t('单个文件不超过')} ${sizeLabel(maxFileBytes)}）`} onClick={() => filePicker.current?.click()}><Icon name="file" size={14} />{t('文件')}</button>
                <button type="button" className="room-chip room-chip-action" data-mention-toggle aria-haspopup="listbox" aria-expanded={mentionOpen} disabled={!viewer} onClick={() => { setMentionActive(0); setMentionOpen((open) => !open); input.current?.focus(); }}>{t('@ 提及')}</button>
                <span className="room-composer-hint" title={t('Enter 发送，Shift+Enter 换行')}>{t('Enter 发送，Shift+Enter 换行')}</span>
                <button type="submit" className="room-send" disabled={sending || !viewer || pendingFiles.some((file) => file.state === 'uploading')}><Icon name="send" size={16} />{t('发送')}</button>
              </div>
            </div>
            <p className="exec-notice" role="status" aria-label={t('指挥室提示')}>{t(notice)}</p>
          </form>}
        </section>
        <aside className="panel exec-pane room-tasks" aria-label={t('任务列表')}>
          {/* An agent waiting for a yes or no is work waiting on you: it sits with the tasks, not above the conversation. */}
          {viewer?.owner ? <WorkerApprovals key={viewer.userId} /> : null}
          <div className="exec-pane-head room-tasks-head room-side-tabs" role="tablist" aria-label={t('任务与文件')}>
            <button type="button" role="tab" aria-selected={sideTab === 'tasks'} data-side-tab="tasks" onClick={() => setSideTab('tasks')}>
              <h2>{t('任务')} <span className="room-count">{board.length}</span></h2>
            </button>
            <button type="button" role="tab" aria-selected={sideTab === 'members'} data-side-tab="members" onClick={() => setSideTab('members')}>
              <h2>{t('成员')} <span className="room-count">{employees.length + (direct ? 0 : 1)}</span></h2>
            </button>
            <button type="button" role="tab" aria-selected={sideTab === 'files'} data-side-tab="files" onClick={() => setSideTab('files')}>
              <h2>{t('文件')} <span className="room-count">{roomFiles?.length ?? 0}</span></h2>
            </button>
            {direct ? null : (
              <button type="button" role="tab" aria-selected={sideTab === 'knowledge'} data-side-tab="knowledge" onClick={() => setSideTab('knowledge')}>
                <h2>{t('知识库')}</h2>
              </button>
            )}
            <button type="button" role="tab" aria-selected={sideTab === 'timeline'} data-side-tab="timeline" onClick={() => setSideTab('timeline')}>
              <h2>{t('时间线')}</h2>
            </button>
          </div>
          {sideTab === 'members' ? (
        <aside id="room-agents" className="room-agents" aria-label={t('成员')}>
              {floor ? (
                <section className="room-floor" aria-label={t('正在处理')} data-floor={floor.id}>
                  <div className="room-floor-head"><span>{t('正在处理')}</span><span>{floor.since}</span></div>
                  <div className="room-floor-who">
                    <span className="room-agent-avatar is-working" aria-hidden="true">{floor.icon}</span>
                    <span><strong>{floor.name}</strong><small>{floor.what} <span className="room-dots" aria-hidden="true"><i /><i /><i /></span></small></span>
                  </div>
                </section>
              ) : null}
              <h2 className="room-agents-title">{t('成员')} <span className="room-count">{employees.length + (direct ? 0 : 1)}</span></h2>
              <ul>
                {direct ? null : <AgentRow id="super-agent" name={t('超级智能体')} role={t('派活、跟进、讲需求')} state={states.superAgent} tag={t('主持')}
                  speaking={speaking === 'super-agent'} icon={<Icon name="brain" size={18} />} />}
                {employees.map((employee) => {
                  const live = states.employees[employee.id] ?? { state: 'idle' as const, open: 0 };
                  const running = tasks.find((task) => task.employeeId === employee.id && task.status === 'running');
                  const detail = running ? [taskCode(running), elapsedLabel(running.promptSnapshot?.takenAt, now, lang)].filter(Boolean).join(' · ') : undefined;
                  return <AgentRow key={employee.id} id={employee.id} name={employee.name} role={employee.duty || t('数字员工')}
                    state={live.state} extra={live.open > 1 && !running ? ` ${live.open}` : undefined} detail={detail} speaking={speaking === employee.id}
                    icon={<span>{initials(employee.name)}</span>}
                    onPick={viewer ? () => startWith(`@${employee.name} `) : undefined} />;
                })}
              </ul>
              {employees.length === 0 && roster ? <p className="exec-empty">{t('还没有可以指派的数字员工。')}</p> : null}
              {viewer?.owner ? (
                <nav className="room-agents-foot" aria-label={t('房间')}>
                  <a href="#settings?section=computers">{t('连接电脑（Link）')}</a>
                  <a href="#employees">{t('管理数字员工')}</a>
                </nav>
              ) : null}
            </aside>
          ) : sideTab === 'timeline' ? (
            <RoomTimeline roomId={roomId} lang={lang} />
          ) : sideTab === 'knowledge' && !direct ? (
            <RoomKnowledge roomId={roomId} isCompanyRoom={roomId === DEFAULT_ROOM_ID} owner={!!viewer?.owner} viewerId={viewerId} lang={lang} />
          ) : sideTab === 'files' ? (
            <RoomFilesList files={roomFiles} viewerId={viewerId} owner={!!viewer?.owner} onOpen={setPreviewFile}
              onJump={(messageId) => { setStreamFilter('all'); setStreamQuery(''); jumpTo(messageId); }} onRemoved={() => void pull()} />
          ) : board.length === 0 ? (
            <div className="room-tasks-empty">
              <Icon name="check" size={22} />
              <strong>{t('还没有待处理任务')}</strong>
              <p className="exec-empty">{t('当前没有由对话产生的任务。')}</p>
              <p className="exec-empty">{t('明确交办的工作会形成任务。普通讨论可以直接继续。')}</p>
            </div>
          ) : (
            <div className="exec-scroll room-task-list">
              <section className="room-progress" aria-label={t('完成进度')}>
                <div><strong>{doneTasks.length} / {liveTasks.length}</strong> {t('已完成')}</div>
                <div className="room-progress-bar" aria-hidden="true"><i style={{ width: `${liveTasks.length ? Math.round((doneTasks.length / liveTasks.length) * 100) : 0}%` }} /></div>
              </section>
              {([['attention', '需要你处理', attentionTasks], ['open', '进行中', openTasks]] as const).map(([key, label, list]) => list.length === 0 ? null : (
                <section key={key} className={`room-task-group is-${key}`} aria-label={t(label)} data-lane={key}>
                  <h3>{t(label)} <span>{list.length}</span></h3>
                  {key === 'attention' ? <p className="room-lane-hint">{t('员工没做成或在等人：点开任务，补充说明后重试，或取消。')}</p> : null}
                  {list.map((task) => (
                    <button type="button" className="exec-task" key={task.id} data-task={task.id} data-status={task.status} title={task.title} aria-current={openTaskId === task.id ? 'true' : undefined} onClick={() => openTaskDrawer(task.id)}>
                      <span className="room-task-code">{taskCode(task)} · @{employeeName(employees, task.employeeId, lang)}</span>
                      <strong>{task.title}</strong>
                      <span className={`room-task-state${task.status === 'waiting' ? ` is-${taskWaitKind(task) === 'not_done' ? 'not-done' : taskWaitKind(task) === 'blocked' ? 'blocked' : 'waiting'}` : ''}`}>{taskLine(task, employees, lang)}</span>
                      {refusedLine(task, lang) ? <span className="room-task-state is-refused" data-refused>{refusedLine(task, lang)}</span> : null}
                    </button>
                  ))}
                </section>
              ))}
              {/* Delivered work, latest first: each one jumps to its report. Doubles as the room's 最近交付. */}
              <section className="room-task-group is-done room-summary" data-outcome="summary" ref={summaryRef} tabIndex={-1} aria-label={t('最近交付')}>
                <h3>{t('已完成')} <span>{doneTasks.length}</span></h3>
                {doneTasks.length === 0 ? <p className="exec-empty">{t('暂无事项')}</p> : (
                  <ul>
                    {doneShown.map((task) => (
                      <li key={task.id}>
                        <button type="button" className="outcome-message-card" data-outcome="summary-message" data-task={task.id} data-status={task.status} title={task.title}
                          aria-current={openTaskId === task.id ? 'true' : undefined}
                          onClick={() => { if (task.messageId) jumpTo(task.messageId); setOpenTaskId(task.id); }}>
                          <Icon name="check" size={14} /><span className="sr-only">{taskStatusLabel(task, lang)}</span><span>{taskCode(task)}</span> <span className="room-done-title">{task.title}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {doneTasks.length > 12 ? <button type="button" className="exec-link room-more" onClick={() => setShowAllTasks((all) => !all)}>
                  {showAllTasks ? t('收起') : `${t('全部')} ${doneTasks.length} ${t('项')}`}
                </button> : null}
              </section>
              {cancelledTasks.length ? (
                <section className="room-task-group is-cancelled" aria-label={t('已取消')}>
                  {cancelledTasks.length > 3 ? (
                    <button type="button" className="exec-link" aria-expanded={showCancelled} onClick={() => setShowCancelled((open) => !open)}>
                      {t('已取消')} {cancelledTasks.length}
                    </button>
                  ) : <h3>{t('已取消')} <span>{cancelledTasks.length}</span></h3>}
                  {cancelledOpen ? cancelledTasks.map((task) => (
                    <button type="button" className="exec-task" key={task.id} data-task={task.id} data-status={task.status} title={task.title} onClick={() => openTaskDrawer(task.id)}>
                      <span className="room-task-code">{taskCode(task)}</span>
                      <strong>{task.title}</strong>
                    </button>
                  )) : null}
                </section>
              ) : null}
            </div>
          )}
        </aside>
        {openTask && may ? (
          <aside ref={drawerRef} className="panel exec-drawer" aria-label={t('任务详情')} data-task-detail={openTask.id}>
            <div className="exec-pane-head exec-drawer-head">
              <h2>{t('任务详情')}</h2>
              <button type="button" onClick={() => openTaskDrawer(null)}>{t('关闭')}</button>
            </div>
            <dl>
              <div><dt>{t('概览')}</dt><dd data-overview>{resultOverview(openTask, lang)}</dd></div>
              <div><dt>{t('状态')}</dt><dd data-status>{taskStatusLabel(openTask, lang)}</dd></div>
              {nextStepHint(openTask) ? <div><dt>{t('你要做的')}</dt><dd data-next-step>{t(nextStepHint(openTask)!)}</dd></div> : null}
              <div><dt>{t('指派')}</dt><dd data-assignee>@{employeeName(employees, openTask.employeeId, lang)}{openTask.assigneeUserId === viewerId ? t('（由你负责）') : ''}</dd></div>
              <div>
                <dt>{t('来源消息')}</dt>
                <dd data-source>
                  {source ? source.body : t('原消息不在当前可见的记录里。')}
                  {source ? <button type="button" className="exec-link" onClick={() => jumpTo(source.id)}>{t('回到原消息')}</button> : null}
                </dd>
              </div>
              {openTask.doneWhen ? <div><dt>{t('完成标准')}</dt><dd data-done-when>{openTask.doneWhen}</dd></div> : null}
              {openTask.notes?.length ? (
                <div>
                  <dt>{t('后来的补充')}</dt>
                  <dd data-task-notes><ul className="task-notes">{openTask.notes.map((note, index) => <li key={index}>{note}</li>)}</ul></dd>
                </div>
              ) : null}
              {openTask.brief?.explanation || openTask.brief?.knowledge.length ? (
                <div>
                  <dt>{t('给员工的说明')}</dt>
                  <dd data-brief>
                    {openTask.brief.explanation ? <p className="task-brief-text">{openTask.brief.explanation}</p> : null}
                    {openTask.brief.knowledge.length ? <>
                      <small>{t('Super Agent 附上的公司知识')}</small>
                      <ul className="task-brief-notes">
                        {openTask.brief.knowledge.map((note, index) => (
                          <li key={index}>{note.title ? <strong>{note.title}</strong> : null}<span>{note.quote}</span>{note.locator ? <small>{note.locator}</small> : null}</li>
                        ))}
                      </ul>
                    </> : null}
                  </dd>
                </div>
              ) : null}
              {openTask.progress && OPEN_STATUS.has(openTask.status) ? (
                <div>
                  <dt>{t('进度')}</dt>
                  <dd data-progress>{openTask.progress.text}{openTask.progress.next ? <><br /><small>{t('下一步：')}{openTask.progress.next}</small></> : null}</dd>
                </div>
              ) : null}
              {openTask.block && openTask.status === 'waiting' ? (
                <div>
                  <dt>{t('为什么停着')}</dt>
                  <dd data-block>
                    {openTask.block.reason}<br />
                    <small>{t('能处理的人：')}{t(BLOCK_WHO[openTask.block.who] ?? '发起人')} · {t('下次检查：')}{new Date(openTask.block.nextCheckAt).toLocaleString(lang === 'en' ? 'en-NZ' : 'zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}</small>
                  </dd>
                </div>
              ) : null}
              {openTask.followupTo ? (
                <div>
                  <dt>{t('追问自')}</dt>
                  <dd data-followup-of>
                    {original ? original.title : t('原任务不在当前可见的列表里。')}
                    {original ? <button type="button" className="exec-link" onClick={() => openTaskDrawer(original.id)}>{t('打开原任务')}</button> : null}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>{t('提示词快照')}</dt>
                <dd data-snapshot>
                  {openTask.promptSnapshot
                    ? lang === 'en'
                    ? 'Prompt version ' + (openTask.promptSnapshot.promptVersion ?? '?') + ' · Model tier ' + (openTask.promptSnapshot.modelTier ?? 'Unknown') + ' · Assigned ' + new Date(openTask.promptSnapshot.takenAt).toLocaleString('en-NZ', { dateStyle: 'medium', timeStyle: 'short' })
                    : `提示词第 ${openTask.promptSnapshot.promptVersion ?? '?'} 版 · 模型档位 ${({ default: '默认', primary: '主力', economy: '经济' } as Record<string, string>)[openTask.promptSnapshot.modelTier ?? ''] ?? openTask.promptSnapshot.modelTier ?? '未记录'} · 交办于 ${new Date(openTask.promptSnapshot.takenAt).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}`
                    : t('这条任务没有记录提示词快照。')}
                </dd>
              </div>
              <div>
                <dt>{t('依据与权限')}</dt>
                <dd data-approval>
                  {openTask.approval === 'required'
                    ? t('这是付款类动作：执行前要在「待我处理」里批准，这里交办不等于授权。')
                    : t('只读或起草，不需要动作审批。只使用该员工被授权的来源。')}
                </dd>
              </div>
              <div>
                <dt>{t('验收契约')}</dt>
                <dd data-contract>
                  {openTask.contract ? (lang === 'en' ? 'Version ' + openTask.contract.version + ': ' + openTask.contract.criteria : `第 ${openTask.contract.version} 版：${openTask.contract.criteria}`) : t('还没有写验收契约。')}
                </dd>
              </div>
              {openTask.runId ? (
                <div>
                  <dt>{t('执行与外部动作')}</dt>
                  <dd data-outcome>
                    {openOutcome ? (
                      <>
                        <p data-run={openOutcome.runId}>{t('事件 ')}{openOutcome.eventId} · {runStatusLabel(openOutcome.runStatus, lang)}</p>
                        <ul>
                          {openOutcome.approvals.map((approval) => (
                            <li key={approval.id} data-approval-item={approval.id} data-standing={approval.standing ? 'yes' : 'no'}>{approvalLine(approval, lang)}</li>
                          ))}
                        </ul>
                        <p data-attempts={openOutcome.attempts}>{attemptsLine(openOutcome, lang)}</p>
                      </>
                    ) : t('正在读取执行记录…')}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>{t('结果与证据')}</dt>
                <dd data-evidence>
                  {reports.length === 0 ? t('还没有回报。') : (
                    <ul>
                      {reports.map((report) => (
                        <li key={report.id}>
                          <RichText text={report.body} />
                          <button type="button" className="exec-link" onClick={() => jumpTo(report.id)}>{t('在对话里看')}</button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {openTask.status === 'completed' || openTask.status === 'reviewed' || openTask.status === 'reported' ? <p>{t('已回报完成。')}</p> : null}
                  {openTask.verification === 'failed' ? <p>{t('证据核验未通过，不能算完成。')}</p> : null}
                  {unsentDraftBoundary(openTask) ? <p data-boundary>{t(unsentDraftBoundary(openTask) ?? '')}</p> : null}
                  {openTask.hold ? <p data-blocker>{t('负责人：')}{t(openTask.hold.responsible)}</p> : null}
                  {refusedLine(openTask, lang) ? <p className="warn" data-refused>{refusedLine(openTask, lang)}</p> : null}
                </dd>
              </div>
            </dl>
            {openTask.waitingReason === '等待补充' ? (
              <div className="exec-report">
                <label htmlFor="outcome-input">{t('补充资料')}</label>
                <input id="outcome-input" value={supplementDraft} onChange={(event) => setSupplementDraft(event.target.value)} />
                <p id="outcome-input-help">{t(supplementHelp)}</p>
                <button type="button" data-outcome="save-input" disabled={acting} onClick={() => void saveSupplement(openTask)}>{t('保存补充')}</button>
              </div>
            ) : null}
            {may.contract ? (
              <div className="exec-report">
                <label htmlFor="room-contract">{openTask.contract ? t('修改验收契约') : t('写验收契约')}</label>
                <textarea
                  id="room-contract"
                  value={contractDraft ?? openTask.contract?.criteria ?? ''}
                  onChange={(event) => setContractDraft(event.target.value)}
                  placeholder={t('怎样才算完成，例如：必须核对金额、供应商和产品编号')}
                />
                {openTask.contract ? <p className="exec-empty">{t('保存新版本后，之前的完成状态和动作批准作废；已有的外部提交和回读证据保留。')}</p> : null}
                <button type="button" disabled={acting || (contractDraft ?? '').trim() === ''} onClick={() => void saveContract(openTask)}>{t('保存契约')}</button>
              </div>
            ) : null}
            {may.report ? (
              <div className="exec-report">
                <label htmlFor="room-report">{t('回报内容')}</label>
                <textarea id="room-report" value={reportDraft} onChange={(event) => setReportDraft(event.target.value)} />
                <button type="button" disabled={acting || reportDraft.trim() === ''} onClick={() => void act(openTask, 'report', reportDraft.trim())}>{t('提交回报')}</button>
              </div>
            ) : null}
            <div className="exec-composer-actions">
              {may.review ? <button type="button" data-review disabled={acting || openTask.verification === 'failed'} onClick={() => void act(openTask, 'review')}>{t('复核通过')}</button> : null}
              {may.followup ? <button type="button" onClick={() => startFollowup(openTask)}>{t('追问')}</button> : null}
              {may.retry ? <button type="button" data-retry disabled={acting || sending} onClick={() => void retryTask(openTask)}>{t('重试')}</button> : null}
              {may.tookEffect ? <button type="button" data-took-effect disabled={acting} onClick={() => void act(openTask, 'took-effect')}>{t('已生效，算完成')}</button> : null}
              {may.startAnyway ? <button type="button" data-start-anyway disabled={acting} onClick={() => void act(openTask, 'start-anyway')}>{t('不等了，直接开始')}</button> : null}
              {may.resume ? <button type="button" disabled={acting} onClick={() => void act(openTask, 'resume')}>{t('恢复任务')}</button> : null}
              {may.cancel ? <button type="button" disabled={acting} onClick={() => void act(openTask, 'cancel')}>{t('取消任务')}</button> : null}
            </div>
          </aside>
        ) : null}
      </div>
      {dragging && viewer ? (
        <div className="room-dropzone" data-room-dropzone aria-hidden="true">
          <div><Icon name="upload" size={28} /><strong>{t('松开即可把文件发到指挥室')}</strong><small>{t('文件会放进输入框，点发送后出现在对话里')} · {t('单个文件不超过')} {sizeLabel(maxFileBytes)}</small></div>
        </div>
      ) : null}
      {previewFile ? <FilePreview file={previewFile} onClose={() => setPreviewFile(null)} /> : null}
    </section>
  );
}
