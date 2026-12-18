/**
 * §9.2 / §9.3 #14–16 — pure discussion state machine (SA topics.ts semantics).
 * No I/O, no board tasks, no group-mode mutation. Controllable clock via `now`.
 */
import {
  assertCanStartDiscussion,
  assertDiscussionTurnPolicy,
  classifyGroupAction,
  discussionWakeSeatIds,
} from './actions.js';
import type {
  Discussion,
  DiscussionConclusion,
  DiscussionTurn,
  GroupMode,
  ProtocolError,
  ProtocolResult,
} from './types.js';

export const DISCUSSION_DEFAULT_ROUNDS = 2;
export const DISCUSSION_MAX_ROUNDS = 3;
export const DISCUSSION_DEFAULT_MINUTES = 10;
export const DISCUSSION_MAX_MINUTES = 7 * 24 * 60;
export const DISCUSSION_MAX_PARTICIPANTS = 6;
export const DISCUSSION_MAX_OPEN = 5;

const TURN_CHARS = 3000;
const OPTION = /^\s*(?:[-*•]|\d{1,2}[.、)）]|[A-Da-d][.、:：)）])\s*(.+)$/u;

function fail(code: ProtocolError['code'], message: string): ProtocolResult<never> {
  return { ok: false, error: { code, message } };
}

function cloneDiscussion(d: Discussion): Discussion {
  return {
    ...d,
    participantSeatIds: [...d.participantSeatIds],
    turns: d.turns.map((t) => ({ ...t })),
    conclusion: d.conclusion ? { ...d.conclusion, options: [...d.conclusion.options] } : null,
  };
}

/** Last third of the window (capped at 3 minutes) is reserved for summing. */
export function summingStartsAt(discussion: Pick<Discussion, 'createdAt' | 'dueAt'>): number {
  return discussion.dueAt - Math.min(3 * 60_000, (discussion.dueAt - discussion.createdAt) / 3);
}

/** Everyone who spoke in this round has nothing more to add. */
export function nothingToAdd(texts: readonly string[]): boolean {
  return texts.length > 0 && texts.every((text) => /^[\s*「]*(同意|跳过|没有(新|补充|异议)|无异议)/u.test(text));
}

