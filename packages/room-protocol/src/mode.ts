import type {
  Group,
  GroupMode,
  NextAction,
  ProtocolResult,
  Task,
  TaskInbox,
  WakeOn,
} from './types.js';
import { assertCanClaimState } from './board.js';

export function isDeliverMode(mode: GroupMode): boolean {
  return mode === 'deliver';
}

export function isSequentialMode(mode: GroupMode): boolean {
  return mode === 'sequential' || mode === 'deliver';
}

/**
 * §9.2 / §9.3 #5 — in deliver mode, implementation claims require plan-start.
 * Planning tasks may set requiresPlanStart: false.
 */
export function assertDeliverClaim(
  task: Pick<Task, 'id' | 'state' | 'owner' | 'verifier' | 'requiresPlanStart' | 'title'>,
  claimerName: string,
  group: Pick<Group, 'mode' | 'planStarted'>,
): ProtocolResult<{ allowed: true }> {
  const stateGate = assertCanClaimState(task, claimerName);
  if (!stateGate.ok) return stateGate;

  const needsPlan = task.requiresPlanStart !== false;
  if (group.mode === 'deliver' && needsPlan && !group.planStarted) {
    return {
      ok: false,
      error: {
        code: 'plan_not_started',
        message: `Task ${task.id} cannot be claimed until plan-start in deliver mode`,
      },
    };
  }
  return { ok: true, value: { allowed: true } };
}

export function nextActionFor(input: {
  inbox: TaskInbox;
  mode: GroupMode;
  planStarted?: boolean;
  wakeOn?: WakeOn;
  discussionTurnId?: string;
  speakerSeatId?: string;
  mySeatId?: string;
}): NextAction {
  const wakeOn = input.wakeOn ?? 'addressed';

  if (input.discussionTurnId) {
    return {
      required: true,
      kind: 'discussion_turn',
      discussionId: input.discussionTurnId,
      instruction: `Speak your discussion turn for ${input.discussionTurnId}; do not edit files or start nested discussions.`,
      wakeOn,
    };
  }

  if (input.inbox.toVerify.length) {
    const id = input.inbox.toVerify[0]!;
    return {
      required: true,
      kind: 'verify',
      taskId: id,
      instruction: `Re-check evidence for ${id}, then verify with verdict + note.`,
      wakeOn,
    };
  }

  if (input.inbox.current.length) {
    const id = input.inbox.current[0]!;
    return {
      required: true,
      kind: 'submit',
      taskId: id,
      instruction: `Continue ${id}; submit with evidence when done-when passes.`,
      wakeOn,
    };
  }

  if (input.inbox.queued.length) {
    const id = input.inbox.queued[0]!;
    if (input.mode === 'deliver' && !input.planStarted) {
      return {
        required: true,
        kind: 'wait_plan_start',
        taskId: id,
        instruction: `Deliver mode: wait for plan-start before claiming ${id}.`,
        wakeOn,
      };
    }
    return {
      required: true,
      kind: 'claim',
      taskId: id,
      instruction: `Claim ${id} and begin work.`,
      wakeOn,
    };
  }

  if (
    input.speakerSeatId
    && input.mySeatId
    && input.speakerSeatId === input.mySeatId
    && isSequentialMode(input.mode)
  ) {
    return {
      required: true,
      kind: 'speak',
      instruction: 'It is your turn — speak, then listen.',
      wakeOn,
    };
  }

  return {
    required: false,
    kind: 'listen',
    instruction: 'Hold room_listen; wakeOn addressed keeps ordinary chatter quiet.',
    wakeOn,
  };
}
