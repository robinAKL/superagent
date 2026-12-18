/**
 * §9.3 #14–16 — discussion rounds, summary, timeout→options, nested/unauthorized bans.
 */
import { describe, expect, it } from 'vitest';
import {
  advanceDiscussion,
  assertCanSpeakInDiscussion,
  classifyGroupAction,
  decideDiscussionOption,
  recordDiscussionSpeech,
  startDiscussion,
  submitDiscussionSummary,
  summingStartsAt,
  type Discussion,
  type GroupMode,
} from './index.js';

const T0 = 1_700_000_000_000;
const MIN = 60_000;

const alice = 's-alice';
const coder = 's-coder';
const reviewer = 's-reviewer';
const outsider = 's-outsider';

function startTwoPerson(mode: GroupMode = 'open') {
  return startDiscussion({
    id: 'd1',
    groupId: 'g1',
    question: 'Which approach for room-protocol discussion?',
    participantSeatIds: [coder, reviewer],
    summarizerSeatId: reviewer,
    starterSeatId: alice,
    now: T0,
    minutes: 10,
    rounds: 2,
    groupMode: mode,
  });
}

function speakAll(
  d: Discussion,
  roundSpeeches: Record<string, string>,
): Discussion {
  let cur = d;
  for (const [seatId, text] of Object.entries(roundSpeeches)) {
    const r = recordDiscussionSpeech(cur, seatId, text);
    expect(r.ok).toBe(true);
    if (r.ok) cur = r.value;
  }
  return cur;
}

describe('§9.3 #14 two people × two rounds → only summarizer submits conclusion; absent marked', () => {
  it('runs discussing → round2 → summing → conclusion; createsTask false; mode unchanged', () => {
    const started = startTwoPerson('deliver');
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const seq: string[] = [];
    expect(started.value.createsTask).toBe(false);
    expect(started.value.groupMode).toBe('deliver');
    expect(started.value.action.createsTask).toBe(false);
    expect(classifyGroupAction({ startDiscussion: true }).createsTask).toBe(false);

    let d = started.value.discussion;
    seq.push(`start:stage=${d.stage}:round=${d.round}`);
    expect(d.stage).toBe('discussing');
    expect(d.round).toBe(1);
    expect(d.turns).toHaveLength(2);
    expect(started.value.wakeSeatIds.sort()).toEqual([coder, reviewer].sort());

    // Round 1 speeches
    d = speakAll(d, {
      [coder]: 'Use a pure state machine in room-protocol.',
      [reviewer]: 'Prefer wrapping topics.ts as-is.',
    });
    seq.push(`r1-done:texts=${d.turns.filter((t) => t.round === 1 && t.text).length}`);

    let adv = advanceDiscussion(d, T0 + 1 * MIN);
    expect(adv.ok).toBe(true);
    if (!adv.ok) return;
    d = adv.value.discussion;
    expect(d.round).toBe(2);
    expect(adv.value.wakeSeatIds.sort()).toEqual([coder, reviewer].sort());
    seq.push(`r2-open:stage=${d.stage}:round=${d.round}`);

    // Round 2
    d = speakAll(d, {
      [coder]: 'Agree on pure SM; keep SA prompts for later.',
      [reviewer]: '同意 pure SM。',
    });
    adv = advanceDiscussion(d, T0 + 2 * MIN);
    expect(adv.ok).toBe(true);
    if (!adv.ok) return;
    d = adv.value.discussion;
    expect(adv.value.enteredSumming).toBe(true);
    expect(d.stage).toBe('summing');
    expect(d.round).toBe(0);
    expect(adv.value.wakeSeatIds).toEqual([reviewer]);
    seq.push(`summing:stage=${d.stage}:wake=${adv.value.wakeSeatIds.join(',')}`);

    // Non-summarizer cannot submit
    const stolen = submitDiscussionSummary(d, coder, '结论：stolen', T0 + 3 * MIN);
    expect(stolen.ok).toBe(false);
    if (!stolen.ok) expect(stolen.error.code).toBe('discussion_not_summarizer');

    // Participant cannot speak during summing
    const speakInSum = recordDiscussionSpeech(d, coder, 'late thought');
    expect(speakInSum.ok).toBe(false);
    if (!speakInSum.ok) expect(speakInSum.error.code).toBe('discussion_not_your_turn');

    const closed = submitDiscussionSummary(
      d,
      reviewer,
      '结论：采用 room-protocol 纯状态机，服务端后续接入。',
      T0 + 3 * MIN,
    );
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    d = closed.value;
    expect(d.stage).toBe('closed');
    expect(d.conclusion?.kind).toBe('conclusion');
    expect(d.conclusion?.by).toBe(reviewer);
    seq.push(`closed:kind=${d.conclusion?.kind}:by=${d.conclusion?.by}`);

    // Mode still deliver — discussion never mutates it
    expect(started.value.groupMode).toBe('deliver');
    expect(seq).toEqual([
      'start:stage=discussing:round=1',
      'r1-done:texts=2',
      'r2-open:stage=discussing:round=2',
      'summing:stage=summing:wake=s-reviewer',
      'closed:kind=conclusion:by=s-reviewer',
    ]);
  });

  it('marks absent when summing window starts and peer never spoke', () => {
    const started = startTwoPerson();
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    let d = started.value.discussion;
    const r = recordDiscussionSpeech(d, coder, 'Only coder spoke in round 1.');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    d = r.value;

    const lateAt = summingStartsAt(d);
    const adv = advanceDiscussion(d, lateAt);
    expect(adv.ok).toBe(true);
    if (!adv.ok) return;
    d = adv.value.discussion;

    const reviewerTurn = d.turns.find((t) => t.round === 1 && t.seatId === reviewer);
    expect(reviewerTurn?.absent).toBe(true);
    expect(reviewerTurn?.text).toBeNull();
    // With late + someone spoken → enter summing (not next round)
    expect(d.stage).toBe('summing');
  });
});

