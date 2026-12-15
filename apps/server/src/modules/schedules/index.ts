import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { runAsTenant } from '../../tenancy.js';
import type { UserContext } from '@superagent/shared';
import { flushRoom, planGroupWork, roomState } from '../room/index.js';
import { DEFAULT_ROOM_ID, taskCode } from '../room/room.js';
import { roomScheduling, type ScheduleAskContext } from '../room/scheduling.js';
import { formatInTimeZone, pad } from '../sop/zoned-time.js';
import { queueRoomDispatch, resolveRoomDispatch } from '../workers/index.js';
import { takeOverHooks } from '../workers/own-employee.js';
import { DEFAULT_TIMEZONE, describeRule, nextOccurrences, parseRule, validZone, type Occurrence, type ScheduleRule } from './rule.js';
import { MemoryScheduleStore, ScheduleError, ScheduleService, WHOLE_GROUP, isManager, type EmployeeInfo, type Schedule, type ScheduleStore, type SuggestedSchedule } from './schedules.js';

/** The command room Super Agent posts scheduled starts in (the web app's single room). */
export const SCHEDULE_ROOM_ID = DEFAULT_ROOM_ID;

export const schedulesState = { current: new ScheduleService(new MemoryScheduleStore()) };

takeOverHooks.set('schedules', async (tenantId, from, to) => ({ schedules: await schedulesState.current.reassignEmployee(tenantId, from, to) }));
export function bindScheduleStore(store: ScheduleStore, now?: () => number): void {
  schedulesState.current = new ScheduleService(store, now);
}

/** Filled at start-up where the knowledge service exists: the schedules analysis found, for this person. */
export const schedulesHooks: { suggestions: ((user: UserContext) => Promise<SuggestedSchedule[]>) | null } = { suggestions: null };

const SYSTEM = { userId: 'super-agent', roles: ['owner' as const], projectScopes: [] as string[] };

function employeesFor(user: Pick<UserContext, 'userId' | 'roles' | 'projectScopes'>): EmployeeInfo[] {
  return roomState.current.roster({ userId: user.userId, roles: user.roles, projectScopes: user.projectScopes })
    .map((employee) => ({ id: employee.id, name: employee.name, ownerUserId: employee.ownerUserId ?? null, status: employee.status }));
}

/**
 * Starts one scheduled run: Super Agent posts it in the command room and hands the workflow to the employee as a
 * task, sent to the employee's computer like any assignment. The task is followed up like every other one.
 */
export function startScheduledRun(schedule: Schedule, occurrence: Occurrence) {
  // The calendar timer covers every company; each run happens inside the schedule's own company.
  return runAsTenant(schedule.tenantId, () => startInTenant(schedule, occurrence));
}

