import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import { answerAwaiting, bindRoomBrain, bindRoomStore, catchUpRoom, createCommandRoom, hydrateRoom, loadRoom, reloadRoom, roomModule, roomState, saveRoom } from './index.js';
import { CommandRoom, type EmployeeRef } from './room.js';
import { loadRoomRows, loadRoomTenants, saveRoomRows } from './pg-room.js';
import { LOAD_MEMBERS_SQL, LOAD_ROOM_TENANTS_SQL, LOAD_MESSAGES_SQL, LOAD_ROOMS_SQL, LOAD_TASKS_SQL, UPSERT_MEMBER_SQL, UPSERT_ROOM_SQL, UPSERT_MESSAGE_SQL, UPSERT_TASK_SQL } from './sql.js';

const EMPLOYEES: EmployeeRef[] = [
  { id: 'emp-sales', name: '销售员工', ownerUserId: 'user-sales', status: 'active' },
  { id: 'emp-ops', name: '运营员工', ownerUserId: 'user-ops', status: 'offline' },
];

beforeEach(() => {
  bindRoomStore(null);
  bindRoomBrain(null);
  roomState.current = createCommandRoom(EMPLOYEES);
});

it('serves the command room: no task for a greeting, one row per client id, and a role-filtered task list', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });

  const hello = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', body: '你好', clientMessageId: 'c1' },
  });
  expect(hello.json().task).toBeNull();

  const work = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'c2' },
  });
  expect(work.json().task.messageId).toBe(work.json().message.id);

  const again = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'c2' },
  });
  expect(again.json().duplicate).toBe(true);

  const stream = await app.inject({
    method: 'GET',
    url: `/api/v1/room/stream?roomId=room-1&after=${hello.json().reply.seq}`,
  });
  expect(stream.headers['content-type']).toContain('text/event-stream');
  expect(stream.body).toContain('整理询价草稿');
  expect(stream.body.match(/"clientMessageId":"c2"/g)?.length).toBe(1);

  const sales = await app.inject({
    method: 'GET',
    url: '/api/v1/room/tasks',
    headers: { 'x-user-id': 'user-sales', 'x-roles': 'employee', 'x-projects': 'p1' },
  });
  const ops = await app.inject({
    method: 'GET',
    url: '/api/v1/room/tasks',
    headers: { 'x-user-id': 'user-ops', 'x-roles': 'employee', 'x-projects': 'p1' },
  });
  expect(sales.json().tasks.every((task: { assigneeUserId: string }) => task.assigneeUserId === 'user-sales')).toBe(true);
  expect(ops.json().tasks).toEqual([]);
  await app.close();
});

it('a model outage keeps the assigned task and says it cannot be handled yet', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const posted = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    headers: { 'x-model-available': 'false' },
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'model-1' },
  });
  expect(posted.json().task.status).toBe('waiting');
  expect(posted.json().task.waitingReason).toBe('等待模型');
  expect(posted.json().reply.body).toContain('暂时无法处理');
  const tasks = await app.inject({ method: 'GET', url: '/api/v1/room/tasks' });
  expect(tasks.json().tasks).toHaveLength(1);
  await app.close();
});

it('an employee posting about another project is refused and no task is stored', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const posted = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    headers: { 'x-user-id': 'user-sales', 'x-roles': 'employee', 'x-projects': 'p1' },
    payload: { roomId: 'room-1', projectId: 'p2', body: '@销售员工 查看别人的项目', clientMessageId: 'scope-1' },
  });
  expect(posted.json().task).toBeNull();
  expect(posted.json().reply.body).toContain('不会创建');
  const tasks = await app.inject({
    method: 'GET',
    url: '/api/v1/room/tasks',
    headers: { 'x-user-id': 'user-owner', 'x-roles': 'owner' },
  });
  expect(tasks.json().tasks).toEqual([]);
  await app.close();
});

it('reloading from the snapshot still returns the same task and does not duplicate the message', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const posted = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'c9' },
  });
  expect(posted.json().task.messageId).toBe(posted.json().message.id);
  reloadRoom(roomState.current.snapshot());
  const tasks = await app.inject({
    method: 'GET',
    url: '/api/v1/room/tasks',
    headers: { 'x-user-id': 'user-sales', 'x-roles': 'employee', 'x-projects': 'p1' },
  });
  expect(tasks.json().tasks).toHaveLength(1);
  const again = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'c9' },
  });
  expect(again.json().duplicate).toBe(true);
  await app.close();
});