describe('§9.3 #15 timeout without summary → options; host picks conclusion', () => {
  it('closes with options on dueAt during summing; host decide → conclusion', () => {
    const started = startTwoPerson();
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    let d = speakAll(started.value.discussion, {
      [coder]: 'Ship the SM now.',
      [reviewer]: 'Ship after /mcp.',
    });
    // Force into summing via late clock after round 1 complete
    let adv = advanceDiscussion(d, summingStartsAt(d));
    expect(adv.ok && adv.value.enteredSumming).toBe(true);
    if (!adv.ok) return;
    d = adv.value.discussion;
    expect(d.stage).toBe('summing');

    // Summarizer never replies; hit dueAt
    adv = advanceDiscussion(d, d.dueAt);
    expect(adv.ok).toBe(true);
    if (!adv.ok) return;
    d = adv.value.discussion;
    expect(adv.value.closed).toBe(true);
    expect(d.stage).toBe('closed');
    expect(d.conclusion?.kind).toBe('options');
    expect(d.conclusion?.by).toBe('system');
    expect(d.conclusion!.options.length).toBeGreaterThan(0);

    // Non-host cannot decide
    const denied = decideDiscussionOption(d, outsider, d.conclusion!.options[0]!, d.dueAt + 1, {
      hostSeatIds: [alice],
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('discussion_not_host');

    const decided = decideDiscussionOption(d, alice, d.conclusion!.options[0]!, d.dueAt + 1, {
      hostSeatIds: [alice],
    });
    expect(decided.ok).toBe(true);
    if (!decided.ok) return;
    expect(decided.value.conclusion?.kind).toBe('conclusion');
    expect(decided.value.conclusion?.by).toBe(alice);
  });
});

describe('§9.3 #16 nested start + unauthorized speak rejected; speak-only policy', () => {
  it('rejects nested topic-start and outsider speech', () => {
    const started = startTwoPerson();
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const open = [started.value.discussion];

    const nested = startDiscussion({
      id: 'd2',
      groupId: 'g1',
      question: 'nested?',
      participantSeatIds: [coder, alice],
      summarizerSeatId: alice,
      starterSeatId: coder,
      now: T0 + 1000,
      groupMode: 'open',
      openDiscussions: open,
    });
    expect(nested.ok).toBe(false);
    if (!nested.ok) expect(nested.error.code).toBe('nested_discussion');

    const fileEdit = recordDiscussionSpeech(
      started.value.discussion,
      coder,
      'I will edit files',
      { attemptsFileEdit: true },
    );
    expect(fileEdit.ok).toBe(false);
    if (!fileEdit.ok) expect(fileEdit.error.code).toBe('discussion_file_edit');

    const nestedStart = recordDiscussionSpeech(
      started.value.discussion,
      coder,
      'starting another',
      { attemptsStartDiscussion: true },
    );
    expect(nestedStart.ok).toBe(false);
    if (!nestedStart.ok) expect(nestedStart.error.code).toBe('discussion_nested_start');

    const outsiderSpeak = recordDiscussionSpeech(
      started.value.discussion,
      outsider,
      'I am not in this discussion',
    );
    expect(outsiderSpeak.ok).toBe(false);
    if (!outsiderSpeak.ok) expect(outsiderSpeak.error.code).toBe('discussion_not_participant');

    const gate = assertCanSpeakInDiscussion(started.value.discussion, outsider);
    expect(gate.ok).toBe(false);
  });
});
