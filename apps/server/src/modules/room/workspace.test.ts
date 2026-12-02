import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Role } from '@superagent/shared';
import { bindRoomBrain, bindRoomStore, createCommandRoom, roomModule, roomState } from './index.js';
import { CommandRoom, DEFAULT_ROOM_ID, type EmployeeRef, type Viewer } from './room.js';
import { schedulesModule, schedulesState } from '../schedules/index.js';
import { MemoryScheduleStore, ScheduleService } from '../schedules/schedules.js';

/** P7: each group has its own timeline (milestones and task progress), schedules and shared MCP sources. */
const employees: EmployeeRef[] = [
  { id: 'emp-dev', name: '开发员工', ownerUserId: 'user-dev', status: 'active' },
  { id: 'emp-ops', name: '运营员工', ownerUserId: 'user-ops', status: 'active' },
];
const owner: Viewer = { userId: 'user-owner', roles: ['owner'], projectScopes: [] };
const dev: Viewer = { userId: 'user-dev', roles: ['employee'], projectScopes: [] };
const stranger: Viewer = { userId: 'user-x', roles: ['employee'], projectScopes: [] };

function at(iso: string) { let now = new Date(iso); return { now: () => now, set: (next: string) => { now = new Date(next); } }; }

it('a group keeps milestones and the start and finish of each task on its timeline', () => {
  const clock = at('2026-12-01T09:00:00Z');
  const room = new CommandRoom(employees, clock.now);
  const { room: group } = room.createRoom(dev, { name: '官网改版', employeeIds: ['emp-dev'] }, 't');
  const { milestone, message } = room.addMilestone(dev, group.id, { title: '上线', due: '2026-12-10' }, 't');
  expect(message.body).toContain('里程碑「上线」定在 2026-12-10');
  expect(() => room.addMilestone(dev, group.id, { title: 'x', due: '2026-02-30' }, 't')).toThrow('invalid_milestone');
  expect(() => room.addMilestone(stranger, group.id, { title: 'x', due: '2026-12-11' }, 't')).toThrow('room_not_found');

  const task = room.post({ roomId: group.id, tenantId: 't', authorUserId: 'user-dev', authorRoles: ['employee'], body: '@开发员工 做首页', clientMessageId: 'w1' }).task!;
  clock.set('2026-12-02T10:00:00Z');
  room.report(task.id, 'user-dev', '首页做好了，已部署到预览环境。', 'w1-report');
  const timeline = room.timeline(dev, group.id);
  expect(timeline.milestones.map((item) => [item.title, item.due, item.doneAt])).toEqual([['上线', '2026-12-10', null]]);
  expect(timeline.tasks[0]).toMatchObject({ code: expect.stringMatching(/^T-\d+$/), employee: '开发员工', startedAt: '2026-12-01T09:00:00.000Z', completedAt: '2026-12-02T10:00:00.000Z' });
  expect(timeline.canEdit).toBe(true);

  room.updateMilestone(dev, group.id, milestone.id, { done: true });
  expect(room.openMilestones(group.id)).toEqual([]);
  // Whoever set it, or whoever manages the group, removes it; nobody else.
  const other = room.addMilestone(dev, group.id, { title: '验收', due: '2026-12-20' }, 't').milestone;
  room.updateRoom(owner, group.id, { memberUserIds: ['user-ops'] });
  expect(() => room.removeMilestone({ userId: 'user-ops', roles: ['employee'], projectScopes: [] }, group.id, other.id)).toThrow('forbidden');
  room.removeMilestone(dev, group.id, other.id);
  expect(room.timeline(dev, group.id).milestones).toHaveLength(1);
});

it('Super Agent reminds the group the day before, on the day and once when a milestone has passed', () => {
  const clock = at('2026-12-08T09:00:00Z');
  const room = new CommandRoom(employees, clock.now);
  const { room: group } = room.createRoom(dev, { name: '官网改版', employeeIds: ['emp-dev'] }, 't');
  room.addMilestone(dev, group.id, { title: '上线', due: '2026-12-10' }, 't');
  room.post({ roomId: group.id, tenantId: 't', authorUserId: 'user-dev', authorRoles: ['employee'], body: '@开发员工 改导航', clientMessageId: 'r1' });
  const nudges = () => room.supervise().messages.filter((message) => message.clientMessageId.startsWith('milestone-')).map((message) => message.body);
  expect(nudges()).toEqual([]);
  clock.set('2026-12-09T09:00:00Z');
  expect(nudges()).toEqual([expect.stringMatching(/^里程碑「上线」明天到期。群里还有 1 个未完成任务：T-\d+「改导航」。$/)]);
  expect(nudges()).toEqual([]); // said once
  clock.set('2026-12-10T09:00:00Z');
  expect(nudges()[0]).toContain('今天到期');
  clock.set('2026-12-12T09:00:00Z');
  expect(nudges()[0]).toContain('已经过了截止日（2026-12-10）还没完成');
  expect(nudges()).toEqual([]);
});

it('milestones and shared sources come back from a snapshot', () => {
  const room = new CommandRoom(employees);
  const { room: group } = room.createRoom(dev, { name: 'A', employeeIds: ['emp-dev'] }, 't');
  room.addMilestone(dev, group.id, { title: '上线', due: '2026-12-10' }, 't');
  room.shareMcp(dev, group.id, { sourceId: 'src-crm', name: 'CRM' });
  const restored = CommandRoom.restore(employees, JSON.parse(JSON.stringify(room.snapshot())));
  expect(restored.openMilestones(group.id).map((item) => item.title)).toEqual(['上线']);
  expect(restored.mcpSharesOf(group.id)).toEqual([expect.objectContaining({ ownerUserId: 'user-dev', sourceId: 'src-crm', name: 'CRM' })]);
});

