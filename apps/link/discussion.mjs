/**
 * Link v2 discussion short-sessions (§9.1–9.2 / §9.3 #16).
 *
 * A discussion wake is isolated from the seat's task session: its own chat key,
 * and a hard read-only tool whitelist (no ask, no base.rules allow). Speak turns
 * may only speak; only `discussionRole: summarize` may submit a summary.
 * Adapters that cannot enforce those limits refuse the discussion wake.
 */

import { mcpParts } from './policy.mjs';

/** Agents Link can force into speak-only for a discussion turn. */
export const DISCUSSION_RESTRICTABLE_AGENTS = new Set(['claude-code', 'codex']);

/** Native tools allowed during a discussion turn (observation only). */
export const DISCUSSION_ALLOWED_NATIVE = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebSearch', 'BashOutput',
]);

/**
 * Room-docs bridge ops allowed during discussion (observation only).
 * `download` is denied: room-docs-mcp writeFileSyncs into the project folder.
 * Write paths (upload, task-open, board, claim, schedule, external, topic-start,
 * progress) are denied before any downstream API call.
 */
export const DISCUSSION_ALLOWED_ROOM_OPS = new Set([
  'list', 'read', 'knowledge-search', 'knowledge-read',
  'topics', 'person-said', 'secret-list', 'secret-wait',
]);

/**
 * Bridge ops that submit speech into group_discuss (speak role, or summarizer speaking first).
 * `topic-summarize` is kept as an alias of discuss-summarize for T-06 callers.
 */
export const DISCUSSION_SPEAK_OPS = new Set(['discuss-speak']);

/** Bridge / MCP ops that submit a discussion conclusion via group_discuss (summarizer only). */
export const DISCUSSION_SUMMARIZE_OPS = new Set(['topic-summarize', 'discuss-summarize']);

/** Map room MCP tool names → bridge ops. */
export const ROOM_TOOL_TO_OP = Object.freeze({
  room_documents_list: 'list',
  room_document_read: 'read',
  room_document_download: 'download',
  room_document_upload: 'upload',
  room_knowledge_search: 'knowledge-search',
  room_knowledge_read: 'knowledge-read',
  room_secrets_list: 'secret-list',
  room_secret_request: 'secret-request',
  room_secret_wait: 'secret-wait',
  room_secret_read: 'secret-value',
  room_task_open: 'task-open',
  room_schedule: 'schedule',
  room_board: 'board',
  room_claim: 'board-claim',
  room_progress: 'progress',
  room_external: 'external',
  room_topic_start: 'topic-start',
  room_topics: 'topics',
  room_topic_summarize: 'topic-summarize',
  room_discuss_summarize: 'discuss-summarize',
  room_discuss_speak: 'discuss-speak',
});

export const DISCUSSION_REFUSED =
  'This client cannot enforce speak-only tool limits for a discussion turn; the discussion wake was refused. Continue the original task when it resumes.';

export const DISCUSSION_SPEAK_ONLY =
  'Discussion turns are speak-only: only read tools are allowed; file edits, write commands, uploads, board writes, and nested discussions are denied.';

export const DISCUSSION_NOT_SUMMARIZER =
  'Only the designated summarizer may submit a discussion summary; this seat is speak-only for this turn.';

/**
 * Discussion fields from a wake payload, or null when this wake is not a discussion turn.
 * `discussionId` is required so the short session can be keyed separately from the task session.
 * Optional `seatId` / `groupId` travel with the job so speak/summarize can call group_discuss.
 */
export function discussionOf(payload) {
  if (!payload || payload.kind !== 'discussion') return null;
  const id = typeof payload.discussionId === 'string' && /^[\w-]{1,64}$/.test(payload.discussionId)
    ? payload.discussionId
    : null;
  if (!id) return null;
  const role = payload.discussionRole === 'summarize' ? 'summarize' : 'speak';
  const seatId = typeof payload.seatId === 'string' && /^[\w-]{1,64}$/.test(payload.seatId)
    ? payload.seatId
    : undefined;
  const groupId = typeof payload.groupId === 'string' && /^[\w-]{1,64}$/.test(payload.groupId)
    ? payload.groupId
    : (typeof payload.room?.id === 'string' && /^[\w-]{1,64}$/.test(payload.room.id) ? payload.room.id : undefined);
  return { id, role, ...(seatId ? { seatId } : {}), ...(groupId ? { groupId } : {}) };
}

/**
 * Body for the Link → Super Agent path that ends in group_discuss (speak | summarize).
 * Shape mirrors group_discuss MCP args so the server can forward without remapping fields.
 */