it('a room saved to disk comes back with the same task after load', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const file = path.join(os.tmpdir(), `room-${Date.now()}.json`);
  await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'disk-1' },
  });
  saveRoom(file);
  roomState.current = createCommandRoom(EMPLOYEES);
  loadRoom(file);
  const tasks = await app.inject({
    method: 'GET',
    url: '/api/v1/room/tasks',
    headers: { 'x-user-id': 'user-sales', 'x-roles': 'employee', 'x-projects': 'p1' },
  });
  expect(tasks.json().tasks).toHaveLength(1);
  expect(tasks.json().tasks[0].title).toContain('整理询价草稿');
  fs.unlinkSync(file);
  await app.close();
});

it('wiping the process and hydrating from the row store keeps the task and the dedup', async () => {
  bindRoomStore(memoryRoomDb());
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'pg-1' },
  });
  const taskId = roomState.current.listTasks({ userId: 'user-sales', roles: ['employee'], projectScopes: ['p1'] })[0]?.id;
  await app.inject({
    method: 'POST',
    url: `/api/v1/room/tasks/${taskId}/report`,
    headers: { 'x-user-id': 'user-sales', 'x-roles': 'employee', 'x-projects': 'p1' },
    payload: { body: '询价草稿已整理', clientMessageId: 'report-1' },
  });
  roomState.current = createCommandRoom(EMPLOYEES);
  await hydrateRoom();
  const tasks = await app.inject({
    method: 'GET',
    url: '/api/v1/room/tasks',
    headers: { 'x-user-id': 'user-sales', 'x-roles': 'employee', 'x-projects': 'p1' },
  });
  expect(tasks.json().tasks).toHaveLength(1);
  expect(tasks.json().tasks[0].status).toBe('completed');
  const again = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'pg-1' },
  });
  expect(again.json().duplicate).toBe(true);
  const messages = await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1&after=0' });
  expect(messages.json().messages.filter((message: { clientMessageId: string }) => message.clientMessageId === 'pg-1')).toHaveLength(1);
  expect(messages.json().messages.some((message: { body: string }) => message.body === '询价草稿已整理')).toBe(true);
  await app.close();
});

it('a repeated report client id does not add a second transcript row', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const posted = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'dedup-assign' },
  });
  const taskId = posted.json().task.id as string;
  const headers = { 'x-user-id': 'user-sales', 'x-roles': 'employee', 'x-projects': 'p1' };
  const first = await app.inject({
    method: 'POST',
    url: `/api/v1/room/tasks/${taskId}/report`,
    headers,
    payload: { body: '询价草稿已整理', clientMessageId: 'dedup-report' },
  });
  const second = await app.inject({
    method: 'POST',
    url: `/api/v1/room/tasks/${taskId}/report`,
    headers,
    payload: { body: '另一段正文', clientMessageId: 'dedup-report' },
  });
  expect(second.statusCode).toBe(200);
  expect(second.json().id).toBe(first.json().id);
  const messages = await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1&after=0' });
  expect(messages.json().messages.filter((message: { clientMessageId: string }) => message.clientMessageId === 'dedup-report')).toHaveLength(1);
  const stream = await app.inject({
    method: 'GET',
    url: `/api/v1/room/stream?roomId=room-1&after=${posted.json().message.seq}`,
  });
  expect(stream.headers['content-type']).toContain('text/event-stream');
  expect(stream.body.match(/"clientMessageId":"dedup-report"/g)).toHaveLength(1);
  expect(stream.body).toContain(`id: ${first.json().seq}\n`);
  await app.close();
});

it('a report from anyone but the assignee is refused and does not enter the transcript', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const posted = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    payload: { roomId: 'room-1', projectId: 'p1', body: '@销售员工 整理询价草稿', clientMessageId: 'assignee-assign' },
  });
  const taskId = posted.json().task.id as string;
  const refused = await app.inject({
    method: 'POST',
    url: `/api/v1/room/tasks/${taskId}/report`,
    headers: { 'x-user-id': 'user-ops', 'x-roles': 'employee', 'x-projects': 'p1' },
    payload: { body: '不是我的任务', clientMessageId: 'assignee-wrong' },
  });
  expect(refused.statusCode).toBe(403);
  expect(refused.json().error).toBe('not_assignee');
  const messages = await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1&after=0' });
  expect(messages.json().messages.some((message: { clientMessageId: string }) => message.clientMessageId === 'assignee-wrong')).toBe(false);
  const tasks = await app.inject({
    method: 'GET',
    url: '/api/v1/room/tasks',
    headers: { 'x-user-id': 'user-sales', 'x-roles': 'employee', 'x-projects': 'p1' },
  });
  expect(tasks.json().tasks[0].status).toBe('assigned');
  await app.close();
});

