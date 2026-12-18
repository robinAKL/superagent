/**
 * T-10 — Link orchestration from group_wait → discussion short-session → group_discuss,
 * then confirm the wait cursor only after the wake was handled (or safely skipped).
 *
 * Disconnect rule: if speak already landed but the cursor was never confirmed, reconnect
 * with the last confirmed cursor, re-receive the wake, and treat already-applied speak as
 * success so the seat can advance without a duplicate utterance.
 */

import {
  discussionWakesFromWait,
  isDiscussionAlreadyApplied,
  readGroupCursor,
  writeGroupCursor,
} from './group-cursors.mjs';

/**
 * Apply one group_wait result on a WorkerLink seat: enqueue discussion wakes, run them,
 * optionally pause before cursor confirm (disconnect simulation), then persist the cursor.
 *
 * @param {object} opts
 * @param {import('./link.mjs').WorkerLink} opts.link
 * @param {string} opts.groupId
 * @param {string} opts.seatId
 * @param {string} [opts.projectId]
 * @param {object} opts.wait — group_wait structured result (`woken`, `discussions`, `cursor`, …)
 * @param {{ afterSpeakBeforeCursorConfirm?: (ctx: object) => Promise<void>|void, skipCursorConfirm?: boolean }} [opts.hooks]
 * @returns {Promise<{ wakes: object[], ran: object[], cursor: { after: number, afterEvent: number }|null, confirmed: boolean }>}
 */
export async function handleGroupWaitOnLink({
  link,
  groupId,
  seatId,
  projectId = 'p1',
  wait,
  hooks = {},
}) {
  if (!link || typeof groupId !== 'string' || typeof seatId !== 'string') {
    throw new Error('link, groupId and seatId are required');
  }
  const wakes = discussionWakesFromWait(wait, { groupId, seatId, projectId });
  const ran = [];
  for (const wake of wakes) {
    await link.runGroupTurn(wake);
    ran.push({
      discussionId: wake.discussionId,
      discussionRole: wake.discussionRole,
      roomTaskId: wake.roomTaskId,
    });
    if (hooks.afterSpeakBeforeCursorConfirm) {
      await hooks.afterSpeakBeforeCursorConfirm({ wake, wait, ran, groupId, seatId });
    }
  }
  let confirmed = false;
  let cursor = typeof link.groupCursor === 'function'
    ? link.groupCursor(groupId, seatId)
    : { after: 0, afterEvent: 0 };
  if (!hooks.skipCursorConfirm && wait?.cursor) {
    const saved = await link.confirmGroupCursor(groupId, seatId, wait.cursor);
    confirmed = Boolean(saved);
    cursor = link.groupCursor(groupId, seatId);
  }
  return { wakes, ran, cursor, confirmed };
}

/**
 * Pure helper for tests / reconnect: given a prior confirmed cursor and a fresh wait,
 * decide whether speak should be attempted or the cursor just confirmed.
 * After speak landed, the server often returns addressed-only with empty `discussions` —
 * confirm the cursor; do not require a first-round speak replay.
 */
export function reconnectSpeakPlan({ lastConfirmed, wait, speakError }) {
  const hasDiscussionWake = Array.isArray(wait?.discussions) && wait.discussions.length > 0;
  if (isDiscussionAlreadyApplied(speakError)) {
    return { action: 'confirm_cursor', reason: 'already_applied', cursor: wait.cursor };
  }
  if (hasDiscussionWake) {
    return {
      action: 'run_wake',
      reason: lastConfirmed ? 'replay_unconfirmed' : 'first_time',
      cursor: wait.cursor,
    };
  }
  if (wait?.cursor) {
    return { action: 'confirm_cursor', reason: 'addressed_only', cursor: wait.cursor };
  }
  return { action: 'idle', reason: 'nothing_to_do', cursor: lastConfirmed ?? null };
}

/** Merge a wait cursor into a plain state object (no Link), for offline crash simulations. */
export function confirmCursorInState(state, groupId, seatId, cursor) {
  return writeGroupCursor(state, groupId, seatId, cursor);
}

export { discussionWakesFromWait, readGroupCursor, writeGroupCursor, isDiscussionAlreadyApplied };
