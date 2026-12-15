import Fastify from 'fastify';
import { setFallbackTenant } from '../../tenancy.js';
import { expect, it } from 'vitest';
import { bindRoomBrain, bindRoomStore, createCommandRoom, roomModule, roomState, superviseRoom } from '../room/index.js';
import type { EmployeeRef } from '../room/room.js';
import { registerWorker, resetWorkers, workerLinkModule, workersState } from './index.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
// These tests mount the routes without the app's request context: the test's company is the default one.
setFallbackTenant(tenantId);
const projectId = 'project-a';
const employeeId = 'employee-a';

it('Super Agent resumes a task whose computer came back: the same task goes to Link again, and its updates count', async () => {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  const employee: EmployeeRef = { id: employeeId, name: 'Analyst', ownerUserId: 'analyst-user', status: 'active' };
  roomState.current = createCommandRoom(() => [employee]);
  const { worker, token } = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, Date.now());
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const auth = { authorization: 'Bearer ' + token };
  let cursor = 0;
  const wakes = async () => {
    const events = (await app.inject({ method: 'POST', url: '/link/poll', headers: auth, payload: { since: cursor, waitMs: 0 } })).json().events as { seq: number; payload: Record<string, unknown> }[];
    cursor = events.at(-1)?.seq ?? cursor;
    return events.filter((event: unknown) => (event as { kind?: string }).kind === 'wake').map((event) => event.payload);
  };
  const progress = (id: string, body: string) => app.inject({ method: 'POST', url: `/link/room-tasks/${id}/progress`, headers: auth, payload: { body } });

  const task = (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@Analyst 检查本地 worker 是否在线', clientMessageId: 'c1' } })).json().task;
  expect(await wakes()).toEqual([{ roomTaskId: task.id, projectId, prompt: expect.stringMatching(/^检查本地 worker 是否在线\n\n/), attempt: 0, chat: 'room-1', said: { roomId: 'room-1', userId: expect.any(String), text: '检查本地 worker 是否在线' } }]);
  expect((await progress(task.id, '正在处理任务…')).statusCode).toBe(200);

  // The employee is paused (its computer may still poll): the task waits, and nothing is sent meanwhile.
  employee.status = 'paused';
  await superviseRoom();
  expect(roomState.current.task(task.id, { userId: 'owner', roles: ['owner'], projectScopes: [] }).waitingReason).toBe('等待连接');
  expect(await wakes()).toEqual([]);

  // Back online: Super Agent sends the same task again with the next attempt, without anyone pressing resume.
  employee.status = 'active';
  expect(await superviseRoom()).toBe(1);
  // A re-send has its own run id, so a Link that remembers every id it ran (v0.1.4) still runs it.
  expect(await wakes()).toEqual([{ roomTaskId: `${task.id}~r1`, projectId, prompt: expect.stringMatching(/^检查本地 worker 是否在线\n\n/), attempt: 1, chat: 'room-1' }]);
  const messages = (await app.inject({ method: 'GET', url: '/room/messages?roomId=room-1' })).json().messages as { body: string; kind: string }[];
  expect(messages.at(-1)).toMatchObject({ kind: 'resume' });
  expect(messages.at(-1)!.body).toContain('同一个任务，没有新建');

  // The second run's words may repeat the first run's; they are still taken as this run's progress.
  const again = await progress(`${task.id}~r1`, '正在处理任务…');
  expect(again.statusCode).toBe(200);
  expect(again.json().duplicate).toBeUndefined();
  expect(roomState.current.task(task.id, { userId: 'owner', roles: ['owner'], projectScopes: [] }).status).toBe('running');
  expect(roomState.current.listTasks({ userId: 'owner', roles: ['owner'], projectScopes: [] })).toHaveLength(1);

  // The first run's failure arrives late (its computer timed out and sent it again): it is not this run's word.
  const late = await progress(task.id, 'Agent CLI could not be started.');
  expect(late.statusCode).toBe(409);
  expect(late.json().error).toBe('run_replaced');
  expect(roomState.current.task(task.id, { userId: 'owner', roles: ['owner'], projectScopes: [] }).status).toBe('running');
  // The current run's own identical failure is then taken, not dropped as a repeat.
  const failed = await progress(`${task.id}~r1`, 'Agent CLI could not be started.');
  expect(failed.statusCode).toBe(200);
  expect(failed.json().duplicate).toBeUndefined();
  expect(roomState.current.task(task.id, { userId: 'owner', roles: ['owner'], projectScopes: [] }).waitingReason).toBe('执行失败');

  // T-23: the record of where the task was sent is cleared (a re-send that reached no computer). The current run on
  // the employee's own bound computer still reports, and its result is taken; a replaced run is still refused.
  await workersState.registry.releaseRoomDispatch(tenantId, task.id);
  const report = await app.inject({ method: 'POST', url: `/link/room-tasks/${task.id}~r1/report`, headers: auth, payload: { body: '检查完成：worker 在线。' } });
  expect(report.statusCode).toBe(200);
  expect(roomState.current.task(task.id, { userId: 'owner', roles: ['owner'], projectScopes: [] }).status).not.toBe('running');
  expect((await progress(task.id, '旧的运行')).json().error).toBe('run_replaced');
  // A computer that is not bound to the employee is not heard.
  const other = await registerWorker(workersState.registry, { tenantId, name: 'Other', kind: 'link', createdBy: 'owner', capabilities: {} }, Date.now());
  const stranger = await app.inject({ method: 'POST', url: `/link/room-tasks/${task.id}~r1/progress`, headers: { authorization: 'Bearer ' + other.token }, payload: { body: 'x' } });
  expect(stranger.statusCode).toBe(404);
  void worker;
});