it('roster, cancel and review answer by who is asking; a task someone cannot see is 404 for them', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const owner = { 'x-user-id': 'user-owner', 'x-roles': 'owner' };
  const sales = { 'x-user-id': 'user-sales', 'x-roles': 'employee' };
  const ops = { 'x-user-id': 'user-ops', 'x-roles': 'employee' };

  const all = await app.inject({ method: 'GET', url: '/api/v1/room/roster', headers: owner });
  expect(all.json().viewer).toEqual({ userId: 'user-owner', roles: ['owner'], owner: true });
  expect(all.json().employees.map((employee: { id: string }) => employee.id)).toEqual(['emp-sales', 'emp-ops']);
  const mine = await app.inject({ method: 'GET', url: '/api/v1/room/roster', headers: sales });
  expect(mine.json().viewer.owner).toBe(false);
  expect(mine.json().employees.map((employee: { id: string }) => employee.id)).toEqual(['emp-sales', 'emp-ops']); // everyone sees the whole team

  const posted = await app.inject({
    method: 'POST', url: '/api/v1/room/messages', headers: owner,
    payload: { roomId: 'room-1', body: '@销售员工 整理询价草稿', clientMessageId: 'act-1' },
  });
  const taskId = posted.json().task.id as string;
  const call = (action: string, headers: Record<string, string>, clientMessageId: string) =>
    app.inject({ method: 'POST', url: `/api/v1/room/tasks/${taskId}/${action}`, headers, payload: { clientMessageId } });

  expect((await call('review', owner, 'rv-0')).json()).toEqual({ error: 'not_reported' });
  expect((await call('cancel', ops, 'cx-0')).statusCode).toBe(404);
  expect((await call('review', ops, 'rv-1')).statusCode).toBe(404);
  expect((await call('cancel', sales, 'cx-1')).statusCode).toBe(403); // the assignee sees it but did not ask for it
  expect((await app.inject({ method: 'POST', url: `/api/v1/room/tasks/${taskId}/cancel`, headers: owner, payload: {} })).statusCode).toBe(400);

  await app.inject({ method: 'POST', url: `/api/v1/room/tasks/${taskId}/report`, headers: sales, payload: { body: '询价草稿已整理', clientMessageId: 'rp-1' } });
  expect((await call('cancel', owner, 'cx-2')).statusCode).toBe(409); // reported work is completed, not cancelled
  const reviewAfterReport = await call('review', owner, 'rv-2');
  expect(reviewAfterReport.statusCode).toBe(409);
  expect(reviewAfterReport.json()).toEqual({ error: 'task_closed' });
  const closed = await app.inject({ method: 'POST', url: `/api/v1/room/tasks/${taskId}/report`, headers: sales, payload: { body: '再报一次', clientMessageId: 'rp-2' } });
  expect(closed.statusCode).toBe(409);
  expect(closed.json()).toEqual({ error: 'task_closed' });

  const other = await app.inject({ method: 'GET', url: '/api/v1/room/tasks?roomId=room-2', headers: owner });
  expect(other.json().tasks).toEqual([]);
  await app.close();
});

it('run link, contract and resume answer by who is asking, and a run that does not exist is not linked', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const owner = { 'x-user-id': 'user-owner', 'x-roles': 'owner' };
  const sales = { 'x-user-id': 'user-sales', 'x-roles': 'employee' };
  const ops = { 'x-user-id': 'user-ops', 'x-roles': 'employee' };
  const posted = await app.inject({ method: 'POST', url: '/api/v1/room/messages', headers: owner, payload: { roomId: 'room-1', body: '@销售员工 请登记付款 INV-101', clientMessageId: 'c-run' } });
  const id = posted.json().task.id as string;

  expect((await app.inject({ method: 'POST', url: `/api/v1/room/tasks/${id}/run`, headers: owner, payload: { runId: 'run_missing' } })).json()).toEqual({ error: 'run_not_found' });
  expect((await app.inject({ method: 'POST', url: `/api/v1/room/tasks/${id}/run`, headers: ops, payload: { runId: 'run_missing' } })).statusCode).toBe(404);
  const contract = (headers: Record<string, string>, criteria: string, clientMessageId: string) =>
    app.inject({ method: 'POST', url: `/api/v1/room/tasks/${id}/contract`, headers, payload: { criteria, clientMessageId } });
  expect((await contract(sales, '核对金额', 'k1')).statusCode).toBe(403); // the assignee did not ask for the work
  expect((await contract(ops, '核对金额', 'k2')).statusCode).toBe(404);
  expect((await contract(owner, '', 'k3')).json()).toEqual({ error: 'invalid_contract' });
  const saved = await contract(owner, '核对金额', 'k4');
  expect(saved.json()).toMatchObject({ task: { contract: { version: 1 } }, retiredApprovals: [] });
  expect((await contract(owner, '核对金额', 'k5')).json()).toEqual({ error: 'contract_unchanged' });
  expect((await app.inject({ url: `/api/v1/room/tasks/${id}/outcome`, headers: owner })).json()).toMatchObject({ contract: { version: 1 }, outcome: null });
  expect((await app.inject({ url: `/api/v1/room/tasks/${id}/outcome`, headers: ops })).statusCode).toBe(404);
  const resume = await app.inject({ method: 'POST', url: `/api/v1/room/tasks/${id}/resume`, headers: owner, payload: { clientMessageId: 'r1' } });
  expect(resume.json()).toEqual({ error: 'not_waiting' }); // the employee is online; nothing to resume
  await app.close();
});