beforeEach(() => {
  bindRoomStore(null);
  roomState.current = createCommandRoom(employees);
  schedulesState.current = new ScheduleService(new MemoryScheduleStore());
});
afterEach(() => { bindRoomBrain(null); });

function app(user: { userId: string; role: Role }) {
  const a = Fastify();
  a.addHook('preHandler', async (req) => { req.user = { tenantId: 't', userId: user.userId, roles: [user.role], projectScopes: [] }; });
  return a;
}

it('a source shared with the group is looked up through the connection of the person who shared it', async () => {
  const asked: Array<{ userId: string; sourceId: string }> = [];
  bindRoomBrain({ understand: async (input) => ({ ask: { sourceId: input.sources!.find((source) => source.name.includes('群共享'))!.id, question: '本周订单' } }) }, {
    sources: async (user) => (user.userId === 'user-dev' ? [{ id: 'src-crm', name: 'CRM', endpoint: 'https://crm' }] : []),
    ask: async (user, sourceId) => { asked.push({ userId: user.userId, sourceId }); return { answer: '12 单' }; },
  });
  const group = roomState.current.createRoom(dev, { name: '销售', employeeIds: ['emp-dev'], memberUserIds: ['user-ops'] }, 't').room;

  const asDev = app({ userId: 'user-dev', role: 'employee' });
  await asDev.register(roomModule, { prefix: '/room' });
  expect((await asDev.inject({ method: 'GET', url: `/room/rooms/${group.id}/mcp` })).json().mine).toEqual([{ id: 'src-crm', name: 'CRM' }]);
  expect((await asDev.inject({ method: 'POST', url: `/room/rooms/${group.id}/mcp`, payload: { sourceId: 'not-mine' } })).statusCode).toBe(404);
  expect((await asDev.inject({ method: 'POST', url: `/room/rooms/${group.id}/mcp`, payload: { sourceId: 'src-crm' } })).statusCode).toBe(201);

  const asOps = app({ userId: 'user-ops', role: 'employee' });
  await asOps.register(roomModule, { prefix: '/room' });
  await asOps.inject({ method: 'POST', url: '/room/messages', payload: { roomId: group.id, body: '本周订单有多少', clientMessageId: 'q1' } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(asked).toEqual([{ userId: 'user-dev', sourceId: 'src-crm' }]);
  expect(roomState.current.eventsAfter(group.id, 0, owner).at(-1)?.body).toContain('12 单');
  // The person who shared it takes it back; someone else in the group cannot.
  expect((await asOps.inject({ method: 'DELETE', url: `/room/rooms/${group.id}/mcp/user-dev/src-crm` })).statusCode).toBe(403);
  expect((await asDev.inject({ method: 'DELETE', url: `/room/rooms/${group.id}/mcp/user-dev/src-crm` })).statusCode).toBe(200);
  expect(roomState.current.mcpSharesOf(group.id)).toEqual([]);
  await asDev.close(); await asOps.close();
});

it('whoever manages a group adds schedules for its employees; their runs go to the group', async () => {
  const group = roomState.current.createRoom(dev, { name: '官网改版', employeeIds: ['emp-dev'] }, 't').room;
  const asDev = app({ userId: 'user-dev', role: 'employee' });
  await asDev.register(schedulesModule, { prefix: '/schedules' });
  const rule = { freq: 'weekly', weekdays: [1], time: '09:00', timezone: 'Pacific/Auckland' };
  // Not one of the group's employees.
  expect((await asDev.inject({ method: 'POST', url: '/schedules', payload: { roomId: group.id, title: '周报', rule, employeeId: 'emp-ops' } })).statusCode).toBe(400);
  const created = await asDev.inject({ method: 'POST', url: '/schedules', payload: { roomId: group.id, title: '周报', work: '汇总本周进度', rule, employeeId: 'emp-dev' } });
  expect(created.statusCode).toBe(200);
  expect(created.json().schedule.roomId).toBe(group.id);
  // Outside a group they manage, a member still cannot add one.
  expect((await asDev.inject({ method: 'POST', url: '/schedules', payload: { title: '公司日报', rule, employeeId: 'emp-dev' } })).statusCode).toBe(403);

  const listed = await asDev.inject({ method: 'GET', url: `/schedules/room/${group.id}` });
  expect(listed.json()).toMatchObject({ canManage: true, schedules: [{ title: '周报', roomId: group.id }] });
  expect(listed.json().schedules[0].next.length).toBeGreaterThan(0);
  const asStranger = app({ userId: 'user-x', role: 'employee' });
  await asStranger.register(schedulesModule, { prefix: '/schedules' });
  expect((await asStranger.inject({ method: 'GET', url: `/schedules/room/${group.id}` })).statusCode).toBe(404);

  const { startScheduledRun } = await import('../schedules/index.js');
  // A run happens inside the schedule's own company (here 't'): the same room serves it.
  roomState.set('t', roomState.current);
  const schedule = (await schedulesState.current.listFor('t'))[0]!;
  const run = await startScheduledRun(schedule, { stamp: '2026-12-07T09:00', at: Date.now() });
  const task = roomState.current.listTasks(owner).find((item) => item.id === run.taskId);
  expect(task?.roomId).toBe(group.id);
  expect(roomState.current.listTasks(owner, DEFAULT_ROOM_ID).some((item) => item.id === run.taskId)).toBe(false);
  await asDev.close(); await asStranger.close();
});
