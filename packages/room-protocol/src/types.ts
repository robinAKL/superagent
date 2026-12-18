/** Shared protocol types for SuperAgent group collaboration (plan §5 / §9). */

export type GroupKind = 'project' | 'topic' | 'direct';
export type GroupMode = 'open' | 'sequential' | 'deliver';
export type GroupVisibility = 'private' | 'tenant';
export type SeatKind = 'human' | 'agent';
export type ClientKind = 'web' | 'cc' | 'link';
export type WakeOn = 'any' | 'addressed';

export type MessageKind =
  | 'chat'
  | 'system'
  | 'status'
  | 'ask'
  | 'assign'
  | 'discuss'
  | 'plan'
  | 'decision';

export type MessageTag =
  | 'DECISION'
  | 'TODO'
  | 'STATUS'
  | 'RESULT'
  | 'PLAN'
  | 'BLOCKER';

export type TaskState =
  | 'todo'
  | 'in_progress'
  | 'awaiting_review'
  | 'blocked'
  | 'done'
  | 'rejected'
  | 'cancelled';

export type DiscussionStage = 'discussing' | 'summing' | 'closed';

export type DiscussionConclusionKind = 'conclusion' | 'options';

export type GroupActionKind = 'ask' | 'assign' | 'discuss' | 'plain';

export interface WakeRules {
  /** @seat / reply-to this seat */
  mentions: boolean;
  /** owner / verifier / recovery / lease events */
  tasks: boolean;
  /** sequential/deliver turn for this seat */
  turns: boolean;
  /** Lead + undirected human message (Lead only by default) */
  leadUndirected: boolean;
  /** discussion round for this seat */
  discussion: boolean;
  /** wake every N ordinary messages; 0 = never */
  everyMessages: number;
  /** system event cards unless named */
  systemEvents: boolean;
}

export interface Seat {
  id: string;
  displayName: string;
  kind: SeatKind;
  client?: ClientKind;
  /** Agent adapter / device binding — opaque to protocol. */
  ownerUserId?: string;
  deviceId?: string;
  isLead?: boolean;
  wakeRules?: Partial<WakeRules>;
}

export interface Group {
  id: string;
  tenantId: string;
  kind: GroupKind;
  mode: GroupMode;
  leadSeatId?: string;
  visibility?: GroupVisibility;
  /** deliver mode: host/Lead has issued plan-start for implementation claims */
  planStarted?: boolean;
  seats: Seat[];
}

export interface MessageRef {
  id: string;
  authorSeatId?: string;
}

export interface Message {
  id: string;
  groupId: string;
  kind: MessageKind;
  text: string;
  authorSeatId?: string;
  authorIsHuman?: boolean;
  mentions?: string[];
  replyTo?: MessageRef;
  tags?: MessageTag[];
  clientMessageId?: string;
  /** Explicit routing target (turn assignment, timeout, host_directed). */
  targetSeatId?: string;
  targetDisplayName?: string;
  createdAt?: number;
}

export interface TaskEvidence {
  fileListing: string;
  fileExcerpt: string;
  runOutput?: string;
  exitCode?: number;
  checks?: string;
  submittedBy?: string;
  submittedClient?: ClientKind;
  at?: number;
}

export interface TaskVerdict {
  verdict: 'done' | 'rejected';
  note?: string;
  by: string;
  byClient?: ClientKind;
  at: number;
}

export interface Task {
  id: string;
  title: string;
  owner?: string;
  ownerSeatId?: string;
  verifier?: string;
  verifierSeatId?: string;
  dod?: string;
  state: TaskState;
  evidence?: TaskEvidence;
  verdict?: TaskVerdict;
  /** Implementation work gated by deliver plan-start when true (default true). */
  requiresPlanStart?: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface TaskBoard {
  groupId: string;
  tasks: Task[];
  version?: number;
}

/** One participant's speech (or absence) in a discussion round. Round 0 = summarizer turn. */
export interface DiscussionTurn {
  round: number;
  seatId: string;
  text: string | null;
  absent?: boolean;
}

export interface DiscussionConclusion {
  kind: DiscussionConclusionKind;
  text: string;
  options: string[];
  /** Summarizer seatId, host seatId, or 'system' on timeout fallback. */
  by: string;
  at: number;
}

/**
 * §9.2 discussion thread — not a board task.
 * Stages: discussing → summing → closed (or closed with options awaiting host pick).
 */
export interface Discussion {
  id: string;
  groupId: string;
  question: string;
  participantSeatIds: string[];
  summarizerSeatId: string;
  rounds: number;
  /** Current discuss round (1..rounds); 0 while summing. */
  round: number;
  stage: DiscussionStage;
  createdAt: number;
  dueAt: number;
  turns: DiscussionTurn[];
  conclusion: DiscussionConclusion | null;
  createdBySeatId?: string;
  parentDiscussionId?: string;
}

export interface ProtocolError {
  code:
    | 'owner_equals_verifier'
    | 'evidence_incomplete'
    | 'self_verify'
    | 'not_verifier'
    | 'bad_state'
    | 'plan_not_started'
    | 'nested_discussion'
    | 'discussion_file_edit'
    | 'discussion_nested_start'
    | 'discussion_not_participant'
    | 'discussion_not_summarizer'
    | 'discussion_not_host'
    | 'discussion_closed'
    | 'discussion_not_your_turn'
    | 'not_owner'
    | 'invalid';
  message: string;
}

export type ProtocolResult<T = void> =
  | { ok: true; value: T }
  | { ok: false; error: ProtocolError };

export interface NextAction {
  required: boolean;
  kind:
    | 'listen'
    | 'speak'
    | 'claim'
    | 'submit'
    | 'verify'
    | 'wait_plan_start'
    | 'discussion_turn'
    | 'none';
  taskId?: string;
  discussionId?: string;
  instruction: string;
  wakeOn?: WakeOn;
}

export interface TaskInbox {
  toVerify: string[];
  toDo: string[];
  current: string[];
  queued: string[];
  hint: string;
}

export interface WakeDecision {
  seatId: string;
  displayName: string;
  reason:
    | 'mention'
    | 'reply_to'
    | 'task'
    | 'turn'
    | 'lead_undirected'
    | 'discussion'
    | 'every_messages'
    | 'target'
    | 'none';
  wake: boolean;
}

export interface ClassifyActionInput {
  kind?: MessageKind | GroupActionKind;
  text?: string;
  mentions?: string[];
  createTask?: boolean;
  startDiscussion?: boolean;
}

export interface ClassifyActionResult {
  action: GroupActionKind;
  createsTask: boolean;
  wakes: 'mentioned' | 'owner_verifier' | 'discussion_participants' | 'none' | 'lead_if_undirected';
}