it('rejects a gap-fill cursor that is not a whole message sequence', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const posted = await app.inject({
    method: 'POST',
    url: '/api/v1/room/messages',
    headers: { 'x-user-id': 'user-owner', 'x-roles': 'owner' },
    payload: { roomId: 'room-1', body: '你好', clientMessageId: 'cursor-1' },
  });
  expect(posted.statusCode).toBe(200);
  for (const after of ['foo', '-1', '1.5']) {
    const messages = await app.inject({ method: 'GET', url: `/api/v1/room/messages?roomId=room-1&after=${after}` });
    expect(messages.statusCode).toBe(400);
    expect(messages.json().error).toBe('bad_cursor');
    const stream = await app.inject({ method: 'GET', url: `/api/v1/room/stream?roomId=room-1&after=${after}` });
    expect(stream.statusCode).toBe(400);
    expect(stream.json().error).toBe('bad_cursor');
  }
  const caughtUp = await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1&after=0' });
  expect(caughtUp.statusCode).toBe(200);
  expect(caughtUp.json().messages.length).toBeGreaterThan(0);
  await app.close();
});

interface StoredMessage {
  id: string;
  seq: number;
  tenant_id: string;
  room_id: string;
  author: string;
  body: string;
  client_message_id: string;
  mentions: string[];
  task_ids: string[];
  sent_at?: string | null;
  awaiting?: unknown;
}

interface StoredTask {
  id: string;
  tenant_id: string;
  room_id: string;
  project_id: string | null;
  message_id: string;
  assignee_user_id: string;
  employee_id: string;
  title: string;
  status: string;
  waiting_reason: string | null;
}

