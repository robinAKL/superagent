import Fastify from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import { setFallbackTenant } from '../../tenancy.js';
import { readDecision, type Decision, type RoomBrainInput } from '../room/brain.js';
import { bindRoomBrain, bindRoomStore, createCommandRoom, roomModule, roomState } from '../room/index.js';
import type { EmployeeRef } from '../room/room.js';
import { registerWorker, resetWorkers, workerLinkModule, workersState } from '../workers/index.js';
import { bindScheduleStore, schedulesModule, schedulesState, startScheduledRun } from './index.js';
import { MemoryScheduleStore } from './schedules.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
setFallbackTenant(tenantId);
const owner = { userId: 'owner', roles: ['owner' as const], projectScopes: [] };
const ops: EmployeeRef = { id: 'emp-ops', name: 'operations', ownerUserId: 'user-a', status: 'active' };
const dev: EmployeeRef = { id: 'emp-dev', name: 'developer', ownerUserId: 'user-b', status: 'active' };
let now = Date.parse('2026-12-09T13:00:00+13:00');
let user: { userId: string; roles: Array<'owner' | 'employee'>; projectScopes: string[] } = owner;

beforeEach(() => {
  now = Date.parse('2026-12-09T13:00:00+13:00');
  user = owner;
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  roomState.current = createCommandRoom(() => [ops, dev]);
  bindScheduleStore(new MemoryScheduleStore(), () => now);
});

type LinkEvent = { seq: number; kind: string; payload: { roomTaskId: string; prompt?: string } };

async function setup(decide: (input: RoomBrainInput) => Decision | null) {
  const started = Date.now();
  workersState.now = () => started;
  const links = new Map<string, { token: string; cursor: number }>();
  for (const employee of [ops, dev]) {
    const link = await registerWorker(workersState.registry, {
      tenantId, name: employee.name, kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId: 'p-' + employee.id, employeeId: employee.id }] },
    }, started);
    await workersState.registry.heartbeat(link.worker.id, started, {});
    links.set(employee.id, { token: link.token, cursor: 0 });
  }
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, ...user }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  await app.register(schedulesModule, { prefix: '/schedules' });
  const read: RoomBrainInput[] = [];
  bindRoomBrain({ understand: async (input) => { read.push(input); return decide(input); } });
  let n = 0;
  const messages = () => roomState.current.eventsAfter('room-1', 0, owner);
  const say = async (body: string, headers: Record<string, string> = {}) => {
    const sent = (await app.inject({ method: 'POST', url: '/room/messages', headers, payload: { roomId: 'room-1', body, clientMessageId: `c${++n}` } })).json();
    for (let i = 0; sent.awaiting && i < 100 && !messages().some((m) => m.clientMessageId === `reply:${sent.message.id}`) && roomState.current.listTasks(owner).every((task) => task.messageId !== sent.message.id); i += 1) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
    return messages().filter((m) => m.authorUserId === 'super-agent').at(-1)?.body ?? '';
  };
  const poll = async (employee: EmployeeRef): Promise<LinkEvent[]> => {
    const link = links.get(employee.id)!;
    const events: LinkEvent[] = (await app.inject({ method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + link.token }, payload: { waitMs: 0, since: link.cursor } })).json().events;
    link.cursor = Math.max(link.cursor, ...events.map((event) => event.seq));
    return events.filter((event) => event.kind === 'wake');
  };
  const link = (employee: EmployeeRef, url: string, payload: unknown) => app.inject({
    method: 'POST', url: '/link/' + url, headers: { authorization: 'Bearer ' + links.get(employee.id)!.token }, payload: payload as Record<string, unknown>,
  });
  return { app, say, poll, link, read, messages };
}

const DAILY = { action: 'schedule', op: 'create', title: '每日 Shorts', employeeId: 'operations', work: '制作一支新的 Shorts，上传到 YouTube Studio 并排期公开', doneWhen: '视频已排期，链接发到群里', rule: { freq: 'daily', time: '14:00' } };