async function startInTenant(schedule: Schedule, occurrence: Occurrence) {
  const room = roomState.current;
  // A group's schedule runs in that group while it is open; otherwise in the company room.
  const roomId = schedule.roomId && room.isOpenRoom(schedule.roomId) ? schedule.roomId : SCHEDULE_ROOM_ID;
  const roster = room.roster(SYSTEM, roomId);
  const whole = schedule.group === true;
  const employee = whole ? null : roster.find((item) => item.id === schedule.employeeId)
    ?? room.roster(SYSTEM).find((item) => item.id === schedule.employeeId) ?? null;
  if (!whole && !employee) return { taskId: null, note: '负责的数字员工已不存在，请重新指派。', status: 'no_employee' as const };
  if (whole && schedule.roomId && roomId !== schedule.roomId) return { taskId: null, note: '这个群已经不在了，请把这项定时工作指派给一位数字员工。', status: 'no_employee' as const };
  // "Run now" is a person's click, not a calendar time: said as such, with no internal stamp.
  const now = occurrence.stamp.startsWith('now-');
  // What the earlier runs left: one still open is not doubled (a computer that was off for days would otherwise get
  // every missed day at once), and the last finished one tells the employee where to go on from. A run of the whole
  // group is every task made from its one message.
  const recent = now ? [] : (await schedulesState.current.recentRuns(schedule)).map((run) => {
    const first = room.taskById(run.taskId!);
    const tasks = !first || first.tenantId !== schedule.tenantId ? []
      : whole ? room.listTasks(SYSTEM, first.roomId).filter((item) => item.messageId === first.messageId) : [first];
    return { run, tasks };
  }).filter((item) => item.tasks.length);
  const open = recent.flatMap((item) => item.tasks).find((task) => ['assigned', 'running', 'waiting'].includes(task.status));
  if (open) {
    room.announce({
      roomId: open.roomId, tenantId: schedule.tenantId, taskIds: [open.id], clientMessageId: `schedule-held:${schedule.id}:${occurrence.stamp}`,
      body: `「${schedule.title}」到点了，但上一次的 ${taskCode(open)} 还没做完，这次不另开任务；它做完后下一次照常运行。`,
    });
    await flushRoom();
    return { taskId: null, note: `上一次的 ${taskCode(open)} 还没做完，这次没有另开任务。`, status: 'skipped' as const };
  }
  const last = recent.find((item) => item.tasks.some((task) => task.evidence?.fields.body));
  const results = last ? last.tasks.filter((task) => task.evidence?.fields.body).map((task) => whole
    ? `@${roster.find((item) => item.id === task.employeeId)?.name ?? '数字员工'}：${task.evidence!.fields.body!.slice(0, 700)}`
    : task.evidence!.fields.body!).join('\n').slice(0, 1500) : '';
  const brief = last
    ? `这是定时任务「${schedule.title}」的又一次运行。上一次（${last.run.stamp.replace('T', ' ')}）的结果如下；这次在它的基础上接着做，不要重复上一次已经做过的内容：\n${results}`
    : '';
  const heading = now ? `立即运行业务流程「${schedule.title}」` : `按日历执行业务流程「${schedule.title}」（${occurrence.stamp.replace('T', ' ')}）`;
  if (!employee) {
    // The whole group: Super Agent divides this run among the group's employees, as it does with a person's request.
    // One employee in the group simply gets it.
    const able = roster.filter((item) => item.status !== 'paused');
    const plan = able.length === 1 ? { employeeId: able[0]!.id, work: `${heading}：\n${schedule.work}`.slice(0, 4000) }
      : able.length > 1 ? await planGroupWork(schedule.tenantId, roomId, { title: schedule.title, work: schedule.work, doneWhen: schedule.doneWhen, last: results }) : null;
    if (!plan) {
      const note = able.length ? '这次没能把它分给群里的数字员工。' : '群里没有可以派活的数字员工。';
      room.announce({
        roomId, tenantId: schedule.tenantId, clientMessageId: `schedule-unplanned:${schedule.id}:${occurrence.stamp}`,
        body: `「${schedule.title}」到点了，但${note}说“现在跑一次「${schedule.title}」”可以再试，或把它改成交给某一位数字员工。`,
      });
      await flushRoom();
      return { taskId: null, note, status: 'no_employee' as const };
    }
    const brought = <T extends { brief?: string; doneWhen?: string }>(piece: T): T => ({
      ...piece,
      ...([piece.brief, brief].some(Boolean) ? { brief: [piece.brief, brief].filter(Boolean).join('\n\n').slice(0, 2000) } : {}),
      ...(piece.doneWhen ?? schedule.doneWhen ? { doneWhen: piece.doneWhen ?? schedule.doneWhen } : {}),
    });
    const posted = room.post({
      roomId, tenantId: schedule.tenantId, authorUserId: SYSTEM.userId, authorRoles: SYSTEM.roles, systemWork: true,
      body: now ? `立即运行「${schedule.title}」，由群里的数字员工分工完成。` : `按日历启动「${schedule.title}」（${describeRule(schedule.rule)}），由群里的数字员工分工完成。`,
      clientMessageId: `schedule:${schedule.id}:${occurrence.stamp}`,
      understood: 'team' in plan ? { team: plan.team.map(brought) } : brought(plan),
    });
    const tasks = posted.tasks ?? (posted.task ? [posted.task] : []);
    for (const task of tasks) {
      // A piece that waits for another starts by itself when that one is finished.
      const mine = task.after ? undefined : roster.find((item) => item.id === task.employeeId);
      const target = mine && mine.status !== 'paused' ? await resolveRoomDispatch(task, null) : undefined;
      if (target) task.projectId = target.projectId;
      await flushRoom();
      if (target) await queueRoomDispatch(task, target);
    }
    if (!tasks.length) await flushRoom();
    return { taskId: tasks[0]?.id ?? null, note: tasks.length ? '' : (posted.reply?.body ?? '').slice(0, 300) };
  }
  const posted = room.post({
    roomId: roster.some((item) => item.id === employee.id) ? roomId : SCHEDULE_ROOM_ID, tenantId: schedule.tenantId, authorUserId: SYSTEM.userId, authorRoles: SYSTEM.roles, systemWork: true,
    body: now
      ? `立即运行「${schedule.title}」，交给 @${employee.name}。`
      : `按日历启动「${schedule.title}」（${describeRule(schedule.rule)}），交给 @${employee.name}。`,
    clientMessageId: `schedule:${schedule.id}:${occurrence.stamp}`,
    understood: {
      employeeId: employee.id,
      work: `${heading}：\n${schedule.work}`.slice(0, 4000),
      ...(brief ? { brief } : {}),
      ...(schedule.doneWhen ? { doneWhen: schedule.doneWhen } : {}),
    },
  });
  const task = posted.task;
  if (task) {
    const target = employee.status !== 'paused' ? await resolveRoomDispatch(task, null) : undefined;
    if (target) task.projectId = target.projectId;
    await flushRoom();
    if (target) await queueRoomDispatch(task, target);
  } else {
    await flushRoom();
  }
  return { taskId: task?.id ?? null, note: task ? '' : (posted.reply?.body ?? '').slice(0, 300) };
}

