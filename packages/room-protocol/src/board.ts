import type {
  ProtocolResult,
  Task,
  TaskBoard,
  TaskEvidence,
  TaskInbox,
  TaskState,
} from './types.js';

const OPEN_OWNER_STATES = new Set<TaskState>(['todo', 'in_progress', 'rejected', 'blocked']);

function sameName(a?: string, b?: string): boolean {
  return Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
}

function fail(
  code:
    | 'owner_equals_verifier'
    | 'evidence_incomplete'
    | 'self_verify'
    | 'not_verifier'
    | 'bad_state'
    | 'not_owner',
  message: string,
): ProtocolResult<never> {
  return { ok: false, error: { code, message } };
}

export function assertCreateTask(input: {
  owner?: string;
  verifier?: string;
}): ProtocolResult<{ owner?: string; verifier?: string }> {
  if (input.owner && input.verifier && sameName(input.owner, input.verifier)) {
    return fail(
      'owner_equals_verifier',
      `Task verifier (${input.verifier}) must be different from the owner (${input.owner}) — a producer cannot verify their own delivery.`,
    );
  }
  return { ok: true, value: { owner: input.owner, verifier: input.verifier } };
}

/**
 * Artifact half always required; check half = runOutput+exitCode OR checks.
 */
export function assertEvidenceComplete(
  evidence: Partial<TaskEvidence> | null | undefined,
): ProtocolResult<TaskEvidence> {
  if (!evidence) {
    return fail('evidence_incomplete', 'evidence is missing');
  }
  if (!evidence.fileListing?.trim()) {
    return fail('evidence_incomplete', 'fileListing is empty');
  }
  if (!evidence.fileExcerpt?.trim()) {
    return fail('evidence_incomplete', 'fileExcerpt is empty');
  }
  const hasOutput = Boolean(evidence.runOutput?.trim());
  const hasCode = typeof evidence.exitCode === 'number' && Number.isFinite(evidence.exitCode);
  if (hasOutput !== hasCode) {
    return fail(
      'evidence_incomplete',
      hasOutput
        ? 'runOutput was given without a numeric exitCode'
        : 'exitCode was given without runOutput',
    );
  }
  if (!hasOutput && !evidence.checks?.trim()) {
    return fail(
      'evidence_incomplete',
      'no proof of checking: give runOutput + exitCode for work with a run, or checks for work without one',
    );
  }
  return {
    ok: true,
    value: {
      fileListing: evidence.fileListing,
      fileExcerpt: evidence.fileExcerpt,
      ...(evidence.runOutput ? { runOutput: evidence.runOutput } : {}),
      ...(typeof evidence.exitCode === 'number' ? { exitCode: evidence.exitCode } : {}),
      ...(evidence.checks ? { checks: evidence.checks } : {}),
    },
  };
}

export function assertCanSubmit(
  task: Pick<Task, 'id' | 'state' | 'owner'>,
  submitterName: string,
): ProtocolResult<{ allowed: true }> {
  if (task.state === 'done' || task.state === 'cancelled') {
    return fail('bad_state', `Task ${task.id} is ${task.state}; cannot submit`);
  }
  if (task.state === 'todo') {
    return fail('bad_state', `Task ${task.id} is todo; claim before submit`);
  }
  if (task.owner && !sameName(task.owner, submitterName)) {
    return fail('not_owner', `Task ${task.id} is owned by ${task.owner}`);
  }
  return { ok: true, value: { allowed: true } };
}

export function assertCanVerify(
  task: Pick<Task, 'id' | 'state' | 'owner' | 'verifier'>,
  verifierName: string,
): ProtocolResult<{ allowed: true }> {
  if (task.state !== 'awaiting_review') {
    return fail(
      'bad_state',
      `Task ${task.id} is '${task.state}', not 'awaiting_review' — nothing to verify`,
    );
  }
  if (task.owner && sameName(task.owner, verifierName)) {
    return fail('self_verify', `Owner ${task.owner} cannot verify their own task ${task.id}`);
  }
  if (task.verifier && !sameName(task.verifier, verifierName)) {
    return fail('not_verifier', `Only designated verifier ${task.verifier} may rule on ${task.id}`);
  }
  return { ok: true, value: { allowed: true } };
}

