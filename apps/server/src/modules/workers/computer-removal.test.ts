import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import type { Role } from '@superagent/shared';
import { resetRuntime } from '../runtime/index.js';
import { resetWorkers, workersModule, workersState } from './index.js';
import { registerWorker } from './registry.js';
import { ownEmployees } from './own-employee.js';
import { createCommandRoom, roomModule, roomState } from '../room/index.js';
import { employeesState } from '../employees/index.js';
import { toolsState } from '../tools/index.js';
import { EmployeeService } from '../employees/employees.js';
import { createOrganizationSink } from '../employees/organization.js';
import { MemoryKnowledgeRepository } from '../knowledge/repository.js';
import { KnowledgeService } from '../knowledge/service.js';
import { schedulesState } from '../schedules/index.js';
import { MemoryScheduleStore, ScheduleService, type Schedule } from '../schedules/schedules.js';
import { accountsState } from '../accounts/index.js';
import { AccountService, MemoryAccountStore, type AccountConnection } from '../accounts/accounts.js';
import { InMemorySecretStore } from '../setup/secrets.js';

/**
 * A computer is removed from the console: the employees that worked on it are retired, with their history. Nothing
 * moves until a member creates a new employee and chooses which retired ones it takes over.
 */
const TENANT = '44444444-4444-4444-8444-444444444444';
const DEV = { userId: 'user-dev', roles: ['employee' as Role], projectScopes: [] as string[] };
let knowledge: KnowledgeService;
let schedules: MemoryScheduleStore;
let accounts: MemoryAccountStore;

async function app(): Promise<FastifyInstance> {
  const a = Fastify();
  a.addHook('preHandler', async (req) => {
    const raw = typeof req.headers['x-test-user'] === 'string' ? req.headers['x-test-user'] : 'user-dev|employee';
    const [userId, role] = raw.split('|');
    req.user = { userId: userId!, roles: [role as Role], tenantId: TENANT, projectScopes: [] };
  });
  await a.register(workersModule, { prefix: '/api/v1/workers' });
  await a.register(roomModule, { prefix: '/api/v1/room' });
  return a;
}

async function computer(name: string, createdBy = 'user-dev') {
  const { worker } = await registerWorker(workersState.registry, {
    tenantId: TENANT, name, kind: 'link', createdBy, capabilities: { projects: [{ id: `proj-${name}`, name, agent: 'codex', directory: `/home/${name}` }] },
  }, workersState.now());
  return worker.id;
}

async function employee(a: FastifyInstance, workerId: string, name: string, takeOver?: string[]) {
  const res = await a.inject({ method: 'POST', url: `/api/v1/workers/${workerId}/employees`, payload: { name, duty: '运营', ...(takeOver ? { takeOver } : {}) } });
  return res.json() as { employee: { employeeId: string; name: string; takenOver?: string[] }; moved?: Record<string, number>; error?: string };
}

beforeEach(() => {
  resetRuntime();
  resetWorkers();
  employeesState.current = new EmployeeService();
  roomState.current = createCommandRoom();
  knowledge = new KnowledgeService({ repo: new MemoryKnowledgeRepository(), organization: createOrganizationSink(() => employeesState.current, () => toolsState.current) });
  ownEmployees.create = (user, input) => knowledge.createOwnEmployee(user, { name: input.name, duty: input.duty, takeOver: input.takeOver });
  ownEmployees.retire = (user, ids, from, clients) => knowledge.retireEmployees(user, ids, from, clients);
  schedules = new MemoryScheduleStore();
  schedulesState.current = new ScheduleService(schedules);
  accounts = new MemoryAccountStore();
  accountsState.current = new AccountService({ store: accounts, secrets: new InMemorySecretStore(), provider: null });
});