export function readConclusion(
  text: string,
  by: string,
  at: number,
  fallback: string[],
): DiscussionConclusion {
  const open = /^[\s*#]*待决/u.test(text);
  const options = open
    ? text.split(/\r?\n/).flatMap((line) => OPTION.exec(line)?.[1]?.trim().slice(0, 400) ?? [])
    : [];
  return {
    kind: open ? 'options' : 'conclusion',
    text: text.trim().slice(0, 6000),
    options: open && !options.length ? fallback : options.slice(0, 8),
    by,
    at,
  };
}

/** When nobody summed up in time: each one's last substantive word is an option. */
export function fallbackOptions(
  discussion: Pick<Discussion, 'participantSeatIds' | 'turns'>,
  nameOf: (seatId: string) => string = (id) => id,
): string[] {
  const last = discussion.participantSeatIds.flatMap((id) => {
    const turns = discussion.turns.filter(
      (turn) => turn.seatId === id && turn.text && !nothingToAdd([turn.text]),
    );
    const text = turns.at(-1)?.text?.replace(/\s+/g, ' ').trim();
    return text ? [`@${nameOf(id)}：${text.length > 200 ? `${text.slice(0, 199)}…` : text}`] : [];
  });
  return last.length ? last : ['重新开一次讨论，给更多时间', '由群主直接决定'];
}

export interface StartDiscussionInput {
  id: string;
  groupId: string;
  question: string;
  participantSeatIds: string[];
  summarizerSeatId: string;
  starterSeatId: string;
  /** Wall-clock ms; injected for tests. */
  now: number;
  minutes?: number;
  rounds?: number;
  openDiscussions?: readonly Pick<Discussion, 'id' | 'stage' | 'participantSeatIds'>[];
  /** Group mode at start — returned unchanged to prove discussions do not mutate mode. */
  groupMode: GroupMode;
}

export interface StartDiscussionResult {
  discussion: Discussion;
  /** Always false — discussions are not board tasks (§9.2). */
  createsTask: false;
  /** Echo of input.groupMode — discussion never changes group mode. */
  groupMode: GroupMode;
  /** Seats to wake for round 1. */
  wakeSeatIds: string[];
  action: ReturnType<typeof classifyGroupAction>;
}

/**
 * Start a discussion thread and open round 1 turns for every participant.
 */
export function startDiscussion(input: StartDiscussionInput): ProtocolResult<StartDiscussionResult> {
  const question = input.question.trim();
  if (!question) return fail('invalid', 'discussion question is required');

  const minutes = input.minutes ?? DISCUSSION_DEFAULT_MINUTES;
  const rounds = input.rounds ?? DISCUSSION_DEFAULT_ROUNDS;
  if (!Number.isFinite(minutes) || minutes < 2 || minutes > DISCUSSION_MAX_MINUTES) {
    return fail('invalid', `minutes must be 2..${DISCUSSION_MAX_MINUTES}`);
  }
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > DISCUSSION_MAX_ROUNDS) {
    return fail('invalid', `rounds must be 1..${DISCUSSION_MAX_ROUNDS}`);
  }

  const participants = [...new Set(input.participantSeatIds)];
  if (!participants.includes(input.summarizerSeatId)) {
    // Summarizer may be outside the speak roster in SA; still allow if listed or add them.
    // Spec: summarizer is one of them (round 0). Require membership for protocol clarity.
    return fail('invalid', 'summarizer must be one of the participants');
  }

  const gate = assertCanStartDiscussion({
    starterSeatId: input.starterSeatId,
    participantSeatIds: participants,
    openDiscussions: input.openDiscussions ?? [],
  });
  if (!gate.ok) return gate;

  const openCount = (input.openDiscussions ?? []).filter((d) => d.stage !== 'closed').length;
  if (openCount >= DISCUSSION_MAX_OPEN) {
    return fail('invalid', `at most ${DISCUSSION_MAX_OPEN} open discussions per group`);
  }

  const createdAt = input.now;
  const dueAt = createdAt + minutes * 60_000;
  const discussion: Discussion = {
    id: input.id,
    groupId: input.groupId,
    question,
    participantSeatIds: participants,
    summarizerSeatId: input.summarizerSeatId,
    rounds,
    round: 1,
    stage: 'discussing',
    createdAt,
    dueAt,
    turns: participants.map((seatId) => ({ round: 1, seatId, text: null })),
    conclusion: null,
    createdBySeatId: input.starterSeatId,
  };

  const action = classifyGroupAction({ startDiscussion: true, kind: 'discuss' });
  return {
    ok: true,
    value: {
      discussion,
      createsTask: false,
      groupMode: input.groupMode,
      wakeSeatIds: discussionWakeSeatIds(discussion),
      action,
    },
  };
}

export function assertCanSpeakInDiscussion(
  discussion: Discussion,
  speakerSeatId: string,
): ProtocolResult<{ allowed: true; turn: DiscussionTurn }> {
  if (discussion.stage === 'closed') {
    return fail('discussion_closed', `discussion ${discussion.id} is closed`);
  }
  if (discussion.stage === 'summing') {
    return fail(
      'discussion_not_your_turn',
      `discussion ${discussion.id} is summing; only the summarizer may submit a conclusion`,
    );
  }
  if (!discussion.participantSeatIds.includes(speakerSeatId)) {
    return fail(
      'discussion_not_participant',
      `seat ${speakerSeatId} is not a participant in ${discussion.id}`,
    );
  }
  const turn = discussion.turns.find(
    (t) => t.round === discussion.round && t.seatId === speakerSeatId,
  );
  if (!turn) {
    return fail('discussion_not_your_turn', `no open turn for ${speakerSeatId} in round ${discussion.round}`);
  }
  if (turn.text || turn.absent) {
    return fail('discussion_not_your_turn', `seat ${speakerSeatId} already spoke or is absent this round`);
  }
  return { ok: true, value: { allowed: true, turn } };
}

