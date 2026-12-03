import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import type { Role } from '@superagent/shared';
import { resetRuntime } from '../runtime/index.js';
import { resetWorkers, workersModule, workersState } from './index.js';
import { registerWorker, type LinkProject } from './registry.js';
import { ownEmployees } from './own-employee.js';
import { createCommandRoom, roomState } from '../room/index.js';
import { employeesState } from '../employees/index.js';
import { toolsState } from '../tools/index.js';
import { EmployeeService } from '../employees/employees.js';
import { createOrganizationSink } from '../employees/organization.js';
import { MemoryKnowledgeRepository } from '../knowledge/repository.js';
import { KnowledgeService, MAX_OWN_EMPLOYEES } from '../knowledge/service.js';

/** P6: a digital employee exists because someone installed Link, signed in and created one on their computer. */
const TENANT = '33333333-3333-4333-8333-333333333333';
let knowledge: KnowledgeService;

async function app(): Promise<FastifyInstance> {
  const a = Fastify();
  a.addHook('preHandler', async (req) => {
    const raw = typeof req.headers['x-test-user'] === 'string' ? req.headers['x-test-user'] : 'user-dev|employee';
    const [userId, role] = raw.split('|');
    req.user = { userId: userId!, roles: [role as Role], tenantId: TENANT, projectScopes: [] };
  });
  await a.register(workersModule, { prefix: '/api/v1/workers' });
  return a;
}

async function computer(createdBy: string, projects: LinkProject[] = [{ id: 'proj-site', name: 'site', agent: 'claude-code', directory: 'D:/site' }]) {
  const { worker } = await registerWorker(workersState.registry, { tenantId: TENANT, name: 'Laptop', kind: 'link', createdBy, capabilities: { projects } }, workersState.now());
  return worker.id;
}

beforeEach(() => {
  resetRuntime();
  resetWorkers();
  employeesState.current = new EmployeeService();
  roomState.current = createCommandRoom();
  knowledge = new KnowledgeService({ repo: new MemoryKnowledgeRepository(), organization: createOrganizationSink(() => employeesState.current, () => toolsState.current) });
  ownEmployees.create = (user, input) => knowledge.createOwnEmployee(user, { name: input.name, duty: input.duty });
});

it('a member creates a digital employee on their own computer: it is theirs, bound there, and can be named in the room', async () => {
  const a = await app();
  const id = await computer('user-dev');
  const res = await a.inject({ method: 'POST', url: `/api/v1/workers/${id}/employees`, payload: { name: '开发小助手', duty: '改官网代码' } });
  expect(res.statusCode).toBe(201);
  const { employee, bound } = res.json() as { employee: { employeeId: string; name: string }; bound: boolean };
  expect(bound).toBe(true);
  expect(employee.name).toBe('开发小助手');
  const device = await workersState.registry.get(TENANT, id);
  expect(device?.capabilities.roomAssignments).toEqual([{ employeeId: employee.employeeId, projectId: 'proj-site' }]);
  // The member who created it answers for it; colleagues see it and can hand it work too.
  expect(roomState.current.roster({ userId: 'user-dev', roles: ['employee'], projectScopes: [] }).map((e) => [e.name, e.ownerUserId])).toEqual([['开发小助手', 'user-dev']]);
  expect(roomState.current.roster({ userId: 'user-ops', roles: ['employee'], projectScopes: [] }).map((e) => e.name)).toEqual(['开发小助手']);
  const posted = roomState.current.post({ roomId: 'room-1', tenantId: TENANT, authorUserId: 'user-dev', authorRoles: ['employee'], body: '@开发小助手 修首页', clientMessageId: 'm1' });
  expect(posted.task?.employeeId).toBe(employee.employeeId);
  await a.close();
});

it('only on a computer the person paired themselves, and only with a project folder chosen in Link', async () => {
  const a = await app();
  const theirs = await computer('user-ops');
  expect((await a.inject({ method: 'POST', url: `/api/v1/workers/${theirs}/employees`, payload: { name: 'x', duty: 'y' } })).statusCode).toBe(404);
  const empty = await computer('user-dev', []);
  expect((await a.inject({ method: 'POST', url: `/api/v1/workers/${empty}/employees`, payload: { name: 'x', duty: 'y' } })).json()).toEqual({ error: 'no_project' });
  const two = await computer('user-dev', [
    { id: 'p1', name: 'a', agent: 'claude-code', directory: 'D:/a' },
    { id: 'p2', name: 'b', agent: 'codex', directory: 'D:/b' },
  ]);
  expect((await a.inject({ method: 'POST', url: `/api/v1/workers/${two}/employees`, payload: { name: 'x', duty: 'y' } })).json()).toEqual({ error: 'choose_project' });
  const chosen = await a.inject({ method: 'POST', url: `/api/v1/workers/${two}/employees`, payload: { name: '数据员', duty: '整理数据', projectId: 'p2' } });
  expect(chosen.statusCode).toBe(201);
  await a.close();
});

it('names are unique in the company, and one member keeps a bounded number of employees', async () => {
  const a = await app();
  const id = await computer('user-dev');
  expect((await a.inject({ method: 'POST', url: `/api/v1/workers/${id}/employees`, payload: { name: '助手', duty: '帮忙' } })).statusCode).toBe(201);
  const same = await a.inject({ method: 'POST', url: `/api/v1/workers/${id}/employees`, payload: { name: '助手', duty: '帮忙' } });
  expect(same.statusCode).toBe(409);
  expect(same.json().error).toBe('name_taken');
  const bad = await a.inject({ method: 'POST', url: `/api/v1/workers/${id}/employees`, payload: { name: '@坏名字', duty: '帮忙' } });
  expect(bad.statusCode).toBe(400);
  const ctx = { tenantId: TENANT, userId: 'user-many', roles: ['employee' as const], projectScopes: [] };
  for (let i = 0; i < MAX_OWN_EMPLOYEES; i++) await knowledge.createOwnEmployee(ctx, { name: `员工${i}`, duty: '做事' });
  await expect(knowledge.createOwnEmployee(ctx, { name: '再多一个', duty: '做事' })).rejects.toMatchObject({ code: 'too_many_employees' });
  await a.close();
});
