import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import { bindRoomBrain, bindRoomStore, createCommandRoom, roomModule, roomState } from './index.js';
import { CommandRoom, DEFAULT_ROOM_ID, type EmployeeRef, type Viewer } from './room.js';

const employees: EmployeeRef[] = [
  { id: 'emp-sales', name: '销售员工', ownerUserId: 'user-sales', status: 'active' },
  { id: 'emp-dev', name: '开发员工', ownerUserId: 'user-dev', status: 'active' },
];

const owner: Viewer = { userId: 'user-owner', roles: ['owner'], projectScopes: [] };
const me: Viewer = { userId: 'user-me', roles: ['employee'], projectScopes: [] };
const sales: Viewer = { userId: 'user-sales', roles: ['employee'], projectScopes: [] };
const dev: Viewer = { userId: 'user-dev', roles: ['employee'], projectScopes: [] };

function post(room: CommandRoom, roomId: string, author: Viewer, body: string, id: string) {
  return room.post({ roomId, tenantId: 't', authorUserId: author.userId, authorRoles: author.roles, authorProjectScopes: [], body, clientMessageId: id });
}

it('a one-to-one chat is made once per person and employee, and stays out of the group list', () => {
  const room = new CommandRoom(employees);
  const chat = room.openDirect(me, 'emp-sales');
  assert.deepEqual(chat.direct, { employeeId: 'emp-sales' });
  assert.deepEqual(chat.employeeIds, ['emp-sales']);
  assert.equal(room.openDirect(me, 'emp-sales').id, chat.id);
  // Someone else talking to the same employee has a chat of their own.
  assert.notEqual(room.openDirect(dev, 'emp-sales').id, chat.id);
  assert.deepEqual(room.listRooms(me).map((item) => item.id), [DEFAULT_ROOM_ID]);
  assert.deepEqual([...room.directChats(me).keys()], ['emp-sales']);
  // Nothing is announced: the chat starts empty.
  assert.deepEqual(room.eventsAfter(chat.id, 0, me), []);
  assert.throws(() => room.openDirect(me, 'emp-nobody'), /employee_not_found/);
  // A chat is not a group: nobody renames or archives it.
  assert.equal(room.canManageRoom(chat.id, owner), false);
  assert.throws(() => room.archiveRoom(me, chat.id), /forbidden/);
});

it('what the person says in a chat goes to its employee as if it were @mentioned', () => {
  const room = new CommandRoom(employees);
  const chat = room.openDirect(me, 'emp-dev');

  const work = post(room, chat.id, me, '修一下登录页的样式', 'd-1');
  assert.equal(work.task?.employeeId, 'emp-dev');
  assert.equal(work.task?.title, '修一下登录页的样式');
  // Handed out by the person themselves, as with an @mention: the task goes to the person who answers for it.
  assert.equal(work.task?.assigneeUserId, 'user-dev');
  assert.equal(work.reply, null);
  assert.deepEqual(work.message.mentions, ['emp-dev']);
  // Not written out: the HTTP layer still answers "T-1是什么任务" from the task.
  assert.equal(room.namesEmployee('T-1是什么任务', chat.id), false);

  // A greeting goes to the employee too, who answers it itself: Super Agent says nothing in a one-to-one chat.
  const hello = post(room, chat.id, me, '在吗', 'd-2');
  assert.equal(hello.task?.employeeId, 'emp-dev');
  assert.equal(hello.reply, null);

  // Writing the @ out is the same thing; another employee is not in this chat.
  assert.equal(post(room, chat.id, me, '@开发员工 再写个接口', 'd-3').task?.employeeId, 'emp-dev');
  assert.equal(post(room, chat.id, me, '@销售员工 整理询价', 'd-4').task?.employeeId, 'emp-dev');
});

