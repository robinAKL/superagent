/**
 * Scheduled work asked for in conversation: "每天下午 2 点做 X" said in a group to Super Agent, or to a digital
 * employee (which asks through its room tool). The calendar module (schedules/) does it; the room and the workers
 * only pass the request on, through these hooks, so neither depends on the calendar.
 */
export type ScheduleOp = 'create' | 'update' | 'pause' | 'resume' | 'remove' | 'run' | 'list';
export const SCHEDULE_OPS: readonly ScheduleOp[] = ['create', 'update', 'pause', 'resume', 'remove', 'run', 'list'];

export interface ScheduleAsk {
  op: ScheduleOp;
  /** The schedule's name (create), or its new name (update). */
  title?: string;
  /** What the employee does each time. */
  work?: string;
  /** What must be true for one run to count as done. */
  doneWhen?: string;
  /** { freq, time, weekdays, monthDay, month, timezone }, as schedules/rule.ts reads it. */
  rule?: unknown;
  employeeId?: string;
  /** The work is for the whole group: Super Agent divides it among the group's employees at each time. */
  group?: boolean;
  /** Which existing schedule is meant: its name (or id). */
  target?: string;
}

export interface ScheduleAskContext {
  tenantId: string;
  roomId: string;
  /** The person who asked, in their own words: their rights decide what may be done. */
  person: { userId: string; roles: readonly string[] };
  ask: ScheduleAsk;
  /** The IANA time zone of the person who asked (their browser's): the times they say are in it. */
  timezone?: string;
  /** Set when a digital employee asks: it schedules and changes only its own work. */
  selfEmployeeId?: string;
}

export interface RoomScheduleLine { title: string; when: string; status: string; employee: string }

export const roomScheduling: {
  handle: ((context: ScheduleAskContext) => Promise<{ ok: boolean; text: string }>) | null;
  list: ((tenantId: string, roomId: string) => Promise<RoomScheduleLine[]>) | null;
} = { handle: null, list: null };

const WHOLE_GROUP_WORDS = new Set(['group', 'all', 'everyone', 'team', '整个群', '全群', '所有人', '大家', '全员']);

/** A schedule request from untrusted input (the model, an employee's tool call), or null when it names no operation. */
export function readScheduleAsk(value: Record<string, unknown>): ScheduleAsk | null {
  const op = typeof value.op === 'string' && (SCHEDULE_OPS as readonly string[]).includes(value.op) ? value.op as ScheduleOp : null;
  if (!op) return null;
  const text = (item: unknown, max: number) => (typeof item === 'string' && item.trim() ? item.trim().slice(0, max) : undefined);
  let rule: unknown = value.rule ?? value.when;
  // Written as text by a model ("{\"freq\":\"daily\",...}"): read it as the object it is.
  if (typeof rule === 'string') { try { rule = JSON.parse(rule); } catch { rule = undefined; } }
  if (rule === undefined && typeof value.freq === 'string') rule = { freq: value.freq, time: value.time, weekdays: value.weekdays, monthDay: value.monthDay, month: value.month, timezone: value.timezone };
  const title = text(value.title, 120);
  const work = text(value.work ?? value.task, 4000);
  const doneWhen = text(value.doneWhen ?? value.done_when, 300);
  const named = text(value.employeeId ?? value.employee, 200);
  const group = value.group === true || (named !== undefined && WHOLE_GROUP_WORDS.has(named.toLowerCase().replace(/^@/, '')));
  const employeeId = group ? undefined : named;
  const target = text(value.target ?? value.schedule, 200);
  return {
    op,
    ...(title ? { title } : {}), ...(work ? { work } : {}), ...(doneWhen ? { doneWhen } : {}),
    ...(rule && typeof rule === 'object' ? { rule } : {}), ...(employeeId ? { employeeId } : {}), ...(group ? { group: true } : {}), ...(target ? { target } : {}),
  };
}