it('removing a computer retires its employees and keeps everything they had until a new employee takes them over', async () => {
  const a = await app();
  const old = await computer('old-pc');
  const ops = (await employee(a, old, '运营小王')).employee.employeeId;

  // What the employee had: a group, a schedule, unfinished work and a mailbox.
  const group = roomState.current.createRoom({ ...DEV }, { name: '微信运营', employeeIds: [ops] }, TENANT).room;
  const posted = roomState.current.post({ roomId: group.id, tenantId: TENANT, authorUserId: 'user-dev', authorRoles: ['employee'], body: '@运营小王 发今天的推文', clientMessageId: 'm1' });
  expect(posted.task?.employeeId).toBe(ops);
  await schedules.save({ id: 's1', tenantId: TENANT, workflowKey: 'manual:s1', title: '每日推文', description: '', work: '发推文', rule: { freq: 'daily', hour: 14, minute: 0 }, status: 'active', origin: 'manual', employeeId: ops, participants: [], evidence: null, skipped: [], room: { roomId: group.id } } as unknown as Schedule);
  await accounts.save({ id: 'acc-1', tenantId: TENANT, owner: { kind: 'employee', id: ops }, provider: 'microsoft', address: 'ops@example.com', displayName: 'Ops' } as unknown as AccountConnection);

  // Someone else cannot remove this computer.
  expect((await a.inject({ method: 'POST', url: `/api/v1/workers/${old}/remove`, headers: { 'x-test-user': 'user-ops|employee' } })).statusCode).toBe(404);
  const removed = await a.inject({ method: 'POST', url: `/api/v1/workers/${old}/remove` });
  expect(removed.json()).toEqual({ id: old, removed: true, retired: [ops] });
  // Gone from the list, disconnected, and its employee is retired: named, with its history, taking no new work.
  expect((await a.inject({ method: 'GET', url: '/api/v1/workers' })).json().workers).toEqual([]);
  expect((await workersState.registry.get(TENANT, old))?.revokedAt).not.toBeNull();
  const retired = roomState.current.roster({ ...DEV }).find((item) => item.id === ops)!;
  expect(retired.retired).toMatchObject({ from: 'old-pc' });
  expect(retired.retired?.takenOverBy).toBeUndefined();
  expect(roomState.current.roomEmployees(group.id).map((item) => item.id)).toEqual([ops]);
  // Gone from the command room: not in the chat list, not among the group's members or the @ list.
  const direct = (await a.inject({ method: 'GET', url: '/api/v1/room/direct' })).json() as { chats: Array<{ employee: { id: string } }> };
  expect(direct.chats.map((chat) => chat.employee.id)).not.toContain(ops);
  const members = (await a.inject({ method: 'GET', url: `/api/v1/room/roster?roomId=${group.id}` })).json() as { employees: Array<{ id: string }> };
  expect(members.employees.map((item) => item.id)).not.toContain(ops);
  expect((await schedules.list(TENANT))[0]!.employeeId).toBe(ops);
  expect((await a.inject({ method: 'POST', url: `/api/v1/workers/${old}/remove` })).statusCode).toBe(404);

  // On the new computer the member creates an employee and takes the retired one over, keeping its name.
  const fresh = await computer('new-pc');
  const created = await employee(a, fresh, '运营小王', [ops]);
  const next = created.employee.employeeId;
  expect(created.employee.takenOver).toEqual([ops]);
  expect(created.moved).toMatchObject({ groups: 1, tasks: 1, schedules: 1, accounts: 1 });
  expect(roomState.current.roomEmployees(group.id).map((item) => item.id)).toEqual([next]);
  const task = roomState.current.snapshot().tasks.find((item) => item.id === posted.task!.id)!;
  expect(task.employeeId).toBe(next);
  expect((await schedules.list(TENANT))[0]!.employeeId).toBe(next);
  expect((await accounts.list(TENANT, { kind: 'employee', id: next })).map((row) => row.address)).toEqual(['ops@example.com']);
  const before = roomState.current.roster({ ...DEV }).find((item) => item.id === ops)!;
  expect(before.name).toBe('运营小王（已交接）');
  expect(before.retired?.takenOverBy).toBe(next);

  // Taken over once only.
  const again = await a.inject({ method: 'POST', url: `/api/v1/workers/${fresh}/employees`, payload: { name: '运营二号', duty: 'x', takeOver: [ops] } });
  expect(again.json()).toMatchObject({ error: 'not_retired' });
  await a.close();
});

it('only retired employees can be taken over, by whoever answers for them', async () => {
  const a = await app();
  const one = await computer('pc-one');
  const two = await computer('pc-two');
  const ops = (await employee(a, one, '运营')).employee.employeeId;
  const working = (await employee(a, two, '财务')).employee.employeeId;
  const removed = await a.inject({ method: 'POST', url: `/api/v1/workers/${one}/remove` });
  expect(removed.json().retired).toEqual([ops]);

  // Not retired: cannot be taken over.
  const res = await a.inject({ method: 'POST', url: `/api/v1/workers/${two}/employees`, payload: { name: '新人', duty: 'x', takeOver: [working] } });
  expect(res.json()).toMatchObject({ error: 'not_retired' });

  // Someone else's retired employee: refused for a member.
  const theirs = await computer('their-pc', 'user-ops');
  const theirEmployee = (await a.inject({ method: 'POST', url: `/api/v1/workers/${theirs}/employees`, headers: { 'x-test-user': 'user-ops|employee' }, payload: { name: '销售', duty: 'x' } })).json().employee.employeeId as string;
  await a.inject({ method: 'POST', url: `/api/v1/workers/${theirs}/remove`, headers: { 'x-test-user': 'user-ops|employee' } });
  const taken = await a.inject({ method: 'POST', url: `/api/v1/workers/${two}/employees`, payload: { name: '新人', duty: 'x', takeOver: [theirEmployee] } });
  expect(taken.json()).toMatchObject({ error: 'forbidden' });
  await a.close();
});