it('"进行中的任务怎么还没完成": Super Agent acts on the board first, then answers from it; without a model the board is read out', async () => {
  resetWorkers();
  bindRoomStore(null);
  // What the model is shown when it is asked: the board after Super Agent has acted on it.
  let shown: string[] | null = null;
  bindRoomBrain({ understand: async (input) => { shown = (input.tasks ?? []).map((task) => task.status); return { answer: '两个任务都已重新派给 @Analyst，在等电脑领取。' }; } });
  const employee: EmployeeRef = { id: employeeId, name: 'Analyst', ownerUserId: 'analyst-user', status: 'offline' };
  roomState.current = createCommandRoom(() => [employee]);
  await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, Date.now());
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  const send = async (body: string, id: string) => (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } })).json();
  await send('@Analyst 检查本地 worker 是否在线', 'c1');
  await send('@Analyst 列出项目文件', 'c2');
  employee.status = 'active';

  const asked = await send('进行中的任务 怎么还没完成', 'c3');
  expect(asked).toMatchObject({ received: true, awaiting: true, task: null });
  const replyTo = (id: string) => roomState.current.snapshot().messages.find((message) => message.clientMessageId === `reply:${id}`)?.body;
  await expect.poll(() => replyTo(asked.message.id)).toBe('两个任务都已重新派给 @Analyst，在等电脑领取。');
  expect(shown).toHaveLength(2);
  expect(shown!.join('\n')).toContain('等电脑领取'); // both resumed by the pass that ran first

  // No model to ask: the board itself is the answer.
  bindRoomBrain(null);
  const answer = await send('进行中的任务 怎么还没完成', 'c4');
  expect(answer.task).toBeNull();
  expect(answer.reply.body).toContain('看板上还有 2 个未完成');
  expect(answer.reply.body).toContain('等电脑领取');
  expect(answer.reply.body).not.toContain('settings.json');
});

it('"好了吗" is answered from the board when no model can be reached', async () => {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  const employee: EmployeeRef = { id: employeeId, name: 'Analyst', ownerUserId: 'analyst-user', status: 'active' };
  roomState.current = createCommandRoom(() => [employee]);
  await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, Date.now());
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  const send = async (body: string, id: string) => (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } })).json();
  await send('@Analyst 列出项目文件', 'c1');
  for (const [i, question] of ['好了吗', '都完成了吗？', '怎么样了'].entries()) {
    expect((await send(question, `q${i}`)).reply.body).toContain('看板上还有 1 个未完成');
  }
});

it('a resumed task made under an old binding goes to the employee’s current binding', async () => {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  const employee: EmployeeRef = { id: employeeId, name: 'Analyst', ownerUserId: 'analyst-user', status: 'paused' };
  roomState.current = createCommandRoom(() => [employee]);
  const { token } = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId: 'project-new', employeeId }] },
  }, Date.now());
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const task = (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@Analyst 列出项目文件', clientMessageId: 'c1' } })).json().task;
  roomState.current.listTasks({ userId: 'owner', roles: ['owner'], projectScopes: [] }).find((item) => item.id === task.id)!.projectId = 'project-old';
  employee.status = 'active';
  await superviseRoom();
  const events = (await app.inject({ method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + token }, payload: { waitMs: 0 } })).json().events;
  expect(events.filter((event: unknown) => (event as { kind?: string }).kind === 'wake').map((event: { payload: Record<string, unknown> }) => event.payload)).toEqual([{ roomTaskId: `${task.id}~r1`, projectId: 'project-new', prompt: expect.stringMatching(/^列出项目文件\n\n/), attempt: 1, chat: 'room-1' }]);
});