it('the model\'s "schedule" is read as a calendar request, with the employee by name and the rule as given', () => {
  const roster = [ops, dev];
  expect(readDecision(JSON.stringify(DAILY), roster)).toEqual({ schedule: {
    op: 'create', title: '每日 Shorts', employeeId: 'emp-ops', work: DAILY.work, doneWhen: DAILY.doneWhen, rule: { freq: 'daily', time: '14:00' },
  } });
  expect(readDecision('{"action":"schedule","op":"pause","target":"每日 Shorts"}', roster)).toEqual({ schedule: { op: 'pause', target: '每日 Shorts' } });
  // An operation the calendar does not have is not a decision.
  expect(readDecision('{"action":"schedule","op":"explode"}', roster)).toBeNull();
});

it('"每天下午 2 点…" said in the group becomes a schedule; said again it is changed, not doubled; then paused, resumed and removed by a sentence', async () => {
  let next: Decision | null = readDecision(JSON.stringify(DAILY), [ops, dev]);
  const { say, read } = await setup(() => next);
  const made = await say('以后每天下午 2 点自动做一支 Shorts 并排期');
  expect(made).toContain('定时任务建好了：「每日 Shorts」每天 14:00（Pacific/Auckland 时间），交给 @operations。');
  let rows = await schedulesState.current.listFor(tenantId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: 'active', employeeId: 'emp-ops', doneWhen: DAILY.doneWhen, rule: { freq: 'daily', hour: 14, minute: 0, timezone: 'Pacific/Auckland' }, updatedBy: 'owner' });
  // Nothing went on the board: a schedule is not a task.
  expect(roomState.current.listTasks(owner)).toHaveLength(0);

  next = readDecision(JSON.stringify({ ...DAILY, rule: { freq: 'daily', time: '15:30' } }), [ops, dev]);
  expect(await say('改成每天下午 3 点半')).toContain('已经有了，已按这次说的更新：每天 15:30');
  // Super Agent was told what is already scheduled here.
  expect(read.at(-1)!.schedules).toEqual([{ title: '每日 Shorts', when: '每天 14:00（Pacific/Auckland 时间）', status: 'active', employee: 'operations' }]);
  rows = await schedulesState.current.listFor(tenantId);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.rule).toMatchObject({ hour: 15, minute: 30 });

  next = { schedule: { op: 'pause', target: 'Shorts' } };
  expect(await say('先暂停每天的 Shorts')).toContain('已暂停「每日 Shorts」');
  expect((await schedulesState.current.listFor(tenantId))[0]!.status).toBe('paused');
  next = { schedule: { op: 'resume' } };
  expect(await say('恢复吧')).toContain('已恢复「每日 Shorts」');
  next = { schedule: { op: 'update', target: '每日 Shorts', rule: { freq: 'weekly', weekdays: [1, 3], time: '09:00' } } };
  expect(await say('改到每周一、三早上 9 点')).toContain('已更新「每日 Shorts」：每周一、三 09:00');
  next = { schedule: { op: 'create', title: '周报', employeeId: 'emp-dev', work: '写周报', rule: { freq: 'sometimes' } } };
  expect(await say('让 developer 时不时写个周报')).toContain('我没看懂时间');
  next = { schedule: { op: 'remove', target: '每日 Shorts' } };
  expect(await say('删掉这个定时任务')).toContain('已删除定时任务「每日 Shorts」');
  expect(await schedulesState.current.listFor(tenantId)).toHaveLength(0);
});

it('someone who neither manages the room nor answers for the employee cannot schedule its work', async () => {
  const { say } = await setup(() => readDecision(JSON.stringify(DAILY), [ops, dev]));
  user = { userId: 'user-b', roles: ['employee'], projectScopes: [] };
  expect(await say('以后每天下午 2 点让 operations 做 Shorts')).toContain('只有管理员、这个群的创建者，或 @operations 的负责人');
  expect(await schedulesState.current.listFor(tenantId)).toHaveLength(0);
  // The person who answers for the employee can.
  user = { userId: 'user-a', roles: ['employee'], projectScopes: [] };
  expect(await say('以后每天下午 2 点让 operations 做 Shorts')).toContain('定时任务建好了');
});

