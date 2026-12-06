import Fastify from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import { setFallbackTenant } from '../../tenancy.js';
import { registerWorker, resetWorkers, workerLinkModule, workersState } from '../workers/index.js';
import { asksRetryLast } from './intent.js';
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

type LinkEvent = { seq: number; kind: string; payload: { roomTaskId?: string } };

async function setup(user: { userId: string; roles: ('owner' | 'employee')[]; projectScopes: string[] } = owner) {
  const now = Date.now();
  workersState.now = () => now;
  const link = await registerWorker(workersState.registry, {
    tenantId, name: 'This computer', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId: 'p-folder', employeeId }] },
  }, now);
  await workersState.registry.heartbeat(link.worker.id, now, {});
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, ...user }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const post = async (roomId: string, body: string, clientMessageId: string, followupTo?: string) => (await app.inject({
    method: 'POST', url: '/room/messages', payload: { roomId, body, clientMessageId, ...(followupTo ? { followupTo } : {}) },
  })).json();
  // Link reads on from the last event it has, as it does on the computer.
  let cursor = 0;
  const poll = async (): Promise<LinkEvent[]> => {
    const events: LinkEvent[] = (await app.inject({
      method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + link.token }, payload: { waitMs: 0, since: cursor },
    })).json().events;
    cursor = Math.max(cursor, ...events.map((event) => event.seq));
    return events;
  };
  const direct = (await app.inject({ method: 'POST', url: '/room/direct', payload: { employeeId } })).json().room.id as string;
  const started = (runId: string) => app.inject({ method: 'POST', url: `/link/room-tasks/${encodeURIComponent(runId)}/progress`, headers: { authorization: 'Bearer ' + link.token }, payload: { body: 'Link received the task.' } });
  return { app, post, poll, direct, started };
}

it('"继续" means the task in hand, like "再试一次"', () => {
  for (const text of ['继续', '继续啊', '继续吧', '接着做', '你继续', '继续做下去']) expect(asksRetryLast(text), text).toBe(true);
  for (const text of ['继续整理报表', '继续登录 GitHub', '接着把第二页也做了']) expect(asksRetryLast(text), text).toBe(false);
});

it('in a one-to-one chat what is said while the employee works goes to that task, and the run starts again with it', async () => {
  const s = await setup();
  const first = await s.post(s.direct, '刷新qr码 过期了', 'm1');
  expect(first.task).toBeTruthy();
  expect((await s.poll()).map((event) => [event.kind, event.payload.roomTaskId])).toEqual([['wake', first.task.id]]);
  expect((await s.started(first.task.id)).statusCode).toBe(200);

  const second = await s.post(s.direct, '我说qr码过期了 你再刷新下', 'm2');
  // No second task behind the first, and nobody answers for the employee.
  expect(second.task).toBeNull();
  expect(second.reply).toBeNull();
  const tasks = roomState.current.listTasks(owner, s.direct);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]!.notes).toEqual(['我说qr码过期了 你再刷新下']);
  // The computer is told to stop the run it has, then gets the task again with what was added.
  const events = (await s.poll()).map((event) => [event.kind, event.payload.roomTaskId]);
  expect(events).toEqual([['cancel', first.task.id], ['wake', `${first.task.id}~r1`]]);
  expect(roomState.current.dispatchPrompt(tasks[0]!)).toContain('你再刷新下');
});

it('"继续啊" as a follow-up sends that task again: no new task, no "outside your project"', async () => {
  // A member with a project scope: the task's project is the folder on the computer, which is none of theirs to name.
  const member = { userId: 'member-1', roles: ['employee' as const], projectScopes: ['p-theirs'] };
  const s = await setup(member);
  const first = await s.post(s.direct, '刷新qr码 过期了', 'm1');
  await s.poll();
  const again = await s.post(s.direct, '继续啊', 'm2', first.task.id);
  expect(again.task).toBeNull();
  expect(again.reply).toBeNull();
  expect(roomState.current.listTasks(member, s.direct)).toHaveLength(1);
  expect((await s.poll()).map((event) => event.kind)).toEqual(['cancel', 'wake']);
});

it('a task cancelled in the room stops on the computer', async () => {
  const s = await setup();
  const { task } = await s.post(s.direct, '整理询价草稿', 'm1');
  await s.poll();
  const cancelled = await s.app.inject({ method: 'POST', url: `/room/tasks/${task.id}/cancel`, payload: { clientMessageId: 'c1' } });
  expect(cancelled.statusCode).toBe(200);
  expect((await s.poll()).map((event) => [event.kind, event.payload.roomTaskId])).toEqual([['cancel', task.id]]);
  // With nothing in hand, the next message is a task of its own.
  const next = await s.post(s.direct, '列出项目文件', 'm2');
  expect(next.task).toBeTruthy();
  expect(next.task.id).not.toBe(task.id);
});
