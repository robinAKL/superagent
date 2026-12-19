/**
 * Link-side persistence for group_wait cursors (T-10 / §9.3 / T-43).
 *
 * After addressed / discussion / work wakes are handled (or safely skipped), confirm
 * the wait response's `cursor` here. Persist pending items BEFORE advancing the
 * cursor so a crash cannot skip an unhandled @ask or work event. On reconnect,
 * pass the last confirmed cursor back to group_wait so the same turn is not
 * re-announced and the next round still wakes.
 */

/** Stable key for one seat's wait cursor in a group. */
export function groupCursorKey(groupId, seatId) {
  return `${groupId}|${seatId}`;
}

/**
 * Last confirmed group_wait cursor for this seat, or `{ after: 0, afterEvent: 0, afterWork: 0 }`.
 * Reads `state.groupCursors[key]`.
 */
export function readGroupCursor(state, groupId, seatId) {
  const raw = state?.groupCursors?.[groupCursorKey(groupId, seatId)];
  const after = Number.isInteger(raw?.after) && raw.after >= 0 ? raw.after : 0;
  const afterEvent = Number.isInteger(raw?.afterEvent) && raw.afterEvent >= 0 ? raw.afterEvent : 0;
  const afterWork = Number.isInteger(raw?.afterWork) && raw.afterWork >= 0 ? raw.afterWork : 0;
  return { after, afterEvent, afterWork };
}

/**
 * Store a confirmed group_wait cursor (mutates `state.groupCursors`).
 * Call only after the wake was handled or safely skipped (already spoken).
 */
export function writeGroupCursor(state, groupId, seatId, cursor) {
  if (!state || typeof groupId !== 'string' || typeof seatId !== 'string') return null;
  if (!cursor || !Number.isInteger(cursor.after) || !Number.isInteger(cursor.afterEvent)) return null;
  const next = {
    after: Math.max(0, cursor.after),
    afterEvent: Math.max(0, cursor.afterEvent),
    afterWork: Number.isInteger(cursor.afterWork) ? Math.max(0, cursor.afterWork) : 0,
  };
  const groupCursors = state.groupCursors ??= {};
  groupCursors[groupCursorKey(groupId, seatId)] = next;
  return next;
}

/** Pending wakes persisted before cursor confirm (crash → replay only unfinished). */
export function readGroupPending(state, groupId, seatId) {
  const raw = state?.groupPending?.[groupCursorKey(groupId, seatId)];
  if (!raw || typeof raw !== 'object') return { addressed: [], discussions: [], work: [] };
  return {
    addressed: Array.isArray(raw.addressed) ? raw.addressed : [],
    discussions: Array.isArray(raw.discussions) ? raw.discussions : [],
    work: Array.isArray(raw.work) ? raw.work : [],
  };
}

export function writeGroupPending(state, groupId, seatId, pending) {
  if (!state || typeof groupId !== 'string' || typeof seatId !== 'string') return null;
  const next = {
    addressed: Array.isArray(pending?.addressed) ? pending.addressed : [],
    discussions: Array.isArray(pending?.discussions) ? pending.discussions : [],
    work: Array.isArray(pending?.work) ? pending.work : [],
  };
  const groupPending = state.groupPending ??= {};
  const key = groupCursorKey(groupId, seatId);
  if (!next.addressed.length && !next.discussions.length && !next.work.length) {
    delete groupPending[key];
    return { addressed: [], discussions: [], work: [] };
  }
  groupPending[key] = next;
  return next;
}

/** Wake payloads from a group_wait result that need a discussion short-session. */
export function discussionWakesFromWait(wait, { groupId, seatId, projectId } = {}) {
  if (!wait?.woken || !Array.isArray(wait.discussions)) return [];
  return wait.discussions.map((d, i) => {
    const need = d.need === 'summarize' ? 'summarize' : 'speak';
    const id = typeof d.id === 'string' ? d.id : '';
    return {
      kind: 'discussion',
      discussionId: id,
      discussionRole: need,
      groupId,
      seatId,
      projectId,
      roomTaskId: `disc:${groupId}:${seatId}:${id}:${need}:r${d.round ?? 0}:${d.eventId ?? i}`,
      prompt: need === 'summarize'
        ? 'Sum up this discussion for the group.'
        : 'It is your turn in the discussion. Speak your view.',
      room: groupId ? { id: groupId } : undefined,
      waitCursor: wait.cursor,
    };
  }).filter((w) => w.discussionId);
}

/** @ask / addressed message wakes — must run before cursor confirm (T-43 gap ①). */
export function addressedWakesFromWait(wait, { groupId, seatId, projectId } = {}) {
  if (!wait?.woken || !Array.isArray(wait.addressed)) return [];
  return wait.addressed.map((m) => {
    const seq = Number.isInteger(m?.seq) ? m.seq : null;
    if (seq === null) return null;
    return {
      kind: 'ask',
      message: m,
      groupId,
      seatId,
      projectId,
      roomTaskId: `ask:${groupId}:${seatId}:${seq}`,
      prompt: typeof m.body === 'string' && m.body.trim()
        ? m.body
        : 'Answer the question addressed to you in this group.',
      room: groupId ? { id: groupId } : undefined,
      waitCursor: wait.cursor,
    };
  }).filter(Boolean);
}

/** Task/plan work-event wakes from group_wait (T-43 gap ②). */
export function workWakesFromWait(wait, { groupId, seatId, projectId } = {}) {
  if (!wait?.woken || !Array.isArray(wait.work)) return [];
  return wait.work.map((w, i) => {
    const eventId = Number.isInteger(w?.eventId) ? w.eventId : null;
    if (eventId === null) return null;
    const cause = typeof w.cause === 'string' ? w.cause : (w.kind === 'plan_start' ? 'plan_start' : 'work');
    const taskId = typeof w.taskId === 'string' ? w.taskId : '';
    return {
      kind: 'work',
      work: w,
      groupId,
      seatId,
      projectId,
      roomTaskId: `work:${groupId}:${seatId}:${eventId}:${cause}:${taskId || i}`,
      prompt: cause === 'submit'
        ? `Review submitted task ${taskId || '(unknown)'}. Verify with evidence.`
        : cause === 'reject'
          ? `Task ${taskId || '(unknown)'} was rejected. Fix and resubmit.`
          : cause === 'assign'
            ? `You were assigned task ${taskId || '(unknown)'}. Claim and do the work.`
            : cause === 'plan_start'
              ? 'Plan-start was issued. Claim your queued task when ready.'
              : 'Handle this group work event.',
      room: groupId ? { id: groupId } : undefined,
      waitCursor: wait.cursor,
    };
  }).filter(Boolean);
}

/**
 * Errors from group_discuss that mean the turn was already applied — confirm the
 * cursor and do not treat as a hard failure (reconnect after speak landed).
 * `discussion_not_summarizer` is a hard auth failure, never "already applied".
 */
export function isDiscussionAlreadyApplied(error) {
  const code = typeof error === 'string' ? error
    : (error?.body?.error ?? error?.error ?? error?.code);
  return code === 'discussion_not_your_turn'
    || code === 'discussion_closed';
}
