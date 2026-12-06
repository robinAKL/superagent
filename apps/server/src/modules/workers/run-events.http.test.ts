import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import { setFallbackTenant } from '../../tenancy.js';
import { bindRoomBrain, bindRoomStore, roomModule, roomState, superviseRoom } from '../room/index.js';
import { CommandRoom, type EmployeeRef, type RoomTask } from '../room/room.js';
import { registerWorker, resetWorkers, workerLinkModule, workersModule, workersState } from './index.js';
import { RUN_REASON_LIMIT } from './run-events.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
setFallbackTenant(tenantId);
const projectId = 'project-a';
const employeeId = 'employee-a';
const owner = { userId: 'owner', roles: ['owner' as const], projectScopes: [] };
const MIN = 60_000;

let clock = Date.parse('2026-12-01T00:00:00Z');

async function setup() {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  workersState.now = () => clock;
  const employee: EmployeeRef = { id: employeeId, name: '销售获客', ownerUserId: 'sales-user', status: 'active' };
  roomState.current = new CommandRoom(() => [employee], () => new Date(clock));
  const { worker, token } = await registerWorker(workersState.registry, {
    tenantId, name: 'Robin PC', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, clock);
  const app: FastifyInstance = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, ...owner }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workersModule, { prefix: '/workers' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const auth = { authorization: 'Bearer ' + token };
  let cursor = 0;
  return {
    app, worker, auth,
    wakes: async () => {
      const events = (await app.inject({ method: 'POST', url: '/link/poll', headers: auth, payload: { since: cursor, waitMs: 0 } })).json().events as { seq: number; payload: Record<string, unknown> }[];
      cursor = events.at(-1)?.seq ?? cursor;
      return events.filter((event: unknown) => (event as { kind?: string }).kind === 'wake').map((event) => event.payload.roomTaskId);
    },
    post: async (body: string) => (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body, clientMessageId: `c${clock}` } })).json().task as RoomTask,
    update: (runId: string, action: 'progress' | 'report', body: string) =>
      app.inject({ method: 'POST', url: `/link/room-tasks/${encodeURIComponent(runId)}/${action}`, headers: auth, payload: { body } }),
    heartbeat: (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/link/heartbeat', headers: auth, payload }),
    /** Time passes while Link keeps its usual heartbeat (no busy flag in it). */
    later: async (ms: number) => {
      clock += ms;
      await app.inject({ method: 'POST', url: '/link/heartbeat', headers: auth, payload: {} });
    },
    runEvents: (events: unknown) => app.inject({ method: 'POST', url: '/link/run-events', headers: auth, payload: { events } }),
    task: (id: string) => roomState.current.task(id, owner),
    messages: () => roomState.current.eventsAfter('room-1', 0, owner).map((message) => message.body),
  };
}

const run = (runId: string, extra: Record<string, unknown> = {}) => ({
  kind: 'run', runId, projectId, agent: 'codex', startedAt: clock - 20_000, endedAt: clock, outcome: 'result', reason: null,
  exitCode: 0, reported: true, rejected: [], linkVersion: '0.1.19', ...extra,
});

beforeEach(() => { clock = Date.parse('2026-12-01T00:00:00Z'); });

it('keeps the runs Link reports for the admins, without anything but ids, codes, times and a short reason', async () => {
  const s = await setup();
  const accepted = await s.runEvents([
    run('task_7', { prompt: '列出你文件夹的文件', result: 'a.txt, b.txt', token: 'saw_secret' }),
    run('task_8~r2', { outcome: 'failure', reported: true, exitCode: 1, reason: 'Error: ' + 'x'.repeat(2_000) + ' sk-abcdefghijklmnop' }),
    { kind: 'error', at: clock, runId: 'task_8~r2', status: 503, code: null, reason: 'Worker API returned HTTP 503' },
    { kind: 'run', runId: '../../etc', outcome: 'result' },
    { kind: 'something' },
  ]);
  expect(accepted.statusCode).toBe(200);
  expect(accepted.json()).toEqual({ accepted: 3 });

  const listed = await s.app.inject({ method: 'GET', url: `/workers/${s.worker.id}/run-events` });
  expect(listed.statusCode).toBe(200);
  const events = listed.json().events as Array<Record<string, unknown>>;
  expect(events.map((event) => event.kind)).toEqual(['error', 'run', 'run']); // newest first
  const text = JSON.stringify(events);
  expect(text).not.toContain('列出你文件夹');
  expect(text).not.toContain('a.txt');
  expect(text).not.toContain('saw_secret');
  expect(text).not.toContain('sk-abcdefghijklmnop');
  expect((events[1]!.reason as string).length).toBe(RUN_REASON_LIMIT);
  expect(events[2]).toMatchObject({ runId: 'task_7', outcome: 'result', exitCode: 0, agent: 'codex', linkVersion: '0.1.19', receivedAt: clock });

  expect((await s.app.inject({ method: 'POST', url: '/link/run-events', headers: s.auth, payload: { events: 'x' } })).statusCode).toBe(400);
  expect((await s.app.inject({ method: 'POST', url: '/link/run-events', payload: { events: [] } })).statusCode).toBe(401);
});