const zoneNote = (rule: ScheduleRule) => `${describeRule(rule)}（${rule.timezone} 时间）`;
function nextText(rule: ScheduleRule): string {
  const next = nextOccurrences(rule, Date.now(), 1)[0];
  if (!next) return '';
  const at = formatInTimeZone(next.at, rule.timezone);
  return `下一次：${at.month} 月 ${at.day} 日 ${pad(at.hour)}:${pad(at.minute)}。`;
}

/** The schedules that run in one group (the company room has those that name no group). */
async function roomRows(tenantId: string, roomId: string): Promise<Schedule[]> {
  return (await schedulesState.current.listFor(tenantId))
    .filter((row) => row.status !== 'dismissed' && row.status !== 'suggested' && (row.roomId ?? DEFAULT_ROOM_ID) === roomId);
}

/**
 * Scheduled work asked for in conversation (see room/scheduling.ts). Tenant owners and admins, whoever started the
 * group or the one-to-one chat, and the person who answers for the employee may schedule its work; an employee that
 * asks does so for the person who spoke to it, and only for itself. The answer is said in the conversation as it is.
 */
export async function handleRoomSchedule(context: ScheduleAskContext): Promise<{ ok: boolean; text: string }> {
  const room = roomState.current;
  const service = schedulesState.current;
  const { ask, person, tenantId } = context;
  const roomId = context.roomId || DEFAULT_ROOM_ID;
  if (!room.isOpenRoom(roomId)) return { ok: false, text: '这个群已经不在了，不能在这里建定时任务。' };
  const employees: EmployeeInfo[] = room.roster(SYSTEM, roomId)
    .map((employee) => ({ id: employee.id, name: employee.name, ownerUserId: employee.ownerUserId ?? null, status: employee.status }));
  const nameOf = (id: string | null) => employees.find((item) => item.id === id)?.name ?? '数字员工';
  const manages = isManager({ tenantId, userId: person.userId, roles: person.roles })
    || (roomId !== DEFAULT_ROOM_ID && room.roomInfo(roomId)?.createdByUserId === person.userId);
  const mayFor = (employeeId: string | null) => manages || employees.some((item) => item.id === employeeId && item.ownerUserId === person.userId);
  const refused = (employeeId: string | null) => ({ ok: false, text: employeeId
    ? `只有管理员、这个群的创建者，或 @${nameOf(employeeId)} 的负责人，才能安排它的定时任务。`
    : '只有管理员或这个群的创建者，才能安排交给整个群的定时任务。' });
  const who = (row: Pick<Schedule, 'employeeId' | 'group'>) => (row.group ? '整个群（到点由我分工）' : `@${nameOf(row.employeeId)}`);
  // The checks above are the permission; the calendar then acts for that person.
  const actor = { tenantId, userId: person.userId, roles: ['owner'] as const };
  const all = await roomRows(tenantId, roomId);
  const rows = context.selfEmployeeId ? all.filter((row) => row.employeeId === context.selfEmployeeId) : all;
  const line = (row: Schedule) => `「${row.title}」${zoneNote(row.rule)}，${who(row)}${row.status === 'paused' ? '（已暂停）' : ''}`;
  const listed = rows.length ? rows.map((row) => `- ${line(row)}`).join('\n') : '';

  try {
    if (ask.op === 'list') return { ok: true, text: listed ? `这里的定时任务：\n${listed}` : '这里还没有定时任务。' };

    if (ask.op === 'create') {
      const whole = !context.selfEmployeeId && ask.group === true;
      const employeeId = whole ? null : context.selfEmployeeId ?? ask.employeeId ?? (employees.length === 1 ? employees[0]!.id : undefined);
      if (!whole && (!employeeId || !employees.some((item) => item.id === employeeId))) return { ok: false, text: '要交给哪位数字员工来做？请 @ 它再说一次。' };
      // "每天早上 8 点" is 8 in the morning where the person is, unless they named another place.
      const rule = parseRule(ask.rule, validZone(context.timezone) ? context.timezone : DEFAULT_TIMEZONE);
      if (!rule) return { ok: false, text: '我没看懂时间。请说清楚，例如「每天 14:00」「每周一、三 9:00」「每月 1 日 10:00」。' };
      const work = ask.work ?? ask.title ?? '';
      const title = (ask.title ?? work).replace(/\s+/g, ' ').slice(0, 60);
      if (!title) return { ok: false, text: '每次要做什么？请说一句具体的事。' };
      if (!mayFor(employeeId ?? null)) return refused(employeeId ?? null);
      const assignee = whole ? WHOLE_GROUP : employeeId!;
      // Asked twice (or said again with a new time): the same schedule is changed, not doubled.
      const same = all.find((row) => row.title === title && (whole ? row.group === true : row.employeeId === employeeId));
      if (same) {
        await service.act(actor, employees, same.id, 'update', { rule, work, ...(ask.doneWhen ? { doneWhen: ask.doneWhen } : {}) });
        const updated = await service.act(actor, employees, same.id, 'resume', {});
        return { ok: true, text: `「${updated.title}」已经有了，已按这次说的更新：${zoneNote(updated.rule)}，交给 ${who(updated)}。${nextText(updated.rule)}` };
      }
      const row = await service.create(actor, employees, { title, work, rule, employeeId: assignee, ...(ask.doneWhen ? { doneWhen: ask.doneWhen } : {}) },
        { roomId: roomId === DEFAULT_ROOM_ID ? '' : roomId, manages: true });
      return { ok: true, text: `定时任务建好了：「${row.title}」${zoneNote(row.rule)}，交给 ${who(row)}。${nextText(row.rule)}${whole ? '到点我会在这里把这一次分给群里的数字员工，有先后的自动接力。' : '到点我会在这里开任务并交给它。'}要改时间、暂停、删除或现在先跑一次，直接说就行。` };
    }

    const key = (ask.target ?? ask.title ?? '').trim();
    let found = key ? rows.filter((row) => row.id === key || row.title === key) : rows;
    if (key && !found.length) found = rows.filter((row) => row.title.includes(key) || key.includes(row.title));
    if (!found.length) return { ok: false, text: listed ? `没有找到「${key}」这个定时任务。这里有：\n${listed}` : '这里还没有定时任务。' };
    if (found.length > 1) return { ok: false, text: `这里有几个定时任务，请说是哪一个：\n${found.map((row) => `- ${line(row)}`).join('\n')}` };
    const row = found[0]!;
    if (!mayFor(row.employeeId)) return refused(row.employeeId);

    if (ask.op === 'pause') {
      await service.act(actor, employees, row.id, 'pause', {});
      return { ok: true, text: `已暂停「${row.title}」，到点不会再运行。说“恢复「${row.title}」”就接着跑。` };
    }
    if (ask.op === 'resume') {
      const next = await service.act(actor, employees, row.id, 'resume', {});
      return { ok: true, text: `已恢复「${next.title}」：${zoneNote(next.rule)}。${nextText(next.rule)}` };
    }
    if (ask.op === 'remove') {
      await service.act(actor, employees, row.id, 'dismiss', {});
      return { ok: true, text: `已删除定时任务「${row.title}」。` };
    }
    if (ask.op === 'run') {
      if (!row.employeeId && !row.group) return { ok: false, text: `「${row.title}」还没有指定数字员工。` };
      const at = new Date();
      const started = await startScheduledRun(row, { stamp: `now-${at.toISOString().slice(0, 16)}`, at: at.getTime() });
      return started.taskId ? { ok: true, text: `已让 ${who(row)} 现在跑一次「${row.title}」。` } : { ok: false, text: started.note || `「${row.title}」这次没能启动。` };
    }
    // update: a new time, new wording of the work, another employee, a new name.
    const employeeId = context.selfEmployeeId ? undefined : ask.group ? WHOLE_GROUP : ask.employeeId;
    if (employeeId && !mayFor(employeeId === WHOLE_GROUP ? null : employeeId)) return refused(employeeId === WHOLE_GROUP ? null : employeeId);
    // A new time is said in the person's own zone, as when the schedule was made ("改成新西兰时间每天 8:00" from
    // Auckland names no other place); with no zone known, the schedule keeps its own.
    const rule = ask.rule === undefined ? undefined : parseRule(ask.rule, validZone(context.timezone) ? context.timezone : row.rule.timezone);
    if (ask.rule !== undefined && !rule) return { ok: false, text: '我没看懂新的时间。请说清楚，例如「改到每天 15:30」。' };
    const next = await service.act(actor, employees, row.id, 'update', {
      ...(rule ? { rule } : {}), ...(ask.work ? { work: ask.work } : {}), ...(ask.doneWhen ? { doneWhen: ask.doneWhen } : {}),
      ...(employeeId ? { employeeId } : {}), ...(ask.target && ask.title && ask.title !== row.title ? { title: ask.title } : {}),
    });
    return { ok: true, text: `已更新「${next.title}」：${zoneNote(next.rule)}，交给 ${who(next)}${next.status === 'paused' ? '（现在是暂停的）' : ''}。${next.status === 'active' ? nextText(next.rule) : ''}` };
  } catch (error) {
    if (error instanceof ScheduleError) return { ok: false, text: error.message };
    throw error;
  }
}

