/**
 * Acceptance tests for refactor plan §9.3 scenarios owned by room-protocol:
 * #1–5, #9, nested-discussion ban (#16 protocol half), plus evidence/self-verify/plan-start gates.
 */
import { describe, expect, it } from 'vitest';
import {
  assertCanStartDiscussion,
  assertCanSubmit,
  assertCreateTask,
  assertDeliverClaim,
  assertDiscussionTurnPolicy,
  assertEvidenceComplete,
  classifyGroupAction,
  DEFAULT_WAKE_RULES,
  filterAddressedMessages,
  nextActionFor,
  taskInboxFor,
  transitionClaim,
  transitionSubmit,
  transitionVerify,
  whoWakes,
  type Group,
  type Message,
  type Seat,
  type Task,
} from './index.js';

const alice: Seat = { id: 's-alice', displayName: 'Alice', kind: 'human', client: 'web' };
const lead: Seat = {
  id: 's-lead',
  displayName: 'LeadBot',
  kind: 'agent',
  client: 'cc',
  isLead: true,
};
const coder: Seat = { id: 's-coder', displayName: 'Coder', kind: 'agent', client: 'cc' };
const reviewer: Seat = {
  id: 's-reviewer',
  displayName: 'Reviewer',
  kind: 'agent',
  client: 'cc',
};

function group(partial: Partial<Group> & Pick<Group, 'mode' | 'seats'>): Group {
  return {
    id: 'g1',
    tenantId: 't1',
    kind: 'project',
    leadSeatId: partial.seats.find((s) => s.isLead)?.id,
    ...partial,
  };
}

function msg(partial: Partial<Message> & Pick<Message, 'text'>): Message {
  return {
    id: 'm1',
    groupId: 'g1',
    kind: 'chat',
    authorIsHuman: true,
    ...partial,
  };
}

function task(partial: Partial<Task> & Pick<Task, 'id' | 'title' | 'state' | 'createdBy'>): Task {
  const now = 1;
  return { createdAt: now, updatedAt: now, ...partial };
}

describe('§9.3 #1 no Lead → undirected human message wakes nobody', () => {
  it('wakes nobody and message remains queryable as input', () => {
    const g = group({ mode: 'open', seats: [alice, coder, reviewer], leadSeatId: undefined });
    const message = msg({ text: 'anyone free to look at the logs?' });
    const woken = whoWakes({ type: 'message', message }, g).filter((d) => d.wake);
    expect(woken).toEqual([]);
    expect(message.text).toContain('logs');
  });
});

describe('§9.3 #2 Lead present → only Lead wakes on undirected human chat', () => {
  it('wakes Lead only; Lead may create tasks (assign action)', () => {
    const g = group({ mode: 'open', seats: [alice, lead, coder], leadSeatId: lead.id });
    const message = msg({ text: 'please take this over' });
    const woken = whoWakes({ type: 'message', message }, g).filter((d) => d.wake);
    expect(woken.map((w) => w.seatId)).toEqual([lead.id]);
    expect(woken[0]?.reason).toBe('lead_undirected');
    const action = classifyGroupAction({ createTask: true, kind: 'assign' });
    expect(action.createsTask).toBe(true);
    expect(action.action).toBe('assign');
  });

  it('agent undirected chat wakes nobody (no lead_undirected)', () => {
    const worker: Seat = {
      id: 's-worker',
      displayName: 'Worker',
      kind: 'agent',
      client: 'cc',
    };
    const g = group({ mode: 'open', seats: [alice, lead, worker], leadSeatId: lead.id });
    const message = msg({
      text: 'I finished my part, waiting.',
      kind: 'chat',
      authorSeatId: worker.id,
      authorIsHuman: false,
    });
    const woken = whoWakes({ type: 'message', message }, g).filter((d) => d.wake);
    expect(woken).toEqual([]);
  });
});

