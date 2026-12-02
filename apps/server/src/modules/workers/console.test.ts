import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import type { Role } from '@superagent/shared';
import { resetWorkers, workerLinkModule, workersModule, workersState } from './index.js';
import { registerWorker } from './registry.js';
import { capped, withinCap } from './policy-cap.js';

/** P4: people manage their own computers' employees and approvals; the company sets a limit on what that may allow. */
const TENANT = '55555555-5555-4555-8555-555555555555';

async function app(): Promise<FastifyInstance> {
  const a = Fastify();
  a.addHook('preHandler', async (req) => {
    const raw = typeof req.headers['x-test-user'] === 'string' ? req.headers['x-test-user'] : 'admin|admin';
    const [userId, role] = raw.split('|');
    req.user = { userId: userId!, roles: [role as Role], tenantId: TENANT, projectScopes: [] };
  });
  await a.register(workersModule, { prefix: '/api/v1/workers' });
  await a.register(workerLinkModule, { prefix: '/api/v1/worker-link' });
  return a;
}

const DEV = { 'x-test-user': 'user-dev|employee' };
const OPS = { 'x-test-user': 'user-ops|employee' };

async function computer(createdBy: string) {
  return registerWorker(workersState.registry, {
    tenantId: TENANT, name: `${createdBy} PC`, kind: 'link', createdBy,
    capabilities: { projects: [{ id: 'p1', name: 'site', agent: 'claude-code' }], roomAssignments: [{ employeeId: `emp-${createdBy}`, projectId: 'p1' }] },
  }, Date.now());
}

beforeEach(() => { resetWorkers(); });

it('limits rank strict < standard < full', () => {
  expect(withinCap('full', 'standard')).toBe(false);
  expect(capped('full', 'standard')).toBe('standard');
  expect(capped('strict', 'standard')).toBe('strict');
});

it('each person sees and decides the requests from their own computers; a manager sees all', async () => {
  const a = await app();
  const mine = await computer('user-dev');
  const theirs = await computer('user-ops');
  const ask = async (token: string) => (await a.inject({
    method: 'POST', url: '/api/v1/worker-link/approvals', headers: { authorization: `Bearer ${token}` },
    payload: { tool: 'Bash', input: { command: 'npm test' }, summary: 'Run the tests' },
  })).json().approval.id as string;
  const myRequest = await ask(mine.token);
  const theirRequest = await ask(theirs.token);

  const listed = async (headers: Record<string, string>) => (await a.inject({ method: 'GET', url: '/api/v1/workers/approvals', headers })).json().approvals.map((item: { id: string }) => item.id).sort();
  expect(await listed(DEV)).toEqual([myRequest]);
  expect(await listed(OPS)).toEqual([theirRequest]);
  expect(await listed({})).toEqual([myRequest, theirRequest].sort());

  expect((await a.inject({ method: 'POST', url: `/api/v1/workers/approvals/${theirRequest}/decide`, headers: DEV, payload: { decision: 'allow' } })).statusCode).toBe(403);
  const decided = await a.inject({ method: 'POST', url: `/api/v1/workers/approvals/${myRequest}/decide`, headers: DEV, payload: { decision: 'allow' } });
  expect(decided.statusCode).toBe(200);
  expect(decided.json().approval.status).toBe('allowed');
  await a.close();
});

it('people set their employees\' mode up to the company limit; a lower limit also lowers what Link runs with', async () => {
  const a = await app();
  const { worker, token } = await computer('user-dev');
  const set = (mode: string) => a.inject({ method: 'POST', url: `/api/v1/workers/${worker.id}/permissions`, headers: DEV, payload: { employeeId: 'emp-user-dev', mode } });
  expect((await set('full')).statusCode).toBe(200);
  expect((await a.inject({ method: 'GET', url: '/api/v1/workers/policy', headers: DEV })).json()).toMatchObject({ policy: { maxMode: 'full' }, canSet: false });

  // Only a manager sets the limit.
  expect((await a.inject({ method: 'PUT', url: '/api/v1/workers/policy', headers: DEV, payload: { maxMode: 'full' } })).statusCode).toBe(403);
  expect((await a.inject({ method: 'PUT', url: '/api/v1/workers/policy', payload: { maxMode: 'standard' } })).json().policy.maxMode).toBe('standard');

  // Above it is refused; what was already chosen is lowered where Link reads it.
  const refused = await set('full');
  expect(refused.statusCode).toBe(409);
  expect(refused.json()).toEqual({ error: 'above_company_limit', maxMode: 'standard' });
  expect((await set('strict')).statusCode).toBe(200);
  await set('standard');
  await workersState.registry.patchCapabilities(TENANT, worker.id, { permissions: { 'emp-user-dev': { mode: 'full' } } });
  const read = (await a.inject({ method: 'POST', url: '/api/v1/worker-link/permissions', headers: { authorization: `Bearer ${token}` }, payload: {} })).json();
  expect(read.modes).toEqual({ 'emp-user-dev': 'standard' });
  expect(read.policies.p1.mode).toBe('standard');
  // The tray's one-click switch respects it too.
  expect((await a.inject({ method: 'POST', url: '/api/v1/worker-link/permissions/mode', headers: { authorization: `Bearer ${token}` }, payload: { mode: 'full' } })).statusCode).toBe(409);
  await a.close();
});