it('an employee switches to another client on its computer; a retired one remembers the client it used', async () => {
  const a = await app();
  const { worker } = await registerWorker(workersState.registry, {
    tenantId: TENANT, name: 'ubuntu', kind: 'link', createdBy: 'user-dev',
    capabilities: { projects: [
      { id: 'p-claude', name: 'claude-code', agent: 'claude-code', directory: '/home/u/SuperAgent/workspaces/claude-code' },
      { id: 'p-codex', name: 'codex', agent: 'codex', directory: '/home/u/SuperAgent/workspaces/codex' },
    ] },
  }, workersState.now());
  const created = await a.inject({ method: 'POST', url: `/api/v1/workers/${worker.id}/employees`, payload: { name: '运营', duty: '运营', projectId: 'p-claude' } });
  const ops = created.json().employee.employeeId as string;
  const posted = roomState.current.post({ roomId: 'room-1', tenantId: TENANT, authorUserId: 'user-dev', authorRoles: ['employee'], body: '@运营 发推文', clientMessageId: 'm1' });
  expect(posted.task?.employeeId).toBe(ops);

  const move = (projectId: string, user = 'user-dev|employee') => a.inject({ method: 'POST', url: `/api/v1/workers/${worker.id}/employees/${ops}/client`, headers: { 'x-test-user': user }, payload: { projectId } });
  expect((await move('p-missing')).statusCode).toBe(409);
  expect((await move('p-codex', 'user-ops|employee')).statusCode).toBe(404);
  expect((await move('p-codex')).statusCode).toBe(200);
  expect((await workersState.registry.get(TENANT, worker.id))?.capabilities.roomAssignments).toEqual([{ employeeId: ops, projectId: 'p-codex' }]);
  expect(roomState.current.snapshot().tasks.find((task) => task.id === posted.task!.id)?.projectId).toBe('p-codex');

  // Removed later: the retirement says it worked with Codex, so a new employee can carry on with Codex.
  await a.inject({ method: 'POST', url: `/api/v1/workers/${worker.id}/remove` });
  expect(roomState.current.roster({ ...DEV }).find((item) => item.id === ops)?.retired).toMatchObject({ from: 'ubuntu', client: 'codex' });
  await a.close();
});

it('the console sets and clears the model an employee runs, and Link reads it with the policy', async () => {
  const a = await app();
  const { worker } = await registerWorker(workersState.registry, {
    tenantId: TENANT, name: 'ubuntu2', kind: 'link', createdBy: 'user-dev',
    capabilities: { projects: [{ id: 'p-codex', name: 'codex', agent: 'codex', directory: '/home/u/SuperAgent/workspaces/codex' }] },
  }, workersState.now());
  const created = await a.inject({ method: 'POST', url: `/api/v1/workers/${worker.id}/employees`, payload: { name: '模型员工', duty: '测试', projectId: 'p-codex' } });
  const id = created.json().employee.employeeId as string;
  const set = (model: unknown) => a.inject({ method: 'POST', url: `/api/v1/workers/${worker.id}/permissions`, payload: { employeeId: id, model } });
  expect((await set('gpt 6; rm')).statusCode).toBe(400);
  expect((await set('gpt-6.3')).statusCode).toBe(200);
  expect((await workersState.registry.get(TENANT, worker.id))?.capabilities.permissions?.[id]).toMatchObject({ mode: 'full', model: 'gpt-6.3' });
  // Changing the mode keeps the model.
  await a.inject({ method: 'POST', url: `/api/v1/workers/${worker.id}/permissions`, payload: { employeeId: id, mode: 'standard' } });
  expect((await workersState.registry.get(TENANT, worker.id))?.capabilities.permissions?.[id]).toMatchObject({ mode: 'standard', model: 'gpt-6.3' });
  expect((await set(null)).statusCode).toBe(200);
  expect((await workersState.registry.get(TENANT, worker.id))?.capabilities.permissions?.[id]?.model).toBeUndefined();
  await a.close();
});

it('keeps the models a computer reports per client, dropping names no client could take', async () => {
  const { worker } = await registerWorker(workersState.registry, {
    tenantId: TENANT, name: 'ubuntu3', kind: 'link', createdBy: 'user-dev',
    capabilities: { projects: [], models: { codex: [{ id: 'gpt-6', label: 'GPT-6', isDefault: true }, { id: '--x; rm' }], 'Bad Agent': [{ id: 'gpt-6' }] } } as never,
  }, workersState.now());
  expect((await workersState.registry.get(TENANT, worker.id))?.capabilities.models).toEqual({ codex: [{ id: 'gpt-6', label: 'GPT-6', isDefault: true }] });
});