it('each run carries the done-when and the last run\'s result; a run still open is not doubled when the next time comes', async () => {
  const { say, poll, link, messages } = await setup(() => readDecision(JSON.stringify(DAILY), [ops, dev]));
  await say('以后每天下午 2 点自动做一支 Shorts 并排期');

  now = Date.parse('2026-12-09T14:00:30+13:00');
  const first = await schedulesState.current.due(startScheduledRun);
  expect(first).toHaveLength(1);
  const one = (await poll(ops))[0]!;
  expect(one.payload.prompt).toContain('完成标准：视频已排期，链接发到群里');
  expect(one.payload.prompt).not.toContain('上一次');
  // Work the calendar started is not a person asking: the employee is not told to schedule more, and cannot.
  expect(one.payload.prompt).not.toContain('room_schedule');
  expect((await link(ops, 'room-documents/schedule', { roomTaskId: one.payload.roomTaskId, op: 'list' })).json()).toEqual({ error: 'no_person' });

  // The next day the first run is still open: no second task, and the group is told why.
  now = Date.parse('2026-12-10T14:00:30+13:00');
  const held = await schedulesState.current.due(startScheduledRun);
  expect(held[0]).toMatchObject({ status: 'skipped', taskId: null });
  expect(roomState.current.listTasks(owner)).toHaveLength(1);
  expect(messages().at(-1)!.body).toMatch(/^「每日 Shorts」到点了，但上一次的 T-\d+ 还没做完，这次不另开任务/);

  await link(ops, `room-tasks/${encodeURIComponent(one.payload.roomTaskId)}/report`, { body: '已排期：主题「Agent Room 分工」，12 月 10 日 14:00 公开。' });
  now = Date.parse('2026-12-11T14:00:30+13:00');
  const third = await schedulesState.current.due(startScheduledRun);
  expect(third[0]).toMatchObject({ status: 'started' });
  const two = (await poll(ops)).at(-1)!;
  expect(two.payload.roomTaskId).not.toBe(one.payload.roomTaskId);
  expect(two.payload.prompt).toContain('上一次（2026-12-09 14:00）的结果如下');
  expect(two.payload.prompt).toContain('主题「Agent Room 分工」');
});

it('an employee asked in conversation for repeating work schedules it for itself, with the rights of the person who asked', async () => {
  const { say, poll, link } = await setup(() => ({ pass: true }));
  user = { userId: 'user-a', roles: ['employee'], projectScopes: [] };
  await say('@operations 以后每天下午 2 点自动发一条 Shorts');
  const turn = (await poll(ops))[0]!;
  expect(turn.payload.prompt).toContain('room_schedule');
  const made = (await link(ops, 'room-documents/schedule', {
    roomTaskId: turn.payload.roomTaskId, op: 'create', title: '每日 Shorts', work: '制作并排期一支 Shorts', rule: { freq: 'daily', time: '14:00' },
    // An employee schedules only itself, whatever it names.
    employeeId: 'emp-dev',
  })).json();
  expect(made.ok).toBe(true);
  expect(made.message).toContain('定时任务建好了：「每日 Shorts」每天 14:00');
  expect(await schedulesState.current.listFor(tenantId)).toMatchObject([{ employeeId: 'emp-ops', status: 'active', updatedBy: 'user-a' }]);
  expect((await link(ops, 'room-documents/schedule', { roomTaskId: turn.payload.roomTaskId, op: 'pause', target: '每日 Shorts' })).json().ok).toBe(true);
  expect((await link(ops, 'room-documents/schedule', { roomTaskId: turn.payload.roomTaskId, op: 'whatever' })).statusCode).toBe(400);

  // The other employee, asked by someone who neither answers for it nor manages the room, is refused and says so.
  await say('@developer 你也每天下午 3 点发一条');
  const other = (await poll(dev))[0]!;
  const refused = (await link(dev, 'room-documents/schedule', { roomTaskId: other.payload.roomTaskId, op: 'create', title: '每日发帖', work: '发一条', rule: { freq: 'daily', time: '15:00' } })).json();
  expect(refused).toMatchObject({ ok: false });
  expect(refused.message).toContain('@developer 的负责人');
  // And it does not see or change the first employee's schedule.
  expect((await link(dev, 'room-documents/schedule', { roomTaskId: other.payload.roomTaskId, op: 'list' })).json().message).toBe('这里还没有定时任务。');
});