function memoryRoomDb() {
  const messages: StoredMessage[] = [];
  const tasks: StoredTask[] = [];
  const members: Array<{ tenant_id: string; room_id: string; user_id: string }> = [];
  const rooms: Array<Record<string, unknown> & { tenant_id: string; id: string }> = [];
  return {
    async query<T>(sql: string, params: readonly unknown[]): Promise<{ rows: T[] }> {
      if (sql === UPSERT_MESSAGE_SQL) {
        const row: StoredMessage = {
          id: String(params[0]),
          seq: Number(params[1]),
          tenant_id: String(params[2]),
          room_id: String(params[3]),
          author: String(params[4]),
          body: String(params[5]),
          client_message_id: String(params[6]),
          mentions: JSON.parse(String(params[7])) as string[],
          task_ids: JSON.parse(String(params[8])) as string[],
          sent_at: params[11] == null ? null : String(params[11]),
          awaiting: params[12] == null ? null : JSON.parse(String(params[12])) as unknown,
        };
        const existing = messages.findIndex((item) => item.room_id === row.room_id && item.client_message_id === row.client_message_id);
        // The primary key, as Postgres keeps it: one id is one message.
        if (existing < 0 && messages.some((item) => item.tenant_id === row.tenant_id && item.id === row.id)) {
          throw Object.assign(new Error('duplicate key value violates unique constraint "room_messages_pkey"'), { code: '23505' });
        }
        if (existing >= 0) messages[existing] = { ...messages[existing]!, task_ids: row.task_ids, awaiting: row.awaiting };
        else messages.push(row);
        return { rows: [] };
      }
      if (sql === UPSERT_TASK_SQL) {
        const row: StoredTask = {
          id: String(params[0]),
          tenant_id: String(params[1]),
          room_id: String(params[2]),
          project_id: params[3] == null ? null : String(params[3]),
          message_id: String(params[4]),
          assignee_user_id: String(params[5]),
          employee_id: String(params[6]),
          title: String(params[7]),
          status: String(params[8]),
          waiting_reason: params[9] == null ? null : String(params[9]),
        };
        const existing = tasks.findIndex((item) => item.id === row.id);
        if (existing >= 0) tasks[existing] = row;
        else tasks.push(row);
        return { rows: [] };
      }
      if (sql === UPSERT_MEMBER_SQL) {
        const tenantId = String(params[0]);
        const roomId = String(params[1]);
        const userId = String(params[2]);
        if (!members.some((item) => item.tenant_id === tenantId && item.room_id === roomId && item.user_id === userId)) members.push({ tenant_id: tenantId, room_id: roomId, user_id: userId });
        return { rows: [] };
      }
      if (sql === UPSERT_ROOM_SQL) {
        const row = {
          tenant_id: String(params[0]), id: String(params[1]), name: String(params[2]), purpose: String(params[3]),
          employee_ids: params[4] == null ? null : JSON.parse(String(params[4])) as string[],
          member_user_ids: JSON.parse(String(params[5])) as string[],
          created_by: String(params[6]), created_at: String(params[7]), archived_at: params[8] == null ? null : String(params[8]),
        };
        const existing = rooms.findIndex((item) => item.tenant_id === row.tenant_id && item.id === row.id);
        if (existing >= 0) rooms[existing] = { ...row, created_by: rooms[existing]!.created_by, created_at: rooms[existing]!.created_at };
        else rooms.push(row);
        return { rows: [] };
      }
      if (sql === LOAD_ROOMS_SQL) return { rows: rooms.filter((row) => row.tenant_id === params[0]) as unknown as T[] };
      if (sql === LOAD_ROOM_TENANTS_SQL) return { rows: [...new Set([...messages, ...tasks, ...members, ...rooms].map((row) => row.tenant_id))].map((tenant_id) => ({ tenant_id })) as T[] };
      if (sql === LOAD_MESSAGES_SQL) return { rows: messages.filter((row) => row.tenant_id === params[0]).sort((a, b) => a.seq - b.seq) as T[] };
      if (sql === LOAD_TASKS_SQL) return { rows: tasks.filter((row) => row.tenant_id === params[0]) as T[] };
      if (sql === LOAD_MEMBERS_SQL) return { rows: members.filter((row) => row.tenant_id === params[0]) as T[] };
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

it('does not confirm a failed save and lets the same client message be retried', async () => {
  const store = memoryRoomDb();
  let available = false;
  bindRoomStore({ query: (sql, params) => available ? store.query(sql, params) : Promise.reject(new Error('save unavailable')) });
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const send = () => app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: {
    roomId: 'room-1', body: '@销售运营 核对询价', clientMessageId: 'save-retry',
  } });
  expect((await send()).statusCode).toBe(500);
  available = true;
  const retried = await send();
  expect(retried.statusCode).toBe(200);
  expect(retried.json()).toMatchObject({ received: true, duplicate: true });
  expect(roomState.current.eventsAfter('room-1', 0, { userId: 'owner', roles: ['owner'], projectScopes: [] })
    .filter((m) => m.clientMessageId === 'save-retry')).toHaveLength(1);
});

it('a message is confirmed at once while Super Agent is still thinking; its answer and task follow', async () => {
  let decide!: (value: { employeeId: string; work: string }) => void;
  bindRoomBrain({ understand: () => new Promise((resolve) => { decide = resolve; }) });
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const sent = await app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body: '帮我整理询价草稿', clientMessageId: 'slow-1' } });
  expect(sent.statusCode).toBe(200);
  expect(sent.json()).toMatchObject({ reply: null, task: null, awaiting: true });
  const before = await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' });
  expect(before.json().messages.map((m: { body: string }) => m.body)).toEqual(['帮我整理询价草稿']);

  decide({ employeeId: 'emp-sales', work: '整理询价草稿' });
  await expect.poll(async () => (await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages.length).toBe(2);
  const after = (await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages;
  expect(after[1]).toMatchObject({ authorUserId: 'super-agent', clientMessageId: `reply:${sent.json().message.id}` });
  expect(after[1].body).toContain('整理询价草稿');
  const tasks = (await app.inject({ method: 'GET', url: '/api/v1/room/tasks?roomId=room-1' })).json().tasks;
  expect(tasks).toHaveLength(1);

  // The same client id again is the same message: no second answer.
  const again = await app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body: '帮我整理询价草稿', clientMessageId: 'slow-1' } });
  expect(again.json().duplicate).toBe(true);
  expect(roomState.current.answerDeferred(sent.json().message.id, null)).toBeNull();
});