/**
 * Record a participant's speech for the current discuss round.
 * Rejects non-participants, closed/summing stages, and double-speak.
 */
export function recordDiscussionSpeech(
  discussion: Discussion,
  speakerSeatId: string,
  text: string,
  policy?: { attemptsFileEdit?: boolean; attemptsStartDiscussion?: boolean },
): ProtocolResult<Discussion> {
  const policyGate = assertDiscussionTurnPolicy({
    inDiscussion: true,
    attemptsFileEdit: policy?.attemptsFileEdit,
    attemptsStartDiscussion: policy?.attemptsStartDiscussion,
  });
  if (!policyGate.ok) return policyGate;

  const gate = assertCanSpeakInDiscussion(discussion, speakerSeatId);
  if (!gate.ok) return gate;

  const trimmed = text.trim().slice(0, TURN_CHARS);
  if (!trimmed) return fail('invalid', 'discussion speech cannot be empty');

  const next = cloneDiscussion(discussion);
  const turn = next.turns.find(
    (t) => t.round === next.round && t.seatId === speakerSeatId,
  )!;
  turn.text = trimmed;
  return { ok: true, value: next };
}

export interface AdvanceDiscussionResult {
  discussion: Discussion;
  /** Seats woken by this tick (new round participants or summarizer). */
  wakeSeatIds: string[];
  /** True when stage flipped to summing this tick. */
  enteredSumming: boolean;
  /** True when discussion closed this tick. */
  closed: boolean;
}

function currentRoundTurns(d: Discussion): DiscussionTurn[] {
  return d.turns.filter((t) => t.round === d.round);
}

function markAbsent(d: Discussion, now: number): void {
  const late = now >= summingStartsAt(d);
  if (!late && d.stage !== 'discussing') return;
  for (const turn of currentRoundTurns(d)) {
    if (turn.text || turn.absent) continue;
    if (late) turn.absent = true;
  }
}

function openNextRound(d: Discussion): string[] {
  d.round += 1;
  for (const seatId of d.participantSeatIds) {
    d.turns.push({ round: d.round, seatId, text: null });
  }
  return [...d.participantSeatIds];
}

function enterSumming(d: Discussion): string[] {
  d.stage = 'summing';
  d.round = 0;
  d.turns.push({ round: 0, seatId: d.summarizerSeatId, text: null });
  return [d.summarizerSeatId];
}

function closeWithOptions(d: Discussion, now: number, nameOf?: (seatId: string) => string): void {
  d.stage = 'closed';
  d.conclusion ??= {
    kind: 'options',
    text: '没有在截止时间前汇总出结论。',
    options: fallbackOptions(d, nameOf),
    by: 'system',
    at: now,
  };
}

/**
 * Advance discussion with a controllable clock:
 * - mark absent when summing window starts
 * - open next round when all have spoken/absent
 * - enter summing after last round (or early consensus / late)
 * - on dueAt without summary → closed + options
 */