it('a chat is between the person and the one the employee stands for; nobody else reads it', () => {
  const room = new CommandRoom(employees);
  const chat = room.openDirect(me, 'emp-sales');
  const task = post(room, chat.id, me, '整理本周询价', 'p-1').task!;
  const smallTalk = post(room, chat.id, me, '谢谢', 'p-2');
  assert.equal(smallTalk.reply, null); // said to the employee, not answered by Super Agent
  const report = room.updateFromWorker(task.id, 't', '询价已整理好', 'worker-1', true, () => true);

  // The person reads all of it.
  assert.ok(room.eventsAfter(chat.id, 0, me).some((message) => message.id === report.id));
  // Talking to a digital employee is talking to the person it stands for: they read all of it too.
  assert.ok(room.canSee(chat.id, sales));
  const theirs = room.eventsAfter(chat.id, 0, sales).map((message) => message.id);
  assert.ok(theirs.includes(task.messageId) && theirs.includes(report.id) && theirs.includes(smallTalk.message.id));
  // Nobody else, not even an owner of the company, reads the chat.
  assert.equal(room.canSee(chat.id, dev), false);
  assert.equal(room.canSee(chat.id, owner), false);
  assert.deepEqual(room.eventsAfter(chat.id, 0, owner), []);
  assert.equal(room.lastMessage(chat.id, me)?.preview, '询价已整理好');
});

it('the person an employee stands for sees chats started with it, with what is new, and answers as themselves', () => {
  const room = new CommandRoom(employees);
  const chat = room.openDirect(me, 'emp-sales');
  assert.deepEqual(room.incomingChats(sales).map((item) => item.id), [chat.id]);
  assert.deepEqual(room.incomingChats(me), []);
  assert.deepEqual(room.incomingChats(dev), []);
  // Their own chat with their own employee is not "incoming".
  room.openDirect(sales, 'emp-sales');
  assert.equal(room.incomingChats(sales).length, 1);

  const asked = post(room, chat.id, me, '整理本周询价', 'i-1');
  // What the other person wrote is new for the employee's person, not for the writer.
  assert.deepEqual(room.othersSeqs(chat.id, sales), [asked.message.seq]);
  assert.deepEqual(room.othersSeqs(chat.id, me), []);
  assert.deepEqual(room.othersSeqs(chat.id, dev), []);
  const hello = post(room, chat.id, me, '你好', 'i-0');
  assert.equal(hello.reply, null); // Super Agent does not speak in a one-to-one chat
  assert.deepEqual(room.othersSeqs(chat.id, sales), [asked.message.seq, hello.message.seq]);
  assert.equal(room.lastMessage(chat.id, sales, true)?.preview, '你好');

  // The person answers in the chat as themselves: no task for their own employee, no Super Agent reply.
  const answer = post(room, chat.id, sales, '收到，我下午看一下报价', 'i-2');
  assert.equal(answer.task, null);
  assert.equal(answer.reply, null);
  assert.ok(room.isOwnerReply(chat.id, 'user-sales'));
  assert.equal(room.isOwnerReply(chat.id, 'user-me'), false);
  assert.deepEqual(room.othersSeqs(chat.id, me), [answer.message.seq]);
  assert.equal(room.listTasks(sales, chat.id).length, 2); // the work and the greeting, both for the employee
});

beforeEach(() => {
  bindRoomBrain(null);
  bindRoomStore(null);
  roomState.current = createCommandRoom(employees);
});

const ME = { 'x-user-id': 'user-me', 'x-roles': 'employee' };
const DEV = { 'x-user-id': 'user-dev', 'x-roles': 'employee' };