it('confirms receipt, makes one bounded model call, and leaves the message visibly awaiting clarification', async () => {
  let calls = 0;
  // The model's own deadline (45 s in service) is shortened here; a model that never answers still ends in a reply.
  bindRoomBrain({ understand: () => { calls++; return new Promise(() => {}); } }, null, 200);
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const send = () => app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: {
    roomId: 'room-1', body: '看一下刚才那件事', clientMessageId: 'timed-route',
  } });
  const sent = await send();
  expect(sent.json()).toMatchObject({ received: true, awaiting: true, task: null });
  expect((await send()).json()).toMatchObject({ duplicate: true, received: true });
  await expect.poll(async () => {
    const messages = (await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages;
    return messages.find((m: { clientMessageId: string }) => m.clientMessageId === 'reply:' + sent.json().message.id)?.body;
  }, { timeout: 6500 }).toContain('待确认分派');
  expect(calls).toBe(1);
}, 8000);

it('a message Super Agent was still reading when the server restarted (a deploy) is read again and answered', async () => {
  const db = memoryRoomDb();
  bindRoomStore(db);
  // The model is still thinking when the process stops: no answer ever comes from it.
  bindRoomBrain({ understand: () => new Promise(() => {}) });
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const sent = await app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body: '按这个方案拆分任务，分给员工干活', clientMessageId: 'deploy-1' } });
  expect(sent.json()).toMatchObject({ reply: null, task: null, awaiting: true });

  // The new process: the room comes back from the rows, and Super Agent reads the message again.
  let read = '';
  bindRoomBrain({ understand: async (input) => { read = input.body; return { employeeId: 'emp-sales', work: '拆分方案里的任务' }; } });
  roomState.current = createCommandRoom(EMPLOYEES);
  await hydrateRoom();
  expect(await answerAwaiting()).toBe(1);
  expect(read).toBe('按这个方案拆分任务，分给员工干活');
  const after = (await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages;
  expect(after.map((m: { clientMessageId: string }) => m.clientMessageId)).toEqual(['deploy-1', `reply:${sent.json().message.id}`]);
  expect((await app.inject({ method: 'GET', url: '/api/v1/room/tasks?roomId=room-1' })).json().tasks).toHaveLength(1);

  // Answered once: another restart does not answer it again.
  roomState.current = createCommandRoom(EMPLOYEES);
  await hydrateRoom();
  expect(await answerAwaiting()).toBe(0);
  expect((await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages).toHaveLength(2);
});

it('a message left unanswered too long ago is not answered after a restart', async () => {
  bindRoomStore(memoryRoomDb());
  bindRoomBrain({ understand: () => new Promise(() => {}) });
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  await app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body: '帮我整理询价草稿', clientMessageId: 'old-1' } });
  let asked = 0;
  bindRoomBrain({ understand: async () => { asked += 1; return { employeeId: 'emp-sales', work: '整理询价草稿' }; } });
  roomState.current = createCommandRoom(EMPLOYEES);
  await hydrateRoom();
  expect(await answerAwaiting(Date.now() + 2 * 60 * 60_000)).toBe(0);
  expect(asked).toBe(0);
  expect(roomState.current.awaitingAnswers()).toHaveLength(0);
});

it('asked to divide the work among the employees, Super Agent never stays silent', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const send = async (body: string, id: string) => (await app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } })).json();
  const said = async () => (await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages
    .filter((m: { authorUserId: string }) => m.authorUserId === 'super-agent').map((m: { body: string }) => m.body);

  // The first model request explicitly asks for a split.
  const asked: string[] = [];
  bindRoomBrain({ understand: async (input) => {
    asked.push(input.body);
    expect(input.divide).toBe(true);
    return { team: [{ employeeId: 'emp-sales', work: '做方案第一部分' }, { employeeId: 'emp-ops', work: '做方案第二部分' }] };
  } });
  await send('可以就按这个方案把，你拆分下任务 把任务平均分配给数字员工让他们干活', 'split-1');
  await expect.poll(async () => (await said()).length).toBe(1);
  expect(asked).toHaveLength(1);
  expect((await said())[0]).toContain('已分给 2 位数字员工');
  expect((await app.inject({ method: 'GET', url: '/api/v1/room/tasks?roomId=room-1' })).json().tasks).toHaveLength(2);

  // Still nothing: it says so instead of saying nothing.
  bindRoomBrain({ understand: async () => ({ silent: true }) });
  await send('按这个方案分工，分给大家去做', 'split-2');
  await expect.poll(async () => (await said()).length).toBe(2);
  expect((await said())[1]).toContain('没能拆出来');

  // "pass" with no one named reaches no one: answered by the fixed rules, not left unanswered.
  bindRoomBrain({ understand: async () => ({ pass: true }) });
  await send('这个怎么样', 'pass-1');
  await expect.poll(async () => (await said()).length).toBe(3);
});

