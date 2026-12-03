import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import { bindRoomBrain, bindRoomStore, createCommandRoom, roomModule, roomState } from './index.js';
import { CommandRoom, DEFAULT_ROOM_ID, taskCode, type EmployeeRef, type Viewer } from './room.js';

const employees: EmployeeRef[] = [
  { id: 'emp-sales', name: '销售员工', ownerUserId: 'user-sales', status: 'active' },
  { id: 'emp-dev', name: '开发员工', ownerUserId: 'user-dev', status: 'active' },
  { id: 'emp-ops', name: '运营员工', ownerUserId: 'user-ops', status: 'active' },
];

const owner: Viewer = { userId: 'user-owner', roles: ['owner'], projectScopes: [] };
const sales: Viewer = { userId: 'user-sales', roles: ['employee'], projectScopes: [] };
const dev: Viewer = { userId: 'user-dev', roles: ['employee'], projectScopes: [] };
const ops: Viewer = { userId: 'user-ops', roles: ['employee'], projectScopes: [] };
const stranger: Viewer = { userId: 'user-x', roles: ['employee'], projectScopes: [] };

function post(room: CommandRoom, roomId: string, author: Viewer, body: string, id: string) {
  return room.post({ roomId, tenantId: 't', authorUserId: author.userId, authorRoles: author.roles, authorProjectScopes: [], body, clientMessageId: id });
}

it('every company has the company room with every employee; it cannot be archived', () => {
  const room = new CommandRoom(employees);
  const list = room.listRooms(owner);
  assert.deepEqual(list.map((item) => item.id), [DEFAULT_ROOM_ID]);
  assert.equal(list[0]!.employeeIds, null);
  assert.equal(room.roomEmployees(DEFAULT_ROOM_ID).length, 3);
  assert.throws(() => room.archiveRoom(owner, DEFAULT_ROOM_ID), /default_room/);
});

it('a group has its own employees: only they can be named there, and Super Agent opens it', () => {
  const room = new CommandRoom(employees);
  const { room: group, message } = room.createRoom(owner, { name: '官网改版', purpose: '新官网上线', employeeIds: ['emp-dev'] }, 't');
  assert.equal(group.id, 'room-2');
  assert.match(message.body, /官网改版/);
  assert.match(message.body, /@开发员工/);
  assert.equal(message.authorUserId, 'super-agent');

  const named = post(room, group.id, owner, '@开发员工 修首页的样式', 'g-1');
  assert.equal(named.task?.employeeId, 'emp-dev');
  assert.equal(named.task?.roomId, group.id);

  // Not in this group: no mention, no task.
  const outside = post(room, group.id, owner, '@销售员工 整理询价', 'g-2');
  assert.equal(outside.task, null);
  assert.deepEqual(room.roster(owner, group.id).map((employee) => employee.id), ['emp-dev']);
  // The company room still has everyone.
  assert.equal(post(room, DEFAULT_ROOM_ID, owner, '@销售员工 整理询价', 'c-1').task?.employeeId, 'emp-sales');
});

it('people in a group see its whole conversation and board; others see nothing of it', () => {
  const room = new CommandRoom(employees);
  const { room: group } = room.createRoom(owner, { name: '项目A', employeeIds: ['emp-dev', 'emp-ops'], memberUserIds: ['user-sales'] }, 't');
  const task = post(room, group.id, owner, '@开发员工 写接口', 'a-1').task!;

  // user-ops answers for an employee in the group; user-sales was added by hand.
  for (const viewer of [ops, sales, dev]) {
    assert.ok(room.canSee(group.id, viewer), viewer.userId);
    assert.ok(room.listTasks(viewer, group.id).some((item) => item.id === task.id), viewer.userId);
    assert.ok(room.eventsAfter(group.id, 0, viewer).some((message) => message.taskIds.includes(task.id)), viewer.userId);
  }
  assert.equal(room.canSee(group.id, stranger), false);
  assert.deepEqual(room.eventsAfter(group.id, 0, stranger), []);
  // Everyone in the company has the company room (and only their own work in it); no other group.
  assert.deepEqual(room.listRooms(stranger).map((item) => item.id), [DEFAULT_ROOM_ID]);
  assert.deepEqual(room.listRooms(sales).map((item) => item.id), [DEFAULT_ROOM_ID, group.id]);
});

