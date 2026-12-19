import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  discussionWakesFromWait,
  groupCursorKey,
  isDiscussionAlreadyApplied,
  readGroupCursor,
  writeGroupCursor,
} from './group-cursors.mjs';

test('groupCursorKey and read/write round-trip', () => {
  assert.equal(groupCursorKey('g1', 's1'), 'g1|s1');
  const state = {};
  assert.deepEqual(readGroupCursor(state, 'g1', 's1'), { after: 0, afterEvent: 0, afterWork: 0 });
  assert.deepEqual(writeGroupCursor(state, 'g1', 's1', { after: 3, afterEvent: 9 }), { after: 3, afterEvent: 9, afterWork: 0 });
  assert.deepEqual(readGroupCursor(state, 'g1', 's1'), { after: 3, afterEvent: 9, afterWork: 0 });
  assert.deepEqual(writeGroupCursor(state, 'g1', 's1', { after: 3, afterEvent: 9, afterWork: 4 }), { after: 3, afterEvent: 9, afterWork: 4 });
  assert.equal(writeGroupCursor(state, 'g1', 's1', { after: 1.5, afterEvent: 2 }), null);
});

test('discussionWakesFromWait maps need speak/summarize into Link wake payloads', () => {
  assert.deepEqual(discussionWakesFromWait({ woken: false, discussions: [{ id: 'D-1', need: 'speak' }] }), []);
  const wakes = discussionWakesFromWait(
    {
      woken: true,
      cursor: { after: 4, afterEvent: 12 },
      discussions: [
        { id: 'D-01', need: 'speak', round: 1, eventId: 7 },
        { id: 'D-01', need: 'summarize', round: 0, eventId: 15 },
      ],
    },
    { groupId: 'grp', seatId: 'seat-a', projectId: 'p1' },
  );
  assert.equal(wakes.length, 2);
  assert.equal(wakes[0].kind, 'discussion');
  assert.equal(wakes[0].discussionRole, 'speak');
  assert.equal(wakes[0].discussionId, 'D-01');
  assert.equal(wakes[0].groupId, 'grp');
  assert.equal(wakes[0].seatId, 'seat-a');
  assert.equal(wakes[0].waitCursor.afterEvent, 12);
  assert.equal(wakes[1].discussionRole, 'summarize');
});

test('isDiscussionAlreadyApplied covers reconnect soft codes only', () => {
  assert.equal(isDiscussionAlreadyApplied('discussion_not_your_turn'), true);
  assert.equal(isDiscussionAlreadyApplied({ body: { error: 'discussion_closed' } }), true);
  // Hard auth failure — never treat as already-applied success.
  assert.equal(isDiscussionAlreadyApplied({ error: 'discussion_not_summarizer' }), false);
  assert.equal(isDiscussionAlreadyApplied({ body: { error: 'forbidden' } }), false);
});