it('chats over HTTP: list every employee, open a chat, talk, and keep others out', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });

  const before = (await app.inject({ method: 'GET', url: '/api/v1/room/direct', headers: ME })).json();
  expect(before.chats.map((chat: { employee: { id: string } }) => chat.employee.id)).toEqual(['emp-sales', 'emp-dev']);
  expect(before.chats[0]).toMatchObject({ roomId: null, last: null, employee: { name: '销售员工', ownerUserId: 'user-sales', status: 'active' } });

  const opened = await app.inject({ method: 'POST', url: '/api/v1/room/direct', headers: ME, payload: { employeeId: 'emp-sales' } });
  expect(opened.statusCode).toBe(201);
  const chat = opened.json().room;
  expect(chat).toMatchObject({ direct: { employeeId: 'emp-sales' }, canManage: false, isDefault: false });
  const again = await app.inject({ method: 'POST', url: '/api/v1/room/direct', headers: ME, payload: { employeeId: 'emp-sales' } });
  expect(again.statusCode).toBe(200);
  expect(again.json().room.id).toBe(chat.id);
  expect((await app.inject({ method: 'POST', url: '/api/v1/room/direct', headers: ME, payload: { employeeId: 'nobody' } })).statusCode).toBe(400);

  const sent = await app.inject({ method: 'POST', url: '/api/v1/room/messages', headers: ME, payload: { roomId: chat.id, body: '整理本周询价', clientMessageId: 'h-1' } });
  expect(sent.statusCode).toBe(200);
  expect(sent.json().task).toMatchObject({ employeeId: 'emp-sales', title: '整理本周询价', roomId: chat.id });

  const after = (await app.inject({ method: 'GET', url: '/api/v1/room/direct', headers: ME })).json();
  expect(after.chats[0]).toMatchObject({ roomId: chat.id, last: { preview: '整理本周询价' }, others: [] });
  // The person emp-sales stands for sees the chat come in, with the message as new.
  const SALES = { 'x-user-id': 'user-sales', 'x-roles': 'employee' };
  const incoming = (await app.inject({ method: 'GET', url: '/api/v1/room/direct', headers: SALES })).json().incoming;
  expect(incoming).toEqual([expect.objectContaining({ roomId: chat.id, fromUserId: 'user-me', employee: expect.objectContaining({ id: 'emp-sales' }), others: [sent.json().message.seq] })]);
  // They answer as themselves: kept as said, no task, no Super Agent reply.
  const answer = await app.inject({ method: 'POST', url: '/api/v1/room/messages', headers: SALES, payload: { roomId: chat.id, body: '收到，我来看', clientMessageId: 'h-3' } });
  expect(answer.statusCode).toBe(200);
  expect(answer.json()).toMatchObject({ task: null, reply: null });
  expect((await app.inject({ method: 'GET', url: '/api/v1/room/direct', headers: ME })).json().chats[0].others).toEqual([answer.json().message.seq]);
  // The group list does not carry chats.
  expect((await app.inject({ method: 'GET', url: '/api/v1/room/rooms', headers: ME })).json().rooms.map((room: { id: string }) => room.id)).toEqual(['room-1']);
  expect((await app.inject({ method: 'GET', url: `/api/v1/room/rooms/${chat.id}`, headers: ME })).json().room.direct).toEqual({ employeeId: 'emp-sales' });

  // Someone else cannot read or post there.
  expect((await app.inject({ method: 'GET', url: `/api/v1/room/rooms/${chat.id}`, headers: DEV })).statusCode).toBe(404);
  const outsider = await app.inject({ method: 'POST', url: '/api/v1/room/messages', headers: DEV, payload: { roomId: chat.id, body: '你好', clientMessageId: 'h-2' } });
  expect(outsider.statusCode).toBe(404);
  expect((await app.inject({ method: 'GET', url: `/api/v1/room/messages?roomId=${chat.id}`, headers: DEV })).json().messages).toEqual([]);
});

it('a chat message goes straight to its employee, as an @mention does: Super Agent does not read it first', async () => {
  let read = 0;
  bindRoomBrain({ understand: async () => { read++; return { answer: '我来回答' }; } });
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const chat = (await app.inject({ method: 'POST', url: '/api/v1/room/direct', headers: ME, payload: { employeeId: 'emp-dev' } })).json().room;
  const sent = await app.inject({ method: 'POST', url: '/api/v1/room/messages', headers: ME, payload: { roomId: chat.id, body: '你觉得登录页该怎么改', clientMessageId: 'b-1' } });
  expect(sent.json()).toMatchObject({ task: { employeeId: 'emp-dev' }, reply: null });
  expect(sent.json().awaiting).toBeUndefined();
  expect(read).toBe(0);
});
