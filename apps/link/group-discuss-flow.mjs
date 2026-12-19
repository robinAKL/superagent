/**
 * T-10 / T-43 — Link orchestration from group_wait → addressed / discussion / work
 * short-sessions, then confirm the wait cursor only after wakes were handled.
 *
 * Disconnect rule: if speak already landed but the cursor was never confirmed, reconnect
 * with the last confirmed cursor, re-receive the wake, and treat already-applied speak as
 * success so the seat can advance without a duplicate utterance.
 *
 * Pending-first rule (T-43): persist the batch of wakes before advancing after/afterEvent/
 * afterWork, so an @-only or mixed batch cannot skip seq 7 on crash/reconnect.
 */

import {
  addressedWakesFromWait,
  discussionWakesFromWait,
  isDiscussionAlreadyApplied,
  readGroupCursor,
  workWakesFromWait,
  writeGroupCursor,
  writeGroupPending,
} from './group-cursors.mjs';

/**
 * Apply one group_wait result on a WorkerLink seat: enqueue addressed + discussion + work
 * wakes, run them, optionally pause before cursor confirm (disconnect simulation), then
 * persist the cursor.
 *
 * @param {object} opts
 * @param {import('./link.mjs').WorkerLink} opts.link
 * @param {string} opts.groupId
 * @param {string} opts.seatId
 * @param {string} [opts.projectId]
 * @param {object} opts.wait — group_wait structured result (`woken`, `addressed`, `discussions`, `work`, `cursor`, …)
 * @param {{ afterSpeakBeforeCursorConfirm?: (ctx: object) => Promise<void>|void, skipCursorConfirm?: boolean }} [opts.hooks]
 * @returns {Promise<{ wakes: object[], ran: object[], cursor: { after: number, afterEvent: number, afterWork?: number }|null, confirmed: boolean }>}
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
  const ctx = { groupId, seatId, projectId };
  const addressed = addressedWakesFromWait(wait, ctx);
  const discussions = discussionWakesFromWait(wait, ctx);
  const work = workWakesFromWait(wait, ctx);
  const wakes = [...addressed, ...discussions, ...work];

  // Persist pending BEFORE any cursor advance so a crash cannot skip unhandled wakes.
  if (typeof link.saveGroupPending === 'function') {
    await link.saveGroupPending(groupId, seatId, {
      addressed: wait?.addressed ?? [],
      discussions: wait?.discussions ?? [],
      work: wait?.work ?? [],
    });
  } else if (link.state && typeof link.state === 'object') {
    writeGroupPending(link.state, groupId, seatId, {
      addressed: wait?.addressed ?? [],
      discussions: wait?.discussions ?? [],
      work: wait?.work ?? [],
    });
  }

  const ran = [];
  for (const wake of wakes) {
    await link.runGroupTurn(wake);
    ran.push({
      discussionId: wake.discussionId,
      discussionRole: wake.discussionRole,
      roomTaskId: wake.roomTaskId,
      messageSeq: wake.message?.seq,
      workEventId: wake.work?.eventId,
      kind: wake.kind,
    });
    if (hooks.afterSpeakBeforeCursorConfirm) {
      await hooks.afterSpeakBeforeCursorConfirm({ wake, wait, ran, groupId, seatId });
    }
  }
  let confirmed = false;
  let cursor = typeof link.groupCursor === 'function'
    ? link.groupCursor(groupId, seatId)
    : { after: 0, afterEvent: 0, afterWork: 0 };
  if (!hooks.skipCursorConfirm && wait?.cursor) {
    const saved = await link.confirmGroupCursor(groupId, seatId, wait.cursor);
    confirmed = Boolean(saved);
    cursor = link.groupCursor(groupId, seatId);
    if (confirmed && typeof link.saveGroupPending === 'function') {
      await link.saveGroupPending(groupId, seatId, { addressed: [], discussions: [], work: [] });
    } else if (confirmed && link.state && typeof link.state === 'object') {
      writeGroupPending(link.state, groupId, seatId, { addressed: [], discussions: [], work: [] });
    }
  }
  return { wakes, ran, cursor, confirmed };
}

/**
 * Pure helper for tests / reconnect: given a prior confirmed cursor and a fresh wait,
 * decide whether speak should be attempted or the cursor just confirmed.
 * After speak landed, the server often returns addressed-only with empty `discussions` —
 * confirm the cursor; do not require a first-round speak replay.
 * When addressed messages or work events are present, they must still run (T-43).
 */
export function reconnectSpeakPlan({ lastConfirmed, wait, speakError }) {
  const hasDiscussionWake = Array.isArray(wait?.discussions) && wait.discussions.length > 0;
  const hasAddressed = Array.isArray(wait?.addressed) && wait.addressed.length > 0;
  const hasWork = Array.isArray(wait?.work) && wait.work.length > 0;
  if (isDiscussionAlreadyApplied(speakError)) {
    return { action: 'confirm_cursor', reason: 'already_applied', cursor: wait.cursor };
  }
  if (hasDiscussionWake || hasAddressed || hasWork) {
    return {
      action: 'run_wake',
      reason: hasDiscussionWake ? (lastConfirmed ? 'replay_unconfirmed' : 'first_time') : 'addressed_or_work',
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

export {
  addressedWakesFromWait,
  discussionWakesFromWait,
  workWakesFromWait,
  readGroupCursor,
  writeGroupCursor,
  writeGroupPending,
  isDiscussionAlreadyApplied,
};