it('a schedule for the whole group: at its time Super Agent divides the run, the later piece follows the earlier, and the next run carries what each did', async () => {
  const WHOLE = { ...DAILY, employeeId: 'group', work: 'operations 找选题并写脚本，developer 按脚本做视频并排期' };
  const pieces = { action: 'assign', assignments: [
    { employeeId: 'emp-ops', task: '找选题并写脚本', doneWhen: '脚本发到群里' },
    { employeeId: 'emp-dev', task: '按脚本做视频并排期', after: 'emp-ops' },
  ] };
  expect(readDecision(JSON.stringify(WHOLE), [ops, dev])).toEqual({ schedule: { op: 'create', title: '每日 Shorts', work: WHOLE.work, doneWhen: DAILY.doneWhen, rule: { freq: 'daily', time: '14:00' }, group: true } });
  let planned: Decision | null = readDecision(JSON.stringify(pieces), [ops, dev]);
  const plans: string[] = [];
  const { say, poll, link, messages } = await setup((input) => {
    if (!input.body.startsWith('日历到点了')) return readDecision(JSON.stringify(WHOLE), [ops, dev]);
    plans.push(input.body);
    return planned;
  });

  // Whoever only answers for one employee cannot set the whole group to work.
  user = { userId: 'user-a', roles: ['employee'], projectScopes: [] };
  expect(await say('以后每天下午 2 点，群里一起做一支 Shorts')).toContain('只有管理员或这个群的创建者');
  user = owner;
  expect(await say('以后每天下午 2 点，群里一起做一支 Shorts')).toContain('交给 整个群（到点由我分工）');
  expect(await schedulesState.current.listFor(tenantId)).toMatchObject([{ group: true, employeeId: null, status: 'active' }]);

  now = Date.parse('2026-12-09T14:00:30+13:00');
  expect(await schedulesState.current.due(startScheduledRun)).toMatchObject([{ status: 'started' }]);
  expect(plans).toHaveLength(1);
  expect(plans[0]).toContain('operations 找选题并写脚本');
  expect(messages().some((m) => m.body === '按日历启动「每日 Shorts」（每天 14:00），由群里的数字员工分工完成。')).toBe(true);
  expect(roomState.current.listTasks(owner)).toHaveLength(2);
  const first = (await poll(ops))[0]!;
  expect(first.payload.prompt).toContain('找选题并写脚本');
  // The second piece waits for the first.
  expect(await poll(dev)).toHaveLength(0);

  // While any piece of the run is open, the next time does not start another.
  now = Date.parse('2026-12-10T14:00:30+13:00');
  expect(await schedulesState.current.due(startScheduledRun)).toMatchObject([{ status: 'skipped' }]);
  expect(plans).toHaveLength(1);

  await link(ops, `room-tasks/${encodeURIComponent(first.payload.roomTaskId)}/report`, { body: '脚本：三步讲清 Agent Room 的分工。' });
  const second = (await poll(dev))[0]!;
  expect(second.payload.prompt).toContain('按脚本做视频并排期');
  expect(second.payload.prompt).toContain('三步讲清 Agent Room 的分工');
  await link(dev, `room-tasks/${encodeURIComponent(second.payload.roomTaskId)}/report`, { body: '视频已排期到 12 月 11 日 14:00。' });

  now = Date.parse('2026-12-11T14:00:30+13:00');
  expect(await schedulesState.current.due(startScheduledRun)).toMatchObject([{ status: 'started' }]);
  expect(plans).toHaveLength(2);
  expect(plans[1]).toContain('上一次的结果');
  expect(plans[1]).toContain('@operations：脚本：三步讲清 Agent Room 的分工。');
  expect(plans[1]).toContain('@developer：视频已排期到 12 月 11 日 14:00。');
  expect(roomState.current.listTasks(owner)).toHaveLength(4);
  const again = (await poll(ops)).at(-1)!;
  expect(again.payload.prompt).toContain('上一次（2026-12-09 14:00）的结果如下');
  await link(ops, `room-tasks/${encodeURIComponent(again.payload.roomTaskId)}/report`, { body: '脚本二。' });
  const last = (await poll(dev)).at(-1)!;
  await link(dev, `room-tasks/${encodeURIComponent(last.payload.roomTaskId)}/report`, { body: '视频二已排期。' });

  // Super Agent could not divide it this time: no task, and the group is told.
  planned = { answer: '我不确定怎么分。' };
  now = Date.parse('2026-12-12T14:00:30+13:00');
  expect(await schedulesState.current.due(startScheduledRun)).toMatchObject([{ status: 'no_employee', taskId: null }]);
  expect(roomState.current.listTasks(owner)).toHaveLength(4);
  expect(messages().at(-1)!.body).toContain('「每日 Shorts」到点了，但这次没能把它分给群里的数字员工。');
});

