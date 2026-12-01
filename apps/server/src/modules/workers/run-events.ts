import { isLinkAgent, type LinkAgent } from '@superagent/shared';

/**
 * What Link tells admins about each run on a computer and each error of its own (apps/link/run-log.mjs): run ids,
 * codes, times and short reasons. Never a prompt, task text, result, file content or token: anything else in an
 * event is dropped here, and a reason is cut to RUN_REASON_LIMIT characters.
 */
export const RUN_EVENTS_KEEP = 50;
/** What the admin page shows per computer. */
export const RUN_EVENTS_SHOWN = 20;
export const RUN_EVENTS_BATCH = 50;
export const RUN_REASON_LIMIT = 500;

export const RUN_OUTCOMES = ['result', 'failure', 'auth', 'cancelled', 'refused'] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** A task update Super Agent did not take. status 0: Link could not reach it. */
export interface RejectedUpdate {
  call: 'progress' | 'report';
  status: number;
  code: string;
}

export interface LinkRunEvent {
  kind: 'run';
  runId: string;
  projectId: string | null;
  agent: LinkAgent | null;
  startedAt: number | null;
  endedAt: number | null;
  outcome: RunOutcome;
  reason: string | null;
  exitCode: number | null;
  stoppedAfterAnswer?: true;
  /** Whether Super Agent took the run's last word (its result, failure or sign-in notice); null when not known. */
  reported: boolean | null;
  rejected: RejectedUpdate[];
  linkVersion: string | null;
}

export interface LinkErrorEvent {
  kind: 'error';
  at: number;
  runId: string | null;
  status: number;
  code: string | null;
  reason: string;
  linkVersion: string | null;
}

export type RunEvent = LinkRunEvent | LinkErrorEvent;

/** One stored event, as the admin page reads it: newest first. */
export interface RunEventRecord {
  id: number;
  workerId: string;
  receivedAt: number;
  event: RunEvent;
}

const RUN_ID = /^[A-Za-z0-9_.:-]{1,160}(~r\d{1,6})?$/;
const CODE = /^[A-Za-z0-9_]{1,64}$/;
const VERSION = /^\d+\.\d+\.\d+[\w.+-]{0,16}$/;
const SECRET = /\b(sk-[\w-]{8,}|saw_[\w-]{8,}|eyJ[\w.-]{20,}|gh[pousr]_[\w]{20,}|Bearer\s+[\w.~+/=-]{8,})/g;

const time = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 8.64e15 ? Math.round(value) : null;
const runId = (value: unknown): string | null => typeof value === 'string' && RUN_ID.test(value) ? value : null;
const version = (value: unknown): string | null => typeof value === 'string' && VERSION.test(value) ? value : null;
const status = (value: unknown): number => Number.isInteger(value) && (value as number) >= 0 && (value as number) < 1000 ? value as number : 0;

export function cleanReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const line = value.replace(/\s+/g, ' ').trim().replace(SECRET, '[redacted]');
  return line ? line.slice(0, RUN_REASON_LIMIT) : null;
}

export function cleanRejected(value: unknown): RejectedUpdate[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).flatMap((entry: unknown) => {
    const raw = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    if (raw.call !== 'progress' && raw.call !== 'report') return [];
    const code = typeof raw.code === 'string' && CODE.test(raw.code) ? raw.code : 'unknown';
    return [{ call: raw.call, status: status(raw.status), code }];
  });
}

/** An event as Link sent it, reduced to what may be kept; null when it is not one. */
export function cleanRunEvent(value: unknown): RunEvent | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind === 'error') {
    return {
      kind: 'error', at: time(raw.at) ?? 0, runId: runId(raw.runId), status: status(raw.status),
      code: typeof raw.code === 'string' && CODE.test(raw.code) ? raw.code : null,
      reason: cleanReason(raw.reason) ?? 'unknown', linkVersion: version(raw.linkVersion),
    };
  }
  if (raw.kind !== 'run') return null;
  const id = runId(raw.runId);
  if (!id || !RUN_OUTCOMES.includes(raw.outcome as RunOutcome)) return null;
  return {
    kind: 'run', runId: id,
    projectId: typeof raw.projectId === 'string' && raw.projectId.length <= 128 ? raw.projectId : null,
    agent: isLinkAgent(raw.agent) ? raw.agent : null,
    startedAt: time(raw.startedAt), endedAt: time(raw.endedAt),
    outcome: raw.outcome as RunOutcome, reason: cleanReason(raw.reason),
    exitCode: Number.isInteger(raw.exitCode) && Math.abs(raw.exitCode as number) < 2 ** 32 ? raw.exitCode as number : null,
    ...(raw.stoppedAfterAnswer === true ? { stoppedAfterAnswer: true as const } : {}),
    reported: typeof raw.reported === 'boolean' ? raw.reported : null,
    rejected: cleanRejected(raw.rejected), linkVersion: version(raw.linkVersion),
  };
}

/** A refusal that means Super Agent did not take what the computer had for the task (not a network hiccup). */
export function refusalOf(event: RunEvent): RejectedUpdate | null {
  if (event.kind !== 'run') return null;
  const refused = event.rejected.filter((item) => item.status === 404 || item.status === 409);
  return refused.at(-1) ?? null;
}

export interface RunEventStore {
  add(tenantId: string, workerId: string, events: RunEvent[], at: number): Promise<void>;
  /** Newest first. */
  recent(tenantId: string, workerId: string, limit: number): Promise<RunEventRecord[]>;
}

export class MemoryRunEventStore implements RunEventStore {
  private readonly rows: Array<RunEventRecord & { tenantId: string }> = [];
  private next = 1;

  async add(tenantId: string, workerId: string, events: RunEvent[], at: number): Promise<void> {
    for (const event of events) this.rows.push({ id: this.next++, tenantId, workerId, receivedAt: at, event: structuredClone(event) });
    const mine = this.rows.filter((row) => row.workerId === workerId);
    for (const old of mine.slice(0, Math.max(0, mine.length - RUN_EVENTS_KEEP))) this.rows.splice(this.rows.indexOf(old), 1);
  }

  async recent(tenantId: string, workerId: string, limit: number): Promise<RunEventRecord[]> {
    return this.rows.filter((row) => row.tenantId === tenantId && row.workerId === workerId).slice(-limit).reverse()
      .map(({ id, workerId: worker, receivedAt, event }) => ({ id, workerId: worker, receivedAt, event: structuredClone(event) }));
  }
}
