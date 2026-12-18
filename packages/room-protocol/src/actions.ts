import type {
  ClassifyActionInput,
  ClassifyActionResult,
  Discussion,
  GroupActionKind,
  ProtocolResult,
  Seat,
} from './types.js';

/**
 * §9.2 — three explicit group actions; default chat does not create tasks.
 */
export function classifyGroupAction(input: ClassifyActionInput): ClassifyActionResult {
  if (input.startDiscussion || input.kind === 'discuss') {
    return {
      action: 'discuss',
      createsTask: false,
      wakes: 'discussion_participants',
    };
  }
  if (input.createTask || input.kind === 'assign') {
    return {
      action: 'assign',
      createsTask: true,
      wakes: 'owner_verifier',
    };
  }
  if (input.kind === 'ask' || (input.mentions && input.mentions.length > 0)) {
    return {
      action: 'ask',
      createsTask: false,
      wakes: 'mentioned',
    };
  }
  // Explicit @ask phrasing without structured kind still counts as ask when mentions present —
  // already handled. Bare text = plain (may still wake Lead via wake rules).
  return {
    action: 'plain',
    createsTask: false,
    wakes: 'lead_if_undirected',
  };
}

export function isAskAction(action: GroupActionKind): boolean {
  return action === 'ask';
}

export function isAssignAction(action: GroupActionKind): boolean {
  return action === 'assign';
}

export function isDiscussAction(action: GroupActionKind): boolean {
  return action === 'discuss';
}

const DISCUSSION_MAX_PARTICIPANTS = 6;

/**
 * §9.3 #16 / §9.2 — no nested discussions; participants cannot topic-start while in one.
 */
export function assertCanStartDiscussion(input: {
  starterSeatId: string;
  participantSeatIds: string[];
  openDiscussions: readonly Pick<Discussion, 'id' | 'stage' | 'participantSeatIds'>[];
  activeDiscussionIdForStarter?: string;
}): ProtocolResult<{ allowed: true }> {
  if (input.participantSeatIds.length === 0) {
    return { ok: false, error: { code: 'invalid', message: 'discussion needs at least one participant' } };
  }
  if (input.participantSeatIds.length > DISCUSSION_MAX_PARTICIPANTS) {
    return {
      ok: false,
      error: {
        code: 'invalid',
        message: `discussion participants must be ≤ ${DISCUSSION_MAX_PARTICIPANTS}`,
      },
    };
  }
  if (input.activeDiscussionIdForStarter) {
    return {
      ok: false,
      error: {
        code: 'nested_discussion',
        message: `seat is already in discussion ${input.activeDiscussionIdForStarter}; nested topic-start is forbidden`,
      },
    };
  }
  const open = input.openDiscussions.filter((d) => d.stage !== 'closed');
  const nestedIn = open.find((d) => d.participantSeatIds.includes(input.starterSeatId));
  if (nestedIn) {
    return {
      ok: false,
      error: {
        code: 'nested_discussion',
        message: `cannot start a nested discussion while participating in ${nestedIn.id}`,
      },
    };
  }
  return { ok: true, value: { allowed: true } };
}

/**
 * Discussion turns: speak only — no file edits, no nested discussion starts.
 */
export function assertDiscussionTurnPolicy(input: {
  inDiscussion: boolean;
  attemptsFileEdit?: boolean;
  attemptsStartDiscussion?: boolean;
}): ProtocolResult<{ allowed: true }> {
  if (!input.inDiscussion) return { ok: true, value: { allowed: true } };
  if (input.attemptsStartDiscussion) {
    return {
      ok: false,
      error: {
        code: 'discussion_nested_start',
        message: 'discussion participants cannot start another discussion',
      },
    };
  }
  if (input.attemptsFileEdit) {
    return {
      ok: false,
      error: {
        code: 'discussion_file_edit',
        message: 'discussion turns are speak-only; file edits are forbidden',
      },
    };
  }
  return { ok: true, value: { allowed: true } };
}

export function discussionWakeSeatIds(
  discussion: Pick<Discussion, 'participantSeatIds' | 'summarizerSeatId' | 'stage' | 'round'>,
): string[] {
  if (discussion.stage === 'summing') return [discussion.summarizerSeatId];
  if (discussion.stage === 'closed') return [];
  return [...new Set(discussion.participantSeatIds)];
}

export function seatByName(seats: readonly Seat[], name: string): Seat | undefined {
  const key = name.trim().toLowerCase();
  return seats.find((s) => s.displayName.trim().toLowerCase() === key || s.id === name);
}
