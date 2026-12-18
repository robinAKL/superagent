import Fastify from 'fastify';
import { setFallbackTenant } from '../../tenancy.js';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { bindRoomStore, createCommandRoom, reloadRoom, roomModule, roomState } from '../room/index.js';
import { registerWorker, resetWorkers, workerLinkModule, workersState } from './index.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
// These tests mount the routes without the app's request context: the test's company is the default one.
setFallbackTenant(tenantId);
const otherTenant = '22222222-2222-4222-8222-222222222222';
const projectId = 'project-a';
const employeeId = 'employee-a';

it('assigns once to the bound device while offline and accepts only its report', async () => {
  resetWorkers();
  bindRoomStore(null);
  roomState.current = createCommandRoom([{ id: employeeId, name: 'Analyst', ownerUserId: 'analyst-user', status: 'offline' }]);
  const worker = async (tenant: string, project: string) => registerWorker(workersState.registry, {
    tenantId: tenant, name: 'Link', kind: 'link', createdBy: 'owner',
    capabilities: { roomAssignments: [{ projectId: project, employeeId }] },
  }, Date.now());
  const target = await worker(tenantId, projectId);
  const wrongProject = await worker(tenantId, 'project-b');
  await workersState.registry.patchCapabilities(tenantId, wrongProject.worker.id, { allowProjects: ['project-c'] });
  const wrongTenant = await worker(otherTenant, projectId);
  const app = Fastify();
  const directory = await mkdtemp(join(tmpdir(), 'superagent room link '));
  app.addHook('preHandler', async (request) => {
    request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] };
  });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const auth = (token: string) => ({ authorization: 'Bearer ' + token });
  try {
    const payload = { roomId: 'room-1', body: '@Analyst Review the repository', clientMessageId: 'request-1' };
    const first = await app.inject({ method: 'POST', url: '/room/messages', payload });
    expect(first.statusCode).toBe(200);
    const { task } = first.json();
    expect(task.status).toBe('waiting');
    expect(task.projectId).toBe(projectId);
    const duplicate = await app.inject({ method: 'POST', url: '/room/messages', payload });
    expect(duplicate.json().duplicate).toBe(true);

    const poll = (token: string) => app.inject({
      method: 'POST', url: '/link/poll', headers: auth(token), payload: { waitMs: 0 },
    });
    expect((await poll(wrongProject.token)).json().events).toEqual([]);
    expect((await poll(wrongTenant.token)).json().events).toEqual([]);
    const received = (await poll(target.token)).json();
    expect(received.events).toHaveLength(1);
    expect(received.events[0]).toMatchObject({
      kind: 'wake', payload: { roomTaskId: task.id, projectId, prompt: expect.stringMatching(/^Review the repository\n\n/) },
    });

    const progress = await app.inject({
      method: 'POST', url: '/link/room-tasks/' + task.id + '/progress', headers: auth(target.token),
      payload: { body: 'Review started.' },
    });
    expect(progress.statusCode).toBe(200);
    expect(progress.json()).toMatchObject({ kind: 'reply', taskIds: [task.id], body: 'Review started.' });
    const report = (token: string) => app.inject({
      method: 'POST', url: '/link/room-tasks/' + task.id + '/report', headers: auth(token),
      payload: { body: 'Review the repository complete.' },
    });
    expect((await report(wrongProject.token)).statusCode).toBe(404);
    expect((await report(wrongTenant.token)).statusCode).toBe(404);
    const executable = join(directory, 'test-agent.mjs');
    const stateFile = join(directory, 'worker-state.json');
    await writeFile(executable, `
      let prompt = '';
      for await (const chunk of process.stdin) prompt += chunk;
      // The task is the prompt's first line; what follows is context for the agent.
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: prompt.split(String.fromCharCode(10))[0] + ' complete.' } }));
    `);
    const runtimeSource = new URL('../../../../link/', import.meta.url);
    // Every Link module, like the installer does, so a new helper module never breaks this copy.
    const modules = (await readdir(runtimeSource)).filter(file => file.endsWith('.mjs') && !file.endsWith('.test.mjs'));
    await Promise.all(modules.map(file => copyFile(new URL(file, runtimeSource), join(directory, file))));
    const nativeRequire = createRequire(import.meta.url);
    const { WorkerLink } = nativeRequire(fileURLToPath(pathToFileURL(join(directory, 'link.mjs'))));
    const dispatchFetcher = async (url: URL, init: RequestInit) => {
      const response = await app.inject({
        method: 'POST', url: url.pathname.replace('/api/v1/worker-link', '/link'),
        headers: init.headers as Record<string, string>, payload: init.body as string,
      });
      return new Response(response.body, { status: response.statusCode });
    };
    // This is about dispatch, not the background browser: the task's words reach the agent unchanged.
    process.env.SUPERAGENT_BROWSER_DISABLED = '1';
    process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1';
    // The fake client here answers one message and exits: Link starts it per message, not kept for the conversation.
    process.env.SUPERAGENT_LIVE_DISABLED = '1';
    const link = new WorkerLink({
      endpoint: 'http://127.0.0.1', stateFile,
      projects: { [projectId]: { directory, executable, agent: 'codex' } },
    }, target.token, { fetcher: dispatchFetcher });
    await link.poll(undefined, 0);
    reloadRoom(roomState.current.snapshot());
    await link.runNext();
    expect(roomState.current.snapshot().messages.filter(message => message.kind === 'report')).toHaveLength(1);
    // Link already closed the task with its report; a second HTTP report is refused as task_closed.
    const result = await report(target.token);
    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ error: 'task_closed' });
    expect((await report(wrongProject.token)).statusCode).toBe(404);
  } finally {
    delete process.env.SUPERAGENT_BROWSER_DISABLED;
    delete process.env.SUPERAGENT_ROOM_DOCS_DISABLED;
    delete process.env.SUPERAGENT_LIVE_DISABLED;
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('a member\'s message reaches the employee\'s computer at once, not at its next heartbeat', async () => {
  resetWorkers();
  bindRoomStore(null);
  roomState.current = createCommandRoom([{ id: employeeId, name: 'Analyst', ownerUserId: 'member', status: 'active' }]);
  const target = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, Date.now());
  const app = Fastify();
  // An ordinary member with no project scopes of their own (the usual case), talking to the employee they answer for.
  const member = { userId: 'member', roles: ['employee' as const], projectScopes: [] };
  app.addHook('preHandler', async (request) => {
    request.user = { tenantId, ...member };
  });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  try {
    const chat = roomState.current.openDirect(member, employeeId);
    for (const [roomId, body, id] of [['room-1', '@Analyst Review the repository', 'm-1'], [chat.id, '在啊', 'm-2']] as const) {
      const posted = await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId, body, clientMessageId: id } });
      expect(posted.statusCode).toBe(200);
      // Every message says when it was said, so the conversation can show the time.
      expect(Date.parse(posted.json().message.at)).toBeGreaterThan(Date.now() - 60_000);
    }
    const polled = await app.inject({ method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + target.token }, payload: { waitMs: 0 } });
    expect(polled.json().events.map((event: { kind: string; payload: { projectId: string } }) => [event.kind, event.payload.projectId]))
      .toEqual([['wake', projectId], ['wake', projectId]]);
    // Each says who spoke, in which conversation, in what words: Link hands what the same person says next to an
    // employee still working for them, instead of queueing it behind that task.
    expect(polled.json().events.map((event: { payload: { said: unknown } }) => event.payload.said)).toEqual([
      { roomId: 'room-1', userId: 'member', text: 'Review the repository' },
      { roomId: chat.id, userId: 'member', text: '在啊' },
    ]);
  } finally {
    await app.close();
  }
});