it('a time said in the group is in the person\'s own time zone; another zone only when the model was given one to name', async () => {
  let next: Decision | null = readDecision(JSON.stringify(DAILY), [ops, dev]);
  const { say, read } = await setup(() => next);
  // The browser says where the person is: the model is told, and the calendar uses it when the rule names no zone.
  expect(await say('以后每天下午 2 点自动做一支 Shorts 并排期', { 'x-timezone': 'Australia/Sydney' })).toContain('每天 14:00（Australia/Sydney 时间）');
  expect(read.at(-1)!.timezone).toBe('Australia/Sydney');
  expect((await schedulesState.current.listFor(tenantId))[0]!.rule.timezone).toBe('Australia/Sydney');
  // The person named a place: the rule carries it and it wins.
  next = readDecision(JSON.stringify({ ...DAILY, title: '北京 Shorts', rule: { freq: 'daily', time: '08:00', timezone: 'Asia/Shanghai' } }), [ops, dev]);
  expect(await say('每天北京时间早上 8 点再做一支', { 'x-timezone': 'Australia/Sydney' })).toContain('每天 08:00（Asia/Shanghai 时间）');
  // A zone that is not one is not believed: the calendar's default.
  next = readDecision(JSON.stringify({ ...DAILY, title: '第三支' }), [ops, dev]);
  expect(await say('每天下午 2 点再做第三支', { 'x-timezone': 'Mars/Olympus' })).toContain('（Pacific/Auckland 时间）');
});

it('a schedule made in another zone moves to the person\'s own when they say a new time', async () => {
  let next: Decision | null = readDecision(JSON.stringify({ ...DAILY, rule: { freq: 'daily', time: '08:00', timezone: 'Asia/Shanghai' } }), [ops, dev]);
  const { say } = await setup(() => next);
  expect(await say('每天早上 8 点做一支 Shorts')).toContain('每天 08:00（Asia/Shanghai 时间）');
  // The person is in Auckland and names their own place: the model leaves the zone out, the platform applies theirs.
  next = { schedule: { op: 'update', target: '每日 Shorts', rule: { freq: 'daily', time: '08:00' } } };
  expect(await say('把「每日 Shorts」改成新西兰时间每天 8:00', { 'x-timezone': 'Pacific/Auckland' })).toContain('已更新「每日 Shorts」：每天 08:00（Pacific/Auckland 时间）');
  expect((await schedulesState.current.listFor(tenantId))[0]!.rule.timezone).toBe('Pacific/Auckland');
  // With no zone known (an old client), a new time keeps the schedule's own zone.
  next = { schedule: { op: 'update', target: '每日 Shorts', rule: { freq: 'daily', time: '09:00', timezone: 'Asia/Shanghai' } } };
  await say('改成北京时间 9 点');
  next = { schedule: { op: 'update', target: '每日 Shorts', rule: { freq: 'daily', time: '10:00' } } };
  expect(await say('改成 10 点')).toContain('每天 10:00（Asia/Shanghai 时间）');
});