describe('§9.3 #3 @ask wakes only the mentioned seat and creates no task', () => {
  it('ask classification + mention wake', () => {
    const g = group({ mode: 'open', seats: [alice, lead, coder, reviewer], leadSeatId: lead.id });
    const message = msg({
      text: '@Coder what does this error mean?',
      kind: 'ask',
      mentions: [coder.id],
    });
    const action = classifyGroupAction({
      kind: 'ask',
      mentions: [coder.id],
      text: message.text,
    });
    expect(action.action).toBe('ask');
    expect(action.createsTask).toBe(false);

    const woken = whoWakes({ type: 'message', message }, g).filter((d) => d.wake);
    expect(woken.map((w) => w.seatId)).toEqual([coder.id]);
  });
});

describe('§9.3 #4 assign: owner≠verifier; empty evidence submit rejected; verify closes', () => {
  it('rejects owner==verifier on create', () => {
    const bad = assertCreateTask({ owner: 'Coder', verifier: 'coder' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe('owner_equals_verifier');
  });

  it('rejects submit without evidence', () => {
    const t = task({
      id: 'T-01',
      title: 'ship',
      state: 'in_progress',
      owner: 'Coder',
      verifier: 'Reviewer',
      createdBy: 'LeadBot',
    });
    const missing = transitionSubmit(t, 'Coder', {});
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('evidence_incomplete');

    const half = assertEvidenceComplete({
      fileListing: 'a.ts',
      fileExcerpt: 'export {}',
    });
    expect(half.ok).toBe(false);
  });

  it('rejects non-owner submit in any state; todo requires claim first', () => {
    const todo = task({
      id: 'T-01',
      title: 'ship',
      state: 'todo',
      owner: 'Alice',
      verifier: 'Reviewer',
      createdBy: 'LeadBot',
    });
    const malloryOnTodo = assertCanSubmit(todo, 'Mallory');
    expect(malloryOnTodo.ok).toBe(false);
    if (!malloryOnTodo.ok) expect(malloryOnTodo.error.code).toBe('bad_state');

    const ownerOnTodo = assertCanSubmit(todo, 'Alice');
    expect(ownerOnTodo.ok).toBe(false);
    if (!ownerOnTodo.ok) expect(ownerOnTodo.error.code).toBe('bad_state');

    const stolen = transitionSubmit(todo, 'Mallory', {
      fileListing: 'a.ts',
      fileExcerpt: 'ok',
      checks: 'dod',
    });
    expect(stolen.ok).toBe(false);
    if (!stolen.ok) expect(stolen.error.code).toBe('bad_state');
  });

  it('rejects self-verify and accepts peer verify → done', () => {
    const submitted = task({
      id: 'T-01',
      title: 'ship',
      state: 'awaiting_review',
      owner: 'Coder',
      verifier: 'Reviewer',
      createdBy: 'LeadBot',
      evidence: {
        fileListing: 'a.ts',
        fileExcerpt: 'ok',
        checks: 'dod met',
      },
    });
    const self = transitionVerify(submitted, 'Coder', 'done');
    expect(self.ok).toBe(false);
    if (!self.ok) expect(self.error.code).toBe('self_verify');

    const ok = transitionVerify(submitted, 'Reviewer', 'done', 'looks good');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.state).toBe('done');
  });
});

describe('§9.3 #5 deliver: claim before plan-start is rejected', () => {
  it('blocks implementation claim until plan-start', () => {
    const t = task({
      id: 'T-02',
      title: 'implement',
      state: 'todo',
      owner: 'Coder',
      verifier: 'Reviewer',
      createdBy: 'LeadBot',
      requiresPlanStart: true,
    });
    const blocked = assertDeliverClaim(t, 'Coder', { mode: 'deliver', planStarted: false });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe('plan_not_started');

    const next = nextActionFor({
      inbox: taskInboxFor({ tasks: [t] }, 'Coder'),
      mode: 'deliver',
      planStarted: false,
    });
    expect(next.kind).toBe('wait_plan_start');

    const allowed = assertDeliverClaim(t, 'Coder', { mode: 'deliver', planStarted: true });
    expect(allowed.ok).toBe(true);
    const claimed = transitionClaim(t, 'Coder');
    expect(claimed.ok).toBe(true);
  });
});

describe('§9.3 #9 wakeOn addressed: neighbor chatter silent; @/task/turn wakes', () => {
  it('holds undirected chatter and wakes on mention/task/turn', () => {
    const g = group({ mode: 'open', seats: [alice, lead, coder, reviewer], leadSeatId: lead.id });
    const chatter = msg({
      id: 'm-chat',
      text: 'nice weather',
      authorSeatId: alice.id,
      authorIsHuman: true,
    });
    const mention = msg({
      id: 'm-at',
      text: '@Coder please review',
      kind: 'ask',
      mentions: [coder.id],
    });
    const { early, held } = filterAddressedMessages(
      [chatter, mention],
      coder,
      g,
      'addressed',
    );
    expect(held.map((m) => m.id)).toContain('m-chat');
    expect(early.map((m) => m.id)).toContain('m-at');

    // Neighbor undirected must not wake Coder (Lead may still wake — not Coder).
    const coderWake = whoWakes({ type: 'message', message: chatter }, g).find(
      (d) => d.seatId === coder.id,
    );
    expect(coderWake?.wake).toBe(false);

    expect(whoWakes({ type: 'task', seatIds: [coder.id] }, g).find((d) => d.seatId === coder.id)?.wake).toBe(
      true,
    );
    expect(whoWakes({ type: 'turn', seatId: coder.id }, g).find((d) => d.seatId === coder.id)?.wake).toBe(
      true,
    );
  });

  it('default everyMessages is 0 (quiet)', () => {
    expect(DEFAULT_WAKE_RULES.everyMessages).toBe(0);
    expect(DEFAULT_WAKE_RULES.mentions).toBe(true);
    expect(DEFAULT_WAKE_RULES.tasks).toBe(true);
    expect(DEFAULT_WAKE_RULES.turns).toBe(true);
  });
});

describe('nested discussion ban (§9.2 / §9.3 #16 protocol)', () => {
  it('rejects topic-start while participating in an open discussion', () => {
    const nested = assertCanStartDiscussion({
      starterSeatId: coder.id,
      participantSeatIds: [coder.id, reviewer.id],
      openDiscussions: [
        {
          id: 'd1',
          stage: 'discussing',
          participantSeatIds: [coder.id, lead.id],
        },
      ],
    });
    expect(nested.ok).toBe(false);
    if (!nested.ok) expect(nested.error.code).toBe('nested_discussion');
  });

  it('rejects file edit and nested start on discussion turns', () => {
    expect(
      assertDiscussionTurnPolicy({ inDiscussion: true, attemptsFileEdit: true }).ok,
    ).toBe(false);
    expect(
      assertDiscussionTurnPolicy({ inDiscussion: true, attemptsStartDiscussion: true }).ok,
    ).toBe(false);
    expect(assertDiscussionTurnPolicy({ inDiscussion: true }).ok).toBe(true);
  });

  it('discuss action does not create a board task', () => {
    const action = classifyGroupAction({ startDiscussion: true });
    expect(action.action).toBe('discuss');
    expect(action.createsTask).toBe(false);
  });
});

describe('taskInbox + nextAction wiring', () => {
  it('lists verify before do', () => {
    const board = {
      tasks: [
        task({
          id: 'T-10',
          title: 'a',
          state: 'todo',
          owner: 'Coder',
          verifier: 'Reviewer',
          createdBy: 'LeadBot',
        }),
        task({
          id: 'T-11',
          title: 'b',
          state: 'awaiting_review',
          owner: 'LeadBot',
          verifier: 'Coder',
          createdBy: 'LeadBot',
          evidence: { fileListing: 'x', fileExcerpt: 'y', checks: 'z' },
        }),
      ],
    };
    const inbox = taskInboxFor(board, 'Coder');
    expect(inbox.toVerify).toEqual(['T-11']);
    expect(inbox.queued).toEqual(['T-10']);
    const next = nextActionFor({ inbox, mode: 'open' });
    expect(next.kind).toBe('verify');
    expect(next.taskId).toBe('T-11');
  });
});