export function advanceDiscussion(
  discussion: Discussion,
  now: number,
  nameOf?: (seatId: string) => string,
): ProtocolResult<AdvanceDiscussionResult> {
  if (discussion.stage === 'closed') {
    return {
      ok: true,
      value: {
        discussion: cloneDiscussion(discussion),
        wakeSeatIds: [],
        enteredSumming: false,
        closed: true,
      },
    };
  }

  const next = cloneDiscussion(discussion);
  let wakeSeatIds: string[] = [];
  let enteredSumming = false;
  let closed = false;

  if (next.stage === 'summing') {
    // Summarizer still pending — timeout closes with options.
    if (now >= next.dueAt) {
      closeWithOptions(next, now, nameOf);
      closed = true;
    }
    return {
      ok: true,
      value: { discussion: next, wakeSeatIds, enteredSumming, closed },
    };
  }

  // discussing
  markAbsent(next, now);
  const turns = currentRoundTurns(next);
  if (turns.some((t) => !t.text && !t.absent)) {
    // Still waiting on someone (and not yet late enough to mark absent).
    return {
      ok: true,
      value: { discussion: next, wakeSeatIds, enteredSumming, closed },
    };
  }

  const late = now >= summingStartsAt(next);
  const texts = turns.flatMap((t) => (t.text ? [t.text] : []));

  if (
    !late
    && next.round < next.rounds
    && texts.length
    && !(next.round > 1 && nothingToAdd(texts))
  ) {
    wakeSeatIds = openNextRound(next);
    return {
      ok: true,
      value: { discussion: next, wakeSeatIds, enteredSumming, closed },
    };
  }

  if (now >= next.dueAt || !next.turns.some((t) => t.text)) {
    closeWithOptions(next, now, nameOf);
    closed = true;
    return {
      ok: true,
      value: { discussion: next, wakeSeatIds, enteredSumming, closed },
    };
  }

  wakeSeatIds = enterSumming(next);
  enteredSumming = true;
  return {
    ok: true,
    value: { discussion: next, wakeSeatIds, enteredSumming, closed },
  };
}

/**
 * Only the summarizer may submit a conclusion while stage === summing.
 */
export function submitDiscussionSummary(
  discussion: Discussion,
  summarizerSeatId: string,
  text: string,
  now: number,
  nameOf?: (seatId: string) => string,
): ProtocolResult<Discussion> {
  if (discussion.stage === 'closed') {
    return fail('discussion_closed', `discussion ${discussion.id} is closed`);
  }
  if (discussion.stage !== 'summing') {
    return fail('bad_state', `discussion ${discussion.id} is ${discussion.stage}; summary only in summing`);
  }
  if (summarizerSeatId !== discussion.summarizerSeatId) {
    return fail(
      'discussion_not_summarizer',
      `only summarizer ${discussion.summarizerSeatId} may submit the conclusion`,
    );
  }
  const trimmed = text.trim();
  if (!trimmed) return fail('invalid', 'summary text is required');

  const next = cloneDiscussion(discussion);
  const turn = next.turns.find((t) => t.round === 0 && t.seatId === summarizerSeatId);
  if (turn) turn.text = trimmed.slice(0, TURN_CHARS);

  next.conclusion = readConclusion(trimmed, summarizerSeatId, now, fallbackOptions(next, nameOf));
  next.stage = 'closed';
  return { ok: true, value: next };
}

/**
 * Host (or discussion starter) picks a final conclusion when stage closed with options.
 */
export function decideDiscussionOption(
  discussion: Discussion,
  actorSeatId: string,
  text: string,
  now: number,
  opts?: { hostSeatIds?: readonly string[]; isHost?: boolean },
): ProtocolResult<Discussion> {
  if (!discussion.conclusion || discussion.conclusion.kind !== 'options') {
    return fail('bad_state', `discussion ${discussion.id} has no options to decide`);
  }
  const isHost =
    opts?.isHost === true
    || (opts?.hostSeatIds?.includes(actorSeatId) ?? false)
    || discussion.createdBySeatId === actorSeatId;
  if (!isHost) {
    return fail('discussion_not_host', `only the group host (or starter) may pick an option`);
  }
  const decided = text.trim().slice(0, 2000);
  if (!decided) return fail('invalid', 'decision text is required');

  const next = cloneDiscussion(discussion);
  next.stage = 'closed';
  next.conclusion = {
    ...next.conclusion!,
    kind: 'conclusion',
    text: decided,
    by: actorSeatId,
    at: now,
  };
  return { ok: true, value: next };
}

export function discussionCreatesBoardTask(): false {
  return false;
}