it('anyone starts a group with any of the company\'s digital employees, and the creator changes it', () => {
  const room = new CommandRoom(employees);
  assert.equal(room.canCreateRoom(stranger), true);
  const { room: own } = room.createRoom(stranger, { name: '我的组', employeeIds: ['emp-dev', 'emp-sales'] }, 't');
  assert.deepEqual(own.employeeIds, ['emp-dev', 'emp-sales']);
  // Whoever answers for an employee in it is in the group too.
  assert.ok(room.listRooms(dev).some((item) => item.id === own.id));

  const { room: group } = room.createRoom(dev, { name: '开发组', employeeIds: ['emp-dev'] }, 't');
  room.updateRoom(owner, group.id, { employeeIds: ['emp-dev', 'emp-ops'] });
  const edited = room.updateRoom(dev, group.id, { employeeIds: ['emp-ops'] });
  assert.deepEqual(edited.employeeIds, ['emp-ops']);
  // Someone who did not start it cannot change it.
  assert.throws(() => room.updateRoom(ops, group.id, { name: '改名' }), /forbidden/);
  assert.throws(() => room.updateRoom(owner, group.id, { name: '  ' }), /invalid_room/);
  assert.throws(() => room.createRoom(owner, { name: 'y', employeeIds: ['nobody'] }, 't'), /employee_not_found/);
});

it('an archived group leaves the list and its history is kept for owners', () => {
  const room = new CommandRoom(employees);
  const { room: group } = room.createRoom(owner, { name: '临时', employeeIds: ['emp-dev'] }, 't');
  post(room, group.id, owner, '@开发员工 看一下日志', 'z-1');
  room.archiveRoom(owner, group.id);
  assert.equal(room.isOpenRoom(group.id), false);
  assert.deepEqual(room.listRooms(owner).map((item) => item.id), [DEFAULT_ROOM_ID]);
  assert.equal(room.canSee(group.id, dev), false);
  assert.ok(room.eventsAfter(group.id, 0, owner).length > 0);
});

it('groups, their employees and people come back from a snapshot', () => {
  const room = new CommandRoom(employees);
  const { room: group } = room.createRoom(owner, { name: '项目B', purpose: '说明', employeeIds: ['emp-ops'], memberUserIds: ['user-sales'] }, 't');
  const restored = CommandRoom.restore(employees, JSON.parse(JSON.stringify(room.snapshot())));
  assert.deepEqual(restored.roomInfo(group.id), room.roomInfo(group.id));
  assert.ok(restored.canSee(group.id, sales));
  // A snapshot from before groups still has the company room.
  const old = CommandRoom.restore(employees, { seq: 0, messages: [], tasks: [], members: [] });
  assert.deepEqual(old.listRooms(owner).map((item) => item.id), [DEFAULT_ROOM_ID]);
});

beforeEach(() => {
  bindRoomBrain(null);
  bindRoomStore(null);
  roomState.current = createCommandRoom(employees);
});

const OWNER = { 'x-user-id': 'user-owner', 'x-roles': 'owner' };
const DEV = { 'x-user-id': 'user-dev', 'x-roles': 'employee' };
const STRANGER = { 'x-user-id': 'user-x', 'x-roles': 'employee' };

it('groups over HTTP: create, list, post, refuse outsiders and archived groups', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });

  const created = await app.inject({ method: 'POST', url: '/api/v1/room/rooms', headers: DEV, payload: { name: '开发组', employeeIds: ['emp-dev'] } });
  expect(created.statusCode).toBe(201);
  const group = created.json().room as { id: string; canManage: boolean; employees: Array<{ id: string }> };
  expect(group.canManage).toBe(true);
  expect(group.employees.map((employee) => employee.id)).toEqual(['emp-dev']);

  const listed = await app.inject({ method: 'GET', url: '/api/v1/room/rooms', headers: DEV });
  expect(listed.json().rooms.map((room: { id: string }) => room.id)).toEqual([DEFAULT_ROOM_ID, group.id]);
  expect(listed.json().canCreate).toBe(true);
  expect((await app.inject({ method: 'GET', url: '/api/v1/room/rooms', headers: STRANGER })).json().canCreate).toBe(true);

  const roster = await app.inject({ method: 'GET', url: `/api/v1/room/roster?roomId=${group.id}`, headers: OWNER });
  expect(roster.json().employees.map((employee: { id: string }) => employee.id)).toEqual(['emp-dev']);

  const sent = await app.inject({ method: 'POST', url: '/api/v1/room/messages', headers: DEV, payload: { roomId: group.id, body: '@开发员工 修登录', clientMessageId: 'h-1' } });
  expect(sent.statusCode).toBe(200);
  expect(sent.json().task.roomId).toBe(group.id);

  const outsider = await app.inject({ method: 'POST', url: '/api/v1/room/messages', headers: STRANGER, payload: { roomId: group.id, body: '你好', clientMessageId: 'h-2' } });
  expect(outsider.statusCode).toBe(404);
  const unknown = await app.inject({ method: 'POST', url: '/api/v1/room/messages', headers: OWNER, payload: { roomId: 'room-99', body: '你好', clientMessageId: 'h-3' } });
  expect(unknown.statusCode).toBe(404);

  const archived = await app.inject({ method: 'POST', url: `/api/v1/room/rooms/${group.id}/archive`, headers: DEV });
  expect(archived.statusCode).toBe(200);
  const late = await app.inject({ method: 'POST', url: '/api/v1/room/messages', headers: OWNER, payload: { roomId: group.id, body: '@开发员工 再看看', clientMessageId: 'h-4' } });
  expect(late.statusCode).toBe(404);
  const refused = await app.inject({ method: 'POST', url: `/api/v1/room/rooms/${DEFAULT_ROOM_ID}/archive`, headers: OWNER });
  expect(refused.statusCode).toBe(409);
  await app.close();
});