it('"全部重试" sends every open task again at once and says what happened, task by task', async () => {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  const employee: EmployeeRef = { id: employeeId, name: 'Analyst', ownerUserId: 'analyst-user', status: 'active' };
  roomState.current = createCommandRoom(() => [employee]);
  const { token } = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, Date.now());
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const send = async (body: string, id: string) => (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } })).json();
  const made = (await send('@Analyst 列出项目文件', 'c1')).task;
  const answer = await send('全部重试', 'c2');
  expect(answer.task).toBeNull();
  expect(answer.reply.body).toContain('好的，开始重试 1 个任务');
  expect(answer.reply.body).toContain('已重新派给 @Analyst');
  // The room reads: the person's request, then one answer. No separate "重新派给" lines before or after it.
  const messages = (await app.inject({ method: 'GET', url: '/room/messages?roomId=room-1' })).json().messages as { body: string; kind: string; authorUserId: string }[];
  const at = messages.findIndex((message) => message.body === '全部重试');
  expect(messages.slice(at).map((message) => message.authorUserId)).toEqual(['owner', 'super-agent']);
  expect(messages.filter((message) => message.kind === 'resume')).toEqual([]);
  const wakes = (await app.inject({ method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + token }, payload: { waitMs: 0 } })).json().events
    .filter((event: unknown) => (event as { kind?: string }).kind === 'wake')
    .map((event: { payload: Record<string, unknown> }) => event.payload);
  expect(wakes).toEqual([
    { roomTaskId: made.id, projectId, prompt: expect.stringMatching(/^列出项目文件\n\n/), attempt: 0, chat: 'room-1', said: expect.objectContaining({ text: '列出项目文件' }) },
    // Sent again, it is the same task, not something newly said: it carries no `said`.
    { roomTaskId: `${made.id}~r1`, projectId, prompt: expect.stringMatching(/^列出项目文件\n\n/), attempt: 1, chat: 'room-1' },
  ]);
  // The run's report lands on the task.
  const report = await app.inject({ method: 'POST', url: `/link/room-tasks/${encodeURIComponent(`${made.id}~r1`)}/report`, headers: { authorization: 'Bearer ' + token }, payload: { body: '目录：a, b' } });
  expect(report.statusCode).toBe(200);
  expect(roomState.current.task(made.id, { userId: 'owner', roles: ['owner'], projectScopes: [] }).status).toBe('completed');
});

it('when the model would make a new task to "do T-n", Super Agent retries T-n itself and makes nothing new', async () => {
  resetWorkers();
  bindRoomStore(null);
  const employee: EmployeeRef = { id: employeeId, name: 'Analyst', ownerUserId: 'analyst-user', status: 'active' };
  roomState.current = createCommandRoom(() => [employee]);
  const { token } = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, Date.now());
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  bindRoomBrain(null);
  const made = (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@Analyst 列出项目文件', clientMessageId: 'c1' } })).json().task;
  const code = made.id.replace('task_', 'T-');
  bindRoomBrain({ understand: async () => ({ employeeId, work: `请在你的电脑上领取并完成 ${code}：列出项目文件` }) });
  await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '让它把这个做完', clientMessageId: 'c2' } });
  for (let i = 0; i < 50 && !roomState.current.eventsAfter('room-1', 0, { userId: 'owner', roles: ['owner' as const], projectScopes: [] }).some((m) => m.body.includes('原任务，不新建')); i++) await new Promise((r) => setTimeout(r, 10));
  const owner = { userId: 'owner', roles: ['owner' as const], projectScopes: [] };
  expect(roomState.current.listTasks(owner)).toHaveLength(1);
  const reply = roomState.current.eventsAfter('room-1', 0, owner).at(-1)!;
  expect(reply.body).toContain('原任务，不新建');
  const wakes = (await app.inject({ method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + token }, payload: { waitMs: 0 } })).json().events
    .filter((event: unknown) => (event as { kind?: string }).kind === 'wake')
    .map((event: { payload: Record<string, unknown> }) => event.payload.roomTaskId);
  expect(wakes).toEqual([made.id, `${made.id}~r1`]);
  bindRoomBrain(null);
});

