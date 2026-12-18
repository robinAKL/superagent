/**
 * Link-side persistence for group_wait cursors (T-10 / §9.3).
 *
 * After a discussion wake is handled (speak or summarize landed, or the seat's
 * turn was already applied), confirm the wait response's `cursor` here. On
 * reconnect, pass the last confirmed cursor back to group_wait so the same
 * turn is not re-announced and the next round still wakes.
 */

/** Stable key for one seat's wait cursor in a group. */
export function groupCursorKey(groupId, seatId) {
  return `${groupId}|${seatId}`;
}

/**
 * Last confirmed group_wait cursor for this seat, or `{ after: 0, afterEvent: 0 }`.
 * Reads `state.groupCursors[key]`.
 */
export function readGroupCursor(state, groupId, seatId) {
  const raw = state?.groupCursors?.[groupCursorKey(groupId, seatId)];
  const after = Number.isInteger(raw?.after) && raw.after >= 0 ? raw.after : 0;
  const afterEvent = Number.isInteger(raw?.afterEvent) && raw.afterEvent >= 0 ? raw.afterEvent : 0;
  return { after, afterEvent };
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
  };
  const groupCursors = state.groupCursors ??= {};
  groupCursors[groupCursorKey(groupId, seatId)] = next;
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