it('people hand work to any digital employee: all of them in the company room, the group\'s own in a group', () => {
  const room = new CommandRoom(employees);
  const { room: group } = room.createRoom(owner, { name: '项目C', employeeIds: ['emp-dev', 'emp-ops'] }, 't');
  // user-ops is in the group because they answer for 运营员工; they may ask 开发员工 too.
  expect(room.roster(ops, group.id).map((employee) => employee.id).sort()).toEqual(['emp-dev', 'emp-ops']);
  const task = post(room, group.id, ops, '@开发员工 修一下首页', 'p1').task!;
  expect(task).toMatchObject({ employeeId: 'emp-dev', assigneeUserId: 'user-dev', createdByUserId: 'user-ops' });
  // The company room has every employee, for everyone; the task still goes to the employee's owner.
  expect(room.roster(ops, DEFAULT_ROOM_ID).map((employee) => employee.id).sort()).toEqual(employees.map((employee) => employee.id).sort());
  expect(post(room, DEFAULT_ROOM_ID, ops, '@开发员工 修一下首页', 'p2').task).toMatchObject({ employeeId: 'emp-dev', assigneeUserId: 'user-dev' });
  // A group's employees only: someone not in it cannot be handed work there.
  const { room: small } = room.createRoom(owner, { name: '小组', employeeIds: ['emp-ops'] }, 't');
  room.updateRoom(owner, small.id, { memberUserIds: ['user-ops'] });
  expect(post(room, small.id, ops, '@开发员工 修一下首页', 'p3').task).toBeNull();
  // Someone outside the group names nobody there.
  expect(room.roster(stranger, group.id)).toEqual([]);
});

it('each group numbers its own tasks from T-1, and T-n means that group\'s task', () => {
  const room = new CommandRoom(employees);
  // Work in the company room first: the counters there must not carry into a new group.
  post(room, DEFAULT_ROOM_ID, owner, '@销售员工 整理询价', 'c-1');
  post(room, DEFAULT_ROOM_ID, owner, '@开发员工 修登录', 'c-2');
  const { room: group } = room.createRoom(owner, { name: '获客', employeeIds: ['emp-sales'] }, 't');
  const first = post(room, group.id, owner, '@销售员工 在 Facebook 上找客户', 'g-1').task!;
  const second = post(room, group.id, owner, '@销售员工 整理名单', 'g-2').task!;
  assert.equal(taskCode(first), 'T-1');
  assert.equal(taskCode(second), 'T-2');
  assert.deepEqual(room.listTasks(owner, DEFAULT_ROOM_ID).map(taskCode), ['T-1', 'T-2']);

  // "T-1是什么任务" in the group is the group's T-1, not the company room's.
  assert.match(room.answerAboutTask('T-1是什么任务', owner, group.id)!, /Facebook/);
  assert.match(room.answerAboutTask('T-1是什么任务', owner, DEFAULT_ROOM_ID)!, /整理询价/);
  assert.equal(room.taskByNumber(owner, group.id, 2)?.id, second.id);
  assert.deepEqual(room.retryRequested(owner, group.id, [1]).retry.map((item) => item.task.id), [first.id]);
});
