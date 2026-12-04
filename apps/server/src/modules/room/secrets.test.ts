import Fastify from 'fastify';
import { beforeEach, expect, it } from 'vitest';
import { setFallbackTenant } from '../../tenancy.js';
import { registerWorker, resetWorkers, workerLinkModule, workersState } from '../workers/index.js';
import { resetDocuments } from './documents.js';
import { bindRoomStore, createCommandRoom, roomModule, roomState } from './index.js';
import { maskUsername, resetSecrets } from './secrets.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
setFallbackTenant(tenantId);
const employeeId = 'employee-a';
const projectId = 'project-a';
const PASSWORD = 'S3cret-pass!';

beforeEach(() => {
  resetDocuments();
  resetSecrets();
  resetWorkers();
  bindRoomStore(null);
  roomState.current = createCommandRoom([
    { id: employeeId, name: 'developer', ownerUserId: 'dev-owner', status: 'offline' },
    { id: 'employee-b', name: '分析员', ownerUserId: 'other-owner', status: 'offline' },
  ]);
});

async function setup() {
  const app = Fastify();
  let who = { tenantId, userId: 'owner', roles: ['owner'] as ('owner' | 'employee')[], projectScopes: [] as string[] };
  app.addHook('preHandler', async (request) => { request.user = who; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const target = await registerWorker(workersState.registry, {
    tenantId, name: 'Link', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId, employeeId }] },
  }, Date.now());
  const other = await registerWorker(workersState.registry, {
    tenantId, name: 'Other', kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId: 'project-b', employeeId: 'employee-b' }] },
  }, Date.now());
  const auth = (token: string) => ({ authorization: 'Bearer ' + token });
  const posted = (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@developer 把分支提交 PR', clientMessageId: 'ask-1' } })).json();
  const wake = (await app.inject({ method: 'POST', url: '/link/poll', headers: auth(target.token), payload: { waitMs: 0 } })).json().events[0];
  const runId = wake.payload.roomTaskId as string;
  const link = (token: string, action: string, payload: object = {}) =>
    app.inject({ method: 'POST', url: '/link/room-documents/' + action, headers: auth(token), payload: { roomTaskId: runId, ...payload } });
  return { app, target, other, link, runId, task: posted.task, as: (next: typeof who) => { who = next; } };
}

it('hides most of an account name', () => {
  expect(maskUsername('ebin198351@gmail.com')).toBe('eb***@gmail.com');
  expect(maskUsername('octocat')).toBe('oc***');
  expect(maskUsername('a')).toBe('a***');
});

it('lets an employee ask for a login in the room, and use it without the value ever showing', async () => {
  const { app, target, other, link, runId, task, as } = await setup();

  // The employee asks: a sealed card appears in the room, as its message on the task.
  const asked = await link(target.token, 'secret-request', { label: 'GitHub 登录', kind: 'login', note: '提交 PR 需要' });
  expect(asked.statusCode).toBe(200);
  const { secretId } = asked.json().secret;
  expect(asked.json().secret).toMatchObject({ label: 'GitHub 登录', kind: 'login', status: 'requested' });
  const owner = { userId: 'owner', roles: ['owner' as const], projectScopes: [] };
  const card = roomState.current.eventsAfter('room-1', 0, owner).find((m) => m.clientMessageId === `worker-secret:${secretId}`);
  expect(card).toMatchObject({ authorUserId: 'dev-owner', taskIds: [task.id] });
  expect(card!.body).toContain('密文框');

  // Not filled in yet: waiting returns the open request, reading has nothing.
  expect((await link(target.token, 'secret-wait', { secretId, waitMs: 0 })).json().secret.status).toBe('requested');
  expect((await link(target.token, 'secret-value', { secretId })).statusCode).toBe(409);

  // The room lists the card with a field to fill in for the person who gave the task.
  const listed = (await app.inject({ method: 'GET', url: '/room/secrets?roomId=room-1' })).json().secrets;
  expect(listed).toMatchObject([{ id: secretId, status: 'requested', requestedBy: 'employee', canProvide: true, messageId: card!.id }]);

  // Someone who does not answer for the work cannot fill it in or see it.
  as({ tenantId, userId: 'stranger', roles: ['employee'], projectScopes: [] });
  expect((await app.inject({ method: 'GET', url: '/room/secrets?roomId=room-1' })).json().secrets).toEqual([]);
  expect((await app.inject({ method: 'POST', url: `/room/secrets/${secretId}/provide`, payload: { username: 'x', value: 'y' } })).statusCode).toBe(404);
  as({ tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] });

  // A login needs the account too.
  expect((await app.inject({ method: 'POST', url: `/room/secrets/${secretId}/provide`, payload: { value: PASSWORD } })).json().error).toBe('missing_username');
  const provided = await app.inject({ method: 'POST', url: `/room/secrets/${secretId}/provide`, payload: { username: 'ebin198351@gmail.com', value: PASSWORD } });
  expect(provided.statusCode).toBe(200);
  expect(provided.json().secret).toMatchObject({ status: 'provided', usernameHint: 'eb***@gmail.com', providedBy: 'owner', canProvide: false, canRevoke: true });
  expect(provided.body).not.toContain(PASSWORD);
  // The first answer counts.
  expect((await app.inject({ method: 'POST', url: `/room/secrets/${secretId}/provide`, payload: { username: 'a', value: 'b' } })).statusCode).toBe(409);
  // Nothing a person reads carries the value: not the list, not the conversation.
  expect((await app.inject({ method: 'GET', url: '/room/secrets?roomId=room-1' })).body).not.toContain(PASSWORD);
  expect(JSON.stringify(roomState.current.snapshot())).not.toContain(PASSWORD);

  // The employee's wait returns, its list shows the account partly hidden, and only its computer reads the value.
  expect((await link(target.token, 'secret-wait', { secretId })).json().secret).toMatchObject({ status: 'provided', username: 'eb***@gmail.com' });
  expect((await link(target.token, 'secret-list')).json().secrets).toMatchObject([{ secretId, status: 'provided' }]);
  expect((await link(target.token, 'secret-value', { secretId })).json()).toEqual({ value: PASSWORD, username: 'ebin198351@gmail.com' });
  expect((await link(other.token, 'secret-value', { secretId })).statusCode).toBe(404);

  // If the employee repeats it in a report, the room never shows it.
  const reported = await app.inject({ method: 'POST', url: `/link/room-tasks/${encodeURIComponent(runId)}/report`, headers: { authorization: 'Bearer ' + target.token }, payload: { body: `已登录，用的密码是 ${PASSWORD}，PR 已创建。` } });
  expect(reported.statusCode).toBe(200);
  expect(JSON.stringify(roomState.current.snapshot())).not.toContain(PASSWORD);
  expect(reported.json().body).toContain('••••••');

  // Taken back: the employee can no longer read it.
  expect((await app.inject({ method: 'POST', url: `/room/secrets/${secretId}/revoke` })).json().secret.status).toBe('revoked');
  expect((await link(target.token, 'secret-value', { secretId })).statusCode).toBe(409);
  expect((await link(target.token, 'secret-list')).json().secrets).toEqual([]);
});
