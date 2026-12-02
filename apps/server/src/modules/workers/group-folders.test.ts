import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { bindRoomStore, createCommandRoom, roomModule, roomState } from '../room/index.js';
import { CommandRoom, folderName, type EmployeeRef, type Viewer } from '../room/room.js';
import { resetWorkers, workerLinkModule, workersState } from './index.js';
import { cleanCapabilities, registerWorker } from './registry.js';

/** P3: Link keeps a folder per group under its workspace root, and runs the group's tasks there. */
const tenantId = '44444444-4444-4444-8444-444444444444';
const employeeId = 'emp-dev';
const employees: EmployeeRef[] = [{ id: employeeId, name: '开发员工', ownerUserId: 'user-dev', status: 'active' }];
const owner: Viewer = { userId: 'owner', roles: ['owner'], projectScopes: [] };

it('a group gets a folder name from its name when it is made, unique in the company and kept when renamed', () => {
  const room = new CommandRoom(employees);
  const first = room.createRoom(owner, { name: '官网改版' }, 't').room;
  const second = room.createRoom(owner, { name: '官网改版' }, 't').room;
  const odd = room.createRoom(owner, { name: 'a/b:c' }, 't').room;
  expect([first.folder, second.folder, odd.folder]).toEqual(['官网改版', `官网改版-${second.id}`, 'a b c']);
  room.updateRoom(owner, first.id, { name: '新官网' });
  expect(room.roomInfo(first.id)?.folder).toBe('官网改版');
  expect(CommandRoom.restore(employees, JSON.parse(JSON.stringify(room.snapshot()))).roomInfo(first.id)?.folder).toBe('官网改版');
  expect(folderName('  ..CON..  ', 'room-9')).toBe('room-9');
});

it('keeps the workspace root and group folders Link reports, and nothing that is not a path', () => {
  expect(cleanCapabilities({
    workspaceRoot: 'C:\\Users\\robin\\SuperAgent',
    groupFolders: [{ roomId: 'room-2', directory: 'C:\\Users\\robin\\SuperAgent\\groups\\官网改版' }, { roomId: '../x', directory: 'C:\\x' }, { roomId: 'room-3', directory: 'bad\u0000' }],
  })).toEqual({
    workspaceRoot: 'C:\\Users\\robin\\SuperAgent',
    groupFolders: [{ roomId: 'room-2', directory: 'C:\\Users\\robin\\SuperAgent\\groups\\官网改版' }],
  });
});

it('a task in a group reaches Link with its group and folder; a company-room task without; heartbeats keep the folders', async () => {
  resetWorkers();
  bindRoomStore(null);
  roomState.current = createCommandRoom(employees);
  const { worker, token } = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner',
    capabilities: { projects: [{ id: 'p1', name: 'site', agent: 'codex' }], roomAssignments: [{ projectId: 'p1', employeeId }] },
  }, Date.now());
  const group = roomState.current.createRoom(owner, { name: '官网改版', employeeIds: [employeeId] }, tenantId).room;
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const auth = { authorization: 'Bearer ' + token };
  await app.inject({ method: 'POST', url: '/link/heartbeat', headers: auth, payload: {} });
  await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: group.id, body: '@开发员工 改首页', clientMessageId: 'g1' } });
  await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@开发员工 公司的事', clientMessageId: 'c1' } });
  const events = (await app.inject({ method: 'POST', url: '/link/poll', headers: auth, payload: { waitMs: 0 } })).json().events as Array<{ kind: string; payload: { room?: unknown; prompt: string } }>;
  const wakes = events.filter((event) => event.kind === 'wake');
  expect(wakes.find((event) => event.payload.prompt.startsWith('改首页'))?.payload.room).toEqual({ id: group.id, name: '官网改版', folder: '官网改版' });
  expect(wakes.find((event) => event.payload.prompt.startsWith('公司的事'))?.payload.room).toBeUndefined();

  await app.inject({ method: 'POST', url: '/link/heartbeat', headers: auth, payload: { capabilities: {
    projects: [{ id: 'p1', name: 'site', agent: 'codex' }],
    workspaceRoot: 'C:\\Users\\dev\\SuperAgent', groupFolders: [{ roomId: group.id, directory: 'C:\\Users\\dev\\SuperAgent\\groups\\官网改版' }],
  } } });
  const saved = await workersState.registry.get(tenantId, worker.id);
  expect(saved?.capabilities.workspaceRoot).toBe('C:\\Users\\dev\\SuperAgent');
  expect(saved?.capabilities.groupFolders).toEqual([{ roomId: group.id, directory: 'C:\\Users\\dev\\SuperAgent\\groups\\官网改版' }]);
  await app.close();
});