it('keeps the newest 50 events per computer', async () => {
  const s = await setup();
  for (let i = 0; i < 6; i++) await s.runEvents(Array.from({ length: 10 }, (_, j) => run(`task_${i * 10 + j}`)));
  const events = (await s.app.inject({ method: 'GET', url: `/workers/${s.worker.id}/run-events` })).json().events as Array<{ runId: string }>;
  expect(events).toHaveLength(20);
  expect(events[0]!.runId).toBe('task_59');
  const kept = await workersState.runEvents.recent(tenantId, s.worker.id, 100);
  expect(kept).toHaveLength(50);
  expect(kept.at(-1)!.event).toMatchObject({ runId: 'task_10' });
});

it('the heartbeat records which Link release a computer runs', async () => {
  const s = await setup();
  await s.heartbeat({ capabilities: { projects: [], linkVersion: '0.1.19' } });
  const [device] = (await s.app.inject({ method: 'GET', url: '/workers' })).json().workers;
  expect(device.capabilities.linkVersion).toBe('0.1.19');
  await s.heartbeat({ capabilities: { linkVersion: 'not a version' } });
  expect((await s.app.inject({ method: 'GET', url: '/workers' })).json().workers[0].capabilities.linkVersion).toBe('0.1.19');
});

it('a result the computer had but Super Agent turned down shows on the task, and the task is sent again once the computer is idle', async () => {
  const s = await setup();
  const task = await s.post('@销售获客 列下你文件夹的文件');
  expect(await s.wakes()).toEqual([task.id]);
  expect((await s.update(task.id, 'progress', 'Link received the task.')).statusCode).toBe(200);
  await s.heartbeat({ busy: true });
  await superviseRoom();
  clock += 1 * MIN;

  // The run's result is turned down (a run Super Agent no longer counts), and Link says so.
  expect((await s.update(`${task.id}~r4`, 'report', '文件：a.txt')).json().error).toBe('run_replaced');
  await s.runEvents([run(task.id, { reported: false, rejected: [{ call: 'report', status: 409, code: 'run_replaced' }] })]);
  await s.heartbeat({ busy: false });
  expect(s.task(task.id).watch?.rejected).toMatchObject({ runId: task.id, call: 'report', status: 409, code: 'run_replaced' });
  expect(s.task(task.id).status).toBe('running');

  // Not at once: Link may still be starting the next run it has.
  await s.later(1 * MIN);
  await superviseRoom();
  expect(await s.wakes()).toEqual([]);

  await s.later(2 * MIN);
  await superviseRoom();
  expect(await s.wakes()).toEqual([`${task.id}~r1`]);
  expect(s.messages().at(-1)).toContain('结果没有被接收（run_replaced）');
  expect(s.messages().at(-1)).toContain('同一个任务，没有新建');

  // The new run is heard: the note goes, and its result completes the task.
  expect((await s.update(`${task.id}~r1`, 'progress', 'Link received the task.')).statusCode).toBe(200);
  expect(s.task(task.id).watch?.rejected).toBeUndefined();
  expect((await s.update(`${task.id}~r1`, 'report', '文件：a.txt, b.txt')).statusCode).toBe(200);
  expect(s.task(task.id).status).toBe('completed');
});

it('a task still running on a computer idle for ten minutes is sent again once, then only reminded', async () => {
  const s = await setup();
  const task = await s.post('@销售获客 列下你文件夹的文件');
  await s.wakes();
  await s.update(task.id, 'progress', 'Link received the task.');
  await s.heartbeat({ busy: true });
  await superviseRoom();
  clock += 30_000;
  await s.update(task.id, 'progress', 'Agent started.');
  // The run ended on the computer, but its result never arrived (no report, no refusal).
  await s.heartbeat({ busy: false });

  await s.later(9 * MIN);
  await superviseRoom();
  expect(await s.wakes()).toEqual([]);
  await s.later(2 * MIN);
  await superviseRoom();
  expect(await s.wakes()).toEqual([`${task.id}~r1`]);
  expect(s.messages().at(-1)).toContain('已经空闲 11 分钟，但这次执行的结果没有回到指挥室');

  // It goes quiet again: no second automatic re-send, the usual reminder instead.
  await s.update(`${task.id}~r1`, 'progress', 'Link received the task.');
  await superviseRoom();
  await s.later(60 * MIN);
  await superviseRoom();
  expect(await s.wakes()).toEqual([]);
  expect(s.messages().at(-1)).toContain('没有新进展，我在盯着');
});

it('a computer that is busy keeps its task: nothing is sent again', async () => {
  const s = await setup();
  const task = await s.post('@销售获客 列下你文件夹的文件');
  await s.wakes();
  await s.update(task.id, 'progress', 'Link received the task.');
  await s.heartbeat({ busy: true });
  await superviseRoom();
  await s.later(45 * MIN);
  await superviseRoom();
  expect(await s.wakes()).toEqual([]);
});

it('a refusal reported for a task of an employee not bound to this computer is not put on that task', async () => {
  const s = await setup();
  const task = await s.post('@销售获客 列下你文件夹的文件');
  const other = await registerWorker(workersState.registry, { tenantId, name: 'Other PC', kind: 'link', createdBy: 'owner', capabilities: {} }, clock);
  await s.app.inject({
    method: 'POST', url: '/link/run-events', headers: { authorization: 'Bearer ' + other.token },
    payload: { events: [run(task.id, { reported: false, rejected: [{ call: 'report', status: 409, code: 'run_replaced' }] })] },
  });
  expect(s.task(task.id).watch?.rejected ?? null).toBeNull();
  // And its events are not listed on the first computer.
  expect((await s.app.inject({ method: 'GET', url: `/workers/${s.worker.id}/run-events` })).json().events).toEqual([]);
});