roomScheduling.handle = handleRoomSchedule;
roomScheduling.list = async (tenantId, roomId) => {
  const employees = roomState.current.roster(SYSTEM, roomId || DEFAULT_ROOM_ID);
  return (await roomRows(tenantId, roomId || DEFAULT_ROOM_ID)).map((row) => ({
    title: row.title, when: zoneNote(row.rule), status: row.status, employee: row.group ? 'group (you divide each run among the employees)' : employees.find((item) => item.id === row.employeeId)?.name ?? '',
  }));
};

/** Super Agent checks the calendar every minute (unref: never keeps the process alive). */
export function startScheduleTimer(everyMs = 60_000): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void schedulesState.current.due(startScheduledRun)
      .catch((error: unknown) => console.warn(`schedule timer failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { running = false; });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof ScheduleError) return reply.code(error.status).send({ error: error.code, message: error.message });
  throw error;
}

const DAY = 86_400_000;

/** /api/v1/schedules: the workflow calendar, by employee, filtered by what each role may see. */
export const schedulesModule: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { from?: string; to?: string } }>('/', async (req, reply) => {
    const user = req.user!;
    const from = req.query.from ? Date.parse(req.query.from) : Date.now() - 7 * DAY;
    const to = req.query.to ? Date.parse(req.query.to) : from + 42 * DAY;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 62 * DAY) return reply.code(400).send({ error: 'invalid_range' });
    const manager = isManager(user);
    if (manager && schedulesHooks.suggestions) {
      try { await schedulesState.current.sync(user.tenantId, await schedulesHooks.suggestions(user)); }
      catch (error) { console.warn(`schedule suggestions failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
    const employees = employeesFor(user);
    // A group's schedule (set up in its conversation, often for the whole group) is on the calendar of everyone in it.
    const viewer = { userId: user.userId, roles: user.roles, projectScopes: user.projectScopes };
    const schedules = await schedulesState.current.calendar(user, employees, from, to, (roomId) => roomState.current.isOpenRoom(roomId) && roomState.current.canSee(roomId, viewer));
    const visibleEmployees = manager ? employees : employees.filter((item) => item.ownerUserId === user.userId);
    return {
      canManage: manager,
      employees: visibleEmployees.map(({ id, name, status }) => ({ id, name, status })),
      schedules,
    };
  });

  /**
   * A new schedule, company-wide or for one group (body.roomId). In a group, whoever manages the group may add one,
   * for one of the group's own digital employees; its runs go to that group's conversation and board.
   */
  app.post('/', async (req, reply) => {
    const user = req.user!;
    const input = (req.body ?? {}) as Record<string, unknown>;
    const roomId = typeof input.roomId === 'string' && input.roomId && input.roomId !== DEFAULT_ROOM_ID ? input.roomId : null;
    try {
      if (roomId) {
        const room = roomState.current;
        const viewer = { userId: user.userId, roles: user.roles, projectScopes: user.projectScopes };
        if (!room.isOpenRoom(roomId) || !room.canSee(roomId, viewer)) return reply.code(404).send({ error: 'room_not_found' });
        const employees = room.roomEmployees(roomId).map((employee) => ({ id: employee.id, name: employee.name, ownerUserId: employee.ownerUserId ?? null, status: employee.status }));
        const row = await schedulesState.current.create(user, employees, input, { roomId, manages: room.canManageRoom(roomId, viewer) });
        return { schedule: schedulesState.current.view(row, employees) };
      }
      const row = await schedulesState.current.create(user, employeesFor(user), input);
      return { schedule: schedulesState.current.view(row, employeesFor(user)) };
    } catch (error) { return fail(reply, error); }
  });

  /** A group's schedules, for anyone who can see the group (its timeline shows them). */
  app.get<{ Params: { roomId: string } }>('/room/:roomId', async (req, reply) => {
    const user = req.user!;
    const room = roomState.current;
    const viewer = { userId: user.userId, roles: user.roles, projectScopes: user.projectScopes };
    if (!room.canSee(req.params.roomId, viewer)) return reply.code(404).send({ error: 'room_not_found' });
    const employees = room.roomEmployees(req.params.roomId).map((employee) => ({ id: employee.id, name: employee.name, ownerUserId: employee.ownerUserId ?? null, status: employee.status }));
    return {
      schedules: await schedulesState.current.inRoom(user.tenantId, req.params.roomId, DEFAULT_ROOM_ID, employees),
      canManage: isManager(user) || room.canManageRoom(req.params.roomId, viewer),
      employees: employees.map(({ id, name, status }) => ({ id, name, status })),
    };
  });

  app.post<{ Params: { id: string; action: string } }>('/:id/:action', async (req, reply) => {
    try {
      const user = req.user!;
      const viewer = { userId: user.userId, roles: user.roles, projectScopes: user.projectScopes };
      const room = roomState.current;
      const row = (await schedulesState.current.listFor(user.tenantId)).find((item) => item.id === req.params.id);
      // A group's schedule is changed with the group's employees; any other with the person's own.
      const employees = row?.roomId && room.canSee(row.roomId, viewer)
        ? room.roomEmployees(row.roomId).map((employee) => ({ id: employee.id, name: employee.name, ownerUserId: employee.ownerUserId ?? null, status: employee.status }))
        : employeesFor(user);
      const updated = await schedulesState.current.act(user, employees, req.params.id, req.params.action, (req.body ?? {}) as Record<string, unknown>,
        (roomId) => room.canManageRoom(roomId, viewer));
      return { schedule: schedulesState.current.view(updated, employees) };
    } catch (error) { return fail(reply, error); }
  });

  /** "立即运行": starts one run now, outside the calendar's own times. Managers only. */
  app.post<{ Params: { id: string } }>('/:id/run-now', async (req, reply) => {
    const user = req.user!;
    if (!isManager(user)) return reply.code(403).send({ error: 'forbidden' });
    const row = (await schedulesState.current.listFor(user.tenantId)).find((item) => item.id === req.params.id && item.status !== 'dismissed');
    if (!row) return reply.code(404).send({ error: 'not_found' });
    if (!row.employeeId && !row.group) return reply.code(400).send({ error: 'needs_employee', message: '请先选择由哪位数字员工来做。' });
    const now = new Date();
    const stamp = `now-${now.toISOString().slice(0, 16)}`;
    return startScheduledRun(row, { stamp, at: now.getTime() });
  });
};