export function groupDiscussPayload(job, text) {
  const discussion = job?.discussion;
  if (!discussion?.id) return null;
  const action = discussion.role === 'summarize' ? 'summarize' : 'speak';
  const body = {
    tool: 'group_discuss',
    action,
    id: discussion.id,
    text: String(text ?? '').slice(0, 6000),
    roomTaskId: job.id,
  };
  const groupId = discussion.groupId ?? job.room?.id;
  if (typeof groupId === 'string' && groupId) body.groupId = groupId;
  if (typeof discussion.seatId === 'string' && discussion.seatId) body.seatId = discussion.seatId;
  return body;
}

/** Whether a room-docs bridge op is a group_discuss speak/summarize submission. */
export function isGroupDiscussOp(op) {
  return DISCUSSION_SPEAK_OPS.has(op) || DISCUSSION_SUMMARIZE_OPS.has(op);
}

/** group_discuss action for a bridge op (`speak` | `summarize`), or null. */
export function groupDiscussActionForOp(op) {
  if (DISCUSSION_SPEAK_OPS.has(op)) return 'speak';
  if (DISCUSSION_SUMMARIZE_OPS.has(op)) return 'summarize';
  return null;
}

export function isDiscussionJob(job) {
  return job?.kind === 'discussion' && typeof job.discussion?.id === 'string';
}

/** Whether this local client can actually deny write tools for a discussion. */
export function canRestrictDiscussionTools(agent) {
  return DISCUSSION_RESTRICTABLE_AGENTS.has(agent);
}

/**
 * Session key for a discussion short-session. Distinct from `projectId|chat` task/ask keys
 * so a discussion never resumes (or pollutes) the seat's task CLI session.
 */
export function discussionChatKey(projectId, discussionId) {
  return `${projectId}|discussion:${discussionId}`;
}

export function discussionPromptHint(role = 'speak') {
  if (role === 'summarize') {
    return 'This is a discussion summary turn. Submit your conclusion only (as the summarizer). Do not edit files, run write commands, or start another discussion.';
  }
  return 'This is a discussion turn. Speak your view only. Do not edit files, run write commands, start another discussion, or submit the summary (only the summarizer may).';
}

/**
 * Policy object for a discussion run. Clears employee allow-rules so they cannot
 * reopen write tools; actual decisions use decideDiscussionTool (whitelist), not decide().
 */
export function withDiscussionPolicy(policy) {
  const base = policy && typeof policy === 'object' ? policy : {};
  return {
    ...base,
    mode: 'strict',
    rules: {},
    askEmail: true,
  };
}

/** Bridge op for a room MCP tool name, or null. */
export function roomOpForTool(toolName) {
  const parts = mcpParts(toolName);
  if (!parts || parts.server !== 'superagent_room') return null;
  return ROOM_TOOL_TO_OP[parts.tool] ?? null;
}

export function isDiscussionSummarizeOp(op) {
  return DISCUSSION_SUMMARIZE_OPS.has(op);
}

export function isDiscussionSpeakOp(op) {
  return DISCUSSION_SPEAK_OPS.has(op);
}

export function isDiscussionNestedStart(op) {
  return op === 'topic-start';
}

/**
 * Whether a room-docs bridge op is allowed for this discussion role.
 * Returns { ok:true } or { ok:false, error }.
 */
export function assertDiscussionRoomOp(op, role = 'speak') {
  if (isDiscussionSummarizeOp(op)) {
    if (role !== 'summarize') return { ok: false, error: 'discussion_not_summarizer' };
    return { ok: true };
  }
  if (isDiscussionSpeakOp(op)) return { ok: true };
  if (isDiscussionNestedStart(op)) return { ok: false, error: 'discussion_nested_start' };
  if (DISCUSSION_ALLOWED_ROOM_OPS.has(op)) return { ok: true };
  return { ok: false, error: 'discussion_speak_only' };
}

/**
 * Hard decision for a discussion tool call: always 'allow' | 'deny'.
 * Never falls through to employee mode/rules or ask — whitelist only.
 */
export function decideDiscussionTool(toolName, { role = 'speak' } = {}) {
  const name = String(toolName ?? '');
  if (!name) return 'deny';
  if (DISCUSSION_ALLOWED_NATIVE.has(name)) return 'allow';

  const roomOp = roomOpForTool(name);
  if (roomOp) {
    const gate = assertDiscussionRoomOp(roomOp, role);
    return gate.ok ? 'allow' : 'deny';
  }

  // Any other MCP (including allow-listed external servers), WebFetch, Write, Bash, mail, …
  return 'deny';
}