it('a deploy: the old server still writing does not make the new one fail to save, and what it wrote is taken in', async () => {
  const db = memoryRoomDb();
  bindRoomStore(db);
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const send = (body: string, id: string) => app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } });
  expect((await send('@销售员工 整理询价草稿', 'before-1')).statusCode).toBe(200);
  const tenantId = (await loadRoomTenants(db))[0]!;

  // The old server, as it stands; then the new one starts and loads the same rows.
  const old = CommandRoom.restore(EMPLOYEES, await loadRoomRows(db, tenantId));
  roomState.current = createCommandRoom(EMPLOYEES);
  await hydrateRoom();
  // An employee's computer still reports to the old server, which saves it under the next number.
  const task = old.listTasks({ userId: 'user-sales', roles: ['employee'], projectScopes: [] })[0]!;
  old.report(task.id, 'user-sales', '询价草稿已整理', 'report-old');
  await saveRoomRows(db, old.snapshot(), tenantId);

  // The new server takes a message: it is saved (it used to be refused: the same number as the old server's report).
  const sent = await send('@销售员工 再整理一份报价', 'after-1');
  expect(sent.statusCode).toBe(200);
  expect(sent.json().message.id).not.toBe(old.snapshot().messages.at(-1)!.id);
  // ... and saving it left the old server's finished task alone.
  expect((await loadRoomRows(db, tenantId)).tasks.find((item) => item.id === task.id)?.status).toBe('completed');

  // Once the old server is gone, what it saved shows here too, in order, and its task is finished here as well.
  expect(await catchUpRoom()).toBeGreaterThan(0);
  const bodies = (await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages.map((m: { body: string }) => m.body);
  expect(bodies).toEqual(['@销售员工 整理询价草稿', '询价草稿已整理', '@销售员工 再整理一份报价']);
  const tasks = (await app.inject({ method: 'GET', url: '/api/v1/room/tasks?roomId=room-1' })).json().tasks;
  expect(tasks.find((item: { id: string }) => item.id === task.id).status).toBe('completed');
  expect(await catchUpRoom()).toBe(0);
  // A later save here keeps it finished.
  expect((await send('@销售员工 第三件事', 'after-2')).statusCode).toBe(200);
  expect((await loadRoomRows(db, tenantId)).tasks.find((item) => item.id === task.id)?.status).toBe('completed');
});

it('a question about a numbered task is answered from the task, never turned into a new task', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const send = async (body: string, id: string) => (await app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } })).json();
  const made = await send('@销售员工 整理询价草稿', 'q1');
  const n = made.task.id.replace('task_', '');
  const asked = await send(`T-${n}是什么任务？`, 'q2');
  expect(asked.task).toBeNull();
  expect(asked.reply.body).toContain(`T-${n}：整理询价草稿`);
  expect(asked.reply.body).toContain('负责：@销售员工');
  expect((await send(`t${n} 怎么样了`, 'q3')).reply.body).toContain('状态：');
  expect((await send('T-999是什么任务？', 'q4')).reply.body).toContain('我看不到 T-999');
  expect((await send(`对 t${n}`, 'q5')).reply.body).not.toContain(`T-${n}：`); // not a question: not this path
  const tasks = (await app.inject({ method: 'GET', url: '/api/v1/room/tasks?roomId=room-1' })).json().tasks;
  expect(tasks).toHaveLength(1);
});

it('"测试，请忽略", thanks, "收到" and a greeting get the short fixed reply only when no model can be reached', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const send = async (body: string, id: string) => (await app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } })).json();
  for (const [body, reply] of [['测试，请忽略', '好的，这条不用处理。'], ['test', '好的，这条不用处理。'], ['请忽略', '好的，这条不用处理。'], ['谢谢！', '不客气。'], ['收到', '好的。'], ['你好', '你好！']] as const) {
    const sent = await send(body, `s-${body}`);
    expect(sent.task).toBeNull();
    expect(sent.reply.body).toContain(reply);
  }
});

it('with a model, small talk is read like any other message: Super Agent answers it from the conversation', async () => {
  const heard: string[] = [];
  bindRoomBrain({ understand: async (input) => { heard.push(input.body); return { answer: '不客气，有事随时叫我。' }; } });
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const send = async (body: string, id: string) => (await app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } })).json();
  const reply = async (id: string) => ((await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages as Array<{ clientMessageId: string; body: string }>)
    .find((message) => message.clientMessageId === `reply:${id}`)?.body;
  for (const body of ['谢谢！', '好', '你好', '进度怎么样', '继续']) {
    const sent = await send(body, `m-${body}`);
    expect(sent).toMatchObject({ received: true, awaiting: true, task: null });
    await expect.poll(() => reply(sent.message.id)).toBe('不客气，有事随时叫我。');
  }
  expect(heard).toEqual(['谢谢！', '好', '你好', '进度怎么样', '继续']);
});