export function assertCanClaimState(
  task: Pick<Task, 'id' | 'state' | 'owner' | 'verifier'>,
  claimerName: string,
): ProtocolResult<{ allowed: true }> {
  if (task.state === 'done' || task.state === 'rejected' || task.state === 'cancelled') {
    return fail('bad_state', `Task ${task.id} is ${task.state}; reopen before claiming`);
  }
  if (task.state === 'awaiting_review') {
    return fail('bad_state', `Task ${task.id} is awaiting_review — verifier must rule first`);
  }
  if (task.state === 'in_progress' && task.owner && !sameName(task.owner, claimerName)) {
    return fail('bad_state', `Task ${task.id} is in_progress under ${task.owner}`);
  }
  if (task.verifier && sameName(task.verifier, claimerName) && !sameName(task.owner, claimerName)) {
    // Designated verifier claiming creates owner==verifier deadlock unless already owner.
    return fail(
      'owner_equals_verifier',
      `Designated verifier ${task.verifier} cannot claim ${task.id}`,
    );
  }
  return { ok: true, value: { allowed: true } };
}

export function transitionClaim(
  task: Task,
  claimerName: string,
  now = Date.now(),
): ProtocolResult<Task> {
  const gate = assertCanClaimState(task, claimerName);
  if (!gate.ok) return gate;
  return {
    ok: true,
    value: {
      ...task,
      owner: claimerName,
      state: 'in_progress',
      updatedAt: now,
    },
  };
}

export function transitionSubmit(
  task: Task,
  submitterName: string,
  evidence: Partial<TaskEvidence>,
  now = Date.now(),
): ProtocolResult<Task> {
  const can = assertCanSubmit(task, submitterName);
  if (!can.ok) return can;
  const ev = assertEvidenceComplete(evidence);
  if (!ev.ok) return ev;
  return {
    ok: true,
    value: {
      ...task,
      owner: task.owner ?? submitterName,
      state: 'awaiting_review',
      evidence: { ...ev.value, submittedBy: submitterName, at: now },
      updatedAt: now,
    },
  };
}

export function transitionVerify(
  task: Task,
  verifierName: string,
  verdict: 'done' | 'rejected',
  note?: string,
  now = Date.now(),
): ProtocolResult<Task> {
  const can = assertCanVerify(task, verifierName);
  if (!can.ok) return can;
  return {
    ok: true,
    value: {
      ...task,
      state: verdict === 'done' ? 'done' : 'rejected',
      verdict: { verdict, note, by: verifierName, at: now },
      updatedAt: now,
    },
  };
}

export function taskInboxFor(
  board: Pick<TaskBoard, 'tasks'> | null | undefined,
  name: string,
  opts: { addressed?: boolean } = {},
): TaskInbox {
  const empty: TaskInbox = { toVerify: [], toDo: [], current: [], queued: [], hint: '' };
  if (!name.trim()) return empty;
  if (!board?.tasks?.length) {
    return opts.addressed
      ? {
          ...empty,
          hint: 'BOARD: nothing on the board is yours. If work was asked of you, open a task with create then claim.',
        }
      : empty;
  }

  const toVerify: string[] = [];
  const current: string[] = [];
  const queued: string[] = [];
  for (const task of board.tasks) {
    if (task.state === 'awaiting_review' && sameName(task.verifier, name)) {
      toVerify.push(task.id);
    } else if (OPEN_OWNER_STATES.has(task.state) && sameName(task.owner, name)) {
      if (task.state === 'todo') queued.push(task.id);
      else current.push(task.id);
    }
  }
  const toDo = [...current, ...queued];
  if (!toVerify.length && !toDo.length) {
    return opts.addressed
      ? { ...empty, hint: 'BOARD: nothing on the board is yours.' }
      : empty;
  }
  const parts: string[] = [];
  if (toVerify.length) {
    parts.push(`${toVerify.join(', ')} awaiting YOUR verdict`);
  }
  if (current.length) {
    parts.push(`CURRENT WORK: ${current.join(', ')}`);
  }
  if (queued.length) {
    parts.push(`queued: ${queued.join(', ')}`);
  }
  return { toVerify, toDo, current, queued, hint: `BOARD: ${parts.join('. ')}` };
}
