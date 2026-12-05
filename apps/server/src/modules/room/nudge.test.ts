import Fastify from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import { setFallbackTenant } from '../../tenancy.js';
import { registerWorker, resetWorkers, resolveRoomDispatch, workerLinkModule, workersState } from '../workers/index.js';
import { askedTaskNumber, complainsNotDone } from './intent.js';
import { bindRoomBrain, bindRoomStore, createCommandRoom, roomModule, roomState } from './index.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
setFallbackTenant(tenantId);
const employeeId = 'emp-sales';
const owner = { userId: 'owner', roles: ['owner' as const], projectScopes: [] };

beforeEach(() => {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  roomState.current = createCommandRoom([{ id: employeeId, name: '销售获客', ownerUserId: 'sales-user', status: 'active' }]);
});

it('reads a message that chases an earlier task as being about that task, not as new work', () => {
  expect(askedTaskNumber('任务t296啊 你没有完成啊')).toBe(296);
  expect(askedTaskNumber('任务 296 怎么还没好')).toBe(296);
  expect(askedTaskNumber('T-12 结果呢')).toBe(12);
  expect(askedTaskNumber('t5 怎么样了')).toBe(5);
  expect(complainsNotDone('任务t296啊 你没有完成啊')).toBe(true);
  expect(complainsNotDone('怎么还没好')).toBe(true);
  // New work that mentions a task number is still work.
  expect(askedTaskNumber('把 T-5 的报价翻译成英文')).toBeNull();
  expect(complainsNotDone('把 T-5 的报价翻译成英文')).toBe(false);
});

it('answers a nudge about a task with its state and sends it again, instead of making a new task', async () => {
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, ...owner }; });
  await app.register(roomModule, { prefix: '/room' });
  const post = (body: string, clientMessageId: string, followupTo?: string) => app.inject({
    method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body, clientMessageId, ...(followupTo ? { followupTo } : {}) },
  });
  const { task } = (await post('@销售获客 列下你文件夹的文件', 'ask-1')).json();
  expect(task).toBeTruthy();
  const n = task.id.replace('task_', '');

  const nudge = (await post(`任务t${n}啊 你没有完成啊`, 'nudge-1')).json();
  expect(nudge.task).toBeNull();
  expect(nudge.reply.body).toContain(`T-${n}：列下你文件夹的文件`);
  // The same nudge sent as a follow-up on the task is answered too, not turned into a follow-up task.
  const followup = (await post('你怎么还没做完', 'nudge-2', task.id)).json();
  expect(followup.task).toBeNull();
  expect(followup.reply.body).toContain(`T-${n}`);
  expect(roomState.current.listTasks(owner)).toHaveLength(1);
  // Something added to a task that is still open goes onto that task, which is sent again: no second task.
  const more = (await post('再把结果整理成表格', 'more-1', task.id)).json();
  expect(more.task).toBeNull();
  expect(more.reply.body).toContain('没有新建任务');
  const tasks = roomState.current.listTasks(owner);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]!.notes).toEqual(['再把结果整理成表格']);
  expect(roomState.current.dispatchPrompt(tasks[0]!)).toContain('再把结果整理成表格');
  // A question about the task is conversation for its employee: a turn, not a task on the board.
  const asked = (await post('这个大概要多久？', 'ask-2', task.id)).json();
  expect(asked.task.turn).toBe('chat');
  expect(roomState.current.boardTasks(owner)).toHaveLength(1);
});

it('sends a task to the bound computer that is connected, not to an old pairing that is offline', async () => {
  const now = Date.now();
  workersState.now = () => now;
  const old = await registerWorker(workersState.registry, {
    tenantId, name: 'Old pairing', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId: 'p-old', employeeId }] },
  }, now - 3 * 24 * 3600_000);
  const current = await registerWorker(workersState.registry, {
    tenantId, name: 'This computer', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId: 'p-new', employeeId }] },
  }, now);
  await workersState.registry.heartbeat(old.worker.id, now - 3 * 24 * 3600_000, {});
  await workersState.registry.heartbeat(current.worker.id, now, {});
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, ...owner }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const { task } = (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@销售获客 列下你文件夹的文件', clientMessageId: 'ask-1' } })).json();

  // Pinned to the old pairing's project, the task still goes to the computer that is online.
  expect(await resolveRoomDispatch({ ...task, projectId: 'p-old' }, null)).toEqual({ workerId: current.worker.id, projectId: 'p-new' });
  expect(await resolveRoomDispatch({ ...task, projectId: null }, null)).toEqual({ workerId: current.worker.id, projectId: 'p-new' });
  const poll = await app.inject({ method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + current.token }, payload: { waitMs: 0 } });
  expect(poll.json().events.map((event: { payload: { roomTaskId: string } }) => event.payload.roomTaskId)).toEqual([task.id]);
  // With both offline and nothing to choose by, nothing is chosen.
  workersState.now = () => now + 7 * 24 * 3600_000;
  expect(await resolveRoomDispatch({ ...task, projectId: null }, null)).toBeUndefined();
  expect(await resolveRoomDispatch({ ...task, projectId: 'p-old' }, null)).toEqual({ workerId: old.worker.id, projectId: 'p-old' });
});