it('"好" right after an employee posted a plan with a division of work becomes a task for each employee in it', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const post = (body: string, id: string) => app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } });
  const tasks = async () => (await app.inject({ method: 'GET', url: '/api/v1/room/tasks?roomId=room-1' })).json().tasks as Array<{ id: string; employeeId: string; title: string }>;
  const first = (await post('@销售员工 出一个短视频方案', 'plan-1')).json().task;
  roomState.current.report(first.id, 'user-sales', '我建议做 20 秒竖屏短视频。分工建议：@销售员工 负责脚本和剪辑，@运营员工 负责账号运营和发布。', 'plan-report');

  // The person who runs the group is answered like anyone else, and the conversation reaches the model.
  let seen: { body: string; history: string[] } | null = null;
  bindRoomBrain({ understand: async (input) => {
    seen = { body: input.body, history: input.history.map((item) => item.text) };
    return { team: [
      { employeeId: 'emp-sales', work: '写 20 秒竖屏短视频的脚本并完成剪辑', doneWhen: '成片发到群里' },
      { employeeId: 'emp-ops', work: '负责短视频的账号运营和发布', doneWhen: '发布链接发到群里' },
    ] };
  } });
  expect((await post('好', 'plan-yes')).json()).toMatchObject({ received: true, awaiting: true });
  await expect.poll(async () => (await tasks()).length).toBe(3);
  const made = (await tasks()).filter((task) => task.id !== first.id);
  expect(made.map((task) => task.employeeId).sort()).toEqual(['emp-ops', 'emp-sales']);
  expect(seen!.body).toBe('好');
  expect(seen!.history.join('\n')).toContain('分工建议');
  const said = (await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages.map((m: { body: string }) => m.body).join('\n');
  expect(said).not.toContain('待确认分派');
  expect(said).not.toContain('好的。');
});

it('words that name no one, said right after an employee reported, go to that employee when reading them gave nothing', async () => {
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const post = (body: string, id: string) => app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } });
  const tasks = async () => (await app.inject({ method: 'GET', url: '/api/v1/room/tasks?roomId=room-1' })).json().tasks as Array<{ id: string; employeeId: string; title: string }>;
  const first = (await post('@销售员工 写一份活动接龙文案，先发给董事会审阅', 'ls-1')).json().task;
  roomState.current.report(first.id, 'user-sales', '文案已发到董事会群审阅，还没有发到应用交流群。', 'ls-report');

  // The model has nothing to say about it (or was too slow): the fixed "待确认分派" used to be the answer.
  bindRoomBrain({ understand: async () => null });
  const sent = (await post('可以，发到应用交流群里吧，正式发了', 'ls-2')).json();
  expect(sent).toMatchObject({ received: true, awaiting: true });
  await expect.poll(async () => (await tasks()).length).toBe(2);
  const made = (await tasks()).find((task) => task.id !== first.id)!;
  expect(made).toMatchObject({ employeeId: 'emp-sales' });
  expect(made.title).toContain('正式发了');
  const said = (await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages.map((m: { body: string }) => m.body).join('\n');
  expect(said).not.toContain('待确认分派');
});

it('"@员工" alone, right after Super Agent asked whom a message was for, hands that message to the employee', async () => {
  bindRoomBrain({ understand: async () => null });
  const app = Fastify();
  await app.register(roomModule, { prefix: '/api/v1/room' });
  const post = (body: string, id: string) => app.inject({ method: 'POST', url: '/api/v1/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } });
  const messages = async () => (await app.inject({ method: 'GET', url: '/api/v1/room/messages?roomId=room-1' })).json().messages as Array<{ body: string }>;
  await post('把本周的询价整理成周报', 'bm-1');
  await expect.poll(async () => (await messages()).at(-1)!.body).toContain('待确认分派');

  const named = (await post('@销售员工', 'bm-2')).json();
  expect(named.task).toMatchObject({ employeeId: 'emp-sales' });
  expect(named.task.title).toContain('把本周的询价整理成周报');

  // With nothing waiting to be placed, the name alone still asks after the employee.
  const asked = (await post('@销售员工', 'bm-3')).json();
  expect(asked.task).toBeNull();
  expect(asked.reply.body).toContain('@销售员工');
});