it('a task whose saved row lost its project is still the employee\'s own computer\'s to report after a restart', async () => {
  resetWorkers();
  bindRoomStore(null);
  roomState.current = createCommandRoom([{ id: employeeId, name: 'Analyst', ownerUserId: 'member', status: 'active' }]);
  const target = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, Date.now());
  const app = Fastify();
  const member = { userId: 'member', roles: ['employee' as const], projectScopes: [] };
  app.addHook('preHandler', async (request) => { request.user = { tenantId, ...member }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  try {
    const posted = await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@Analyst Review the repository', clientMessageId: 'lost-1' } });
    const taskId = posted.json().task.id as string;
    const polled = await app.inject({ method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + target.token }, payload: { waitMs: 0 } });
    const runId = polled.json().events[0].payload.roomTaskId as string;
    // The server restarts; the task's row had been written before its computer was chosen, so it comes back without one.
    const saved = roomState.current.snapshot();
    saved.tasks.find((task) => task.id === taskId)!.projectId = null;
    reloadRoom(saved);
    const report = await app.inject({ method: 'POST', url: `/link/room-tasks/${runId}/report`, headers: { authorization: 'Bearer ' + target.token }, payload: { body: 'Reviewed: two fixes pushed.' } });
    expect(report.statusCode).toBe(200);
    const task = roomState.current.listTasks({ userId: 'system', roles: ['owner'], projectScopes: [] }).find((item) => item.id === taskId)!;
    expect(task).toMatchObject({ projectId, status: 'completed' });
  } finally {
    await app.close();
  }
});