it('a re-send after the task changed state gets a new run id, never one Link already ran (T-296)', async () => {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  const employee: EmployeeRef = { id: employeeId, name: 'Analyst', ownerUserId: 'analyst-user', status: 'active' };
  roomState.current = createCommandRoom(() => [employee]);
  const { token } = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, Date.now());
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const auth = { authorization: 'Bearer ' + token };
  let cursor = 0;
  const runIds = async () => {
    const events = (await app.inject({ method: 'POST', url: '/link/poll', headers: auth, payload: { since: cursor, waitMs: 0 } })).json().events as { seq: number; payload: { roomTaskId: string } }[];
    cursor = events.at(-1)?.seq ?? cursor;
    return events.filter((event: unknown) => (event as { kind?: string }).kind === 'wake').map((event) => event.payload.roomTaskId);
  };
  const send = (body: string, id: string) => app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body, clientMessageId: id } });
  const made = (await send('@Analyst 列下你文件夹的文件', 'c1')).json().task;
  const code = made.id.replace('task_', 'T-');
  expect(await runIds()).toEqual([made.id]);

  const seen = new Set<string>([made.id]);
  for (let round = 1; round <= 3; round++) {
    const answer = (await send(`重试 ${code}`, `retry-${round}`)).json();
    expect(answer.reply.body).toContain("已重新派给 @Analyst");
    const [runId] = await runIds();
    expect(runId).toBe(`${made.id}~r${round}`);
    expect(seen.has(runId!)).toBe(false);
    seen.add(runId!);
    // Link takes the run (the task becomes running), and Super Agent's pass sees the new state before the next retry.
    expect((await app.inject({ method: 'POST', url: `/link/room-tasks/${encodeURIComponent(runId!)}/progress`, headers: auth, payload: { body: 'Link received the task.' } })).statusCode).toBe(200);
    await superviseRoom();
  }
});

it('a model the client refuses goes back to the client default on the server, so the retry runs on any Link version', async () => {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  const employee: EmployeeRef = { id: employeeId, name: 'Analyst', ownerUserId: 'analyst-user', status: 'active' };
  roomState.current = createCommandRoom(() => [employee]);
  const { worker, token } = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner',
    capabilities: { roomAssignments: [{ projectId, employeeId }], permissions: { [employeeId]: { mode: 'full', model: 'gpt-6.3' } } },
  }, Date.now());
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const auth = { authorization: 'Bearer ' + token };
  const progress = (id: string, body: string) => app.inject({ method: 'POST', url: `/link/room-tasks/${encodeURIComponent(id)}/progress`, headers: auth, payload: { body } });
  const policy = async () => (await workersState.registry.get(tenantId, worker.id))?.capabilities.permissions?.[employeeId];

  const task = (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@Analyst 你呢', clientMessageId: 'c1' } })).json().task;
  // Any other failure leaves the choice alone.
  expect((await progress(task.id, 'Agent CLI did not return a completed result. Rate limit reached.')).statusCode).toBe(200);
  expect((await policy())?.model).toBe('gpt-6.3');
  // The refusal Codex gives a ChatGPT account clears it; the mode is kept.
  expect((await progress(task.id, "Agent CLI did not return a completed result. The 'gpt-6.3' model is not supported when using Codex with a ChatGPT account.")).statusCode).toBe(200);
  expect(await policy()).toMatchObject({ mode: 'full' });
  expect((await policy())?.model).toBeUndefined();
  expect(roomState.current.task(task.id, { userId: 'owner', roles: ['owner'], projectScopes: [] }).waitingReason).toBe('执行失败');
});

it('the models Link reports with its heartbeat are kept, so the console can list them', async () => {
  resetWorkers();
  const { worker, token } = await registerWorker(workersState.registry, { tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: {} }, Date.now());
  const app = Fastify();
  await app.register(workerLinkModule, { prefix: '/link' });
  const beat = (models: unknown) => app.inject({ method: 'POST', url: '/link/heartbeat', headers: { authorization: 'Bearer ' + token }, payload: { capabilities: { linkVersion: '0.1.57', models } } });
  expect((await beat({ codex: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', isDefault: true }, { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' }] })).statusCode).toBe(200);
  expect((await workersState.registry.get(tenantId, worker.id))?.capabilities.models).toEqual({ codex: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', isDefault: true }, { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' }] });
  // A later list replaces it (a model the account lost is no longer offered).
  await beat({ codex: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', isDefault: true }] });
  expect((await workersState.registry.get(tenantId, worker.id))?.capabilities.models).toEqual({ codex: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', isDefault: true }] });
});
