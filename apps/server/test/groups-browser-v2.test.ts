import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { MemoryGroupStore } from '../src/modules/groups/store.js';

it('scopes browser actions to the signed-in seat and route group, keeping MCP closed to browser origins', async () => {
  bindGroupStore(new MemoryGroupStore());
  const app = await buildApp({ auth: { mode: 'dev', platformTenantId: 'test' } });
  try {
    const post = (path: string, payload: object, who = 'alice', flag = '1') =>
      app.inject({
        method: 'POST',
        url: '/api/v1/groups/' + path,
        headers: { 'x-dev-user': who + '|employee', 'x-group-action': flag, origin: 'http://localhost:5173' },
        payload,
      });
    const { group, seat } = (await post('', { name: 'Team', displayName: 'Alice' })).json();
    const bob = (await post(group.id + '/seats', { kind: 'human', userId: 'bob', displayName: 'Bob' })).json().seat;
    const base = group.id + '/actions/';
    const msg = { clientMessageId: 'same', text: '@Bob check this', groupId: 'ignored' };
    expect((await post(base + 'send', msg, 'alice', '')).statusCode).toBe(400);
    expect((await post(base + 'send', msg, 'mallory')).statusCode).toBe(403);
    expect((await post(base + 'send', { ...msg, seatId: bob.id })).statusCode).toBe(403);
    expect((await post('mcp', msg)).statusCode).toBe(403);
    expect((await post(base + 'send', msg)).json().message).toMatchObject({
      authorSeatId: seat.id,
      mentions: [bob.id],
    });
    expect((await post(base + 'send', msg)).json().duplicate).toBe(true);
    expect(
      (
        await post(base + 'send', {
          kind: 'assign',
          text: 'review',
          clientMessageId: 'a',
          task: { title: 'review', owner: 'Alice', verifier: 'Bob' },
        })
      ).json().task.state,
    ).toBe('todo');
    expect((await post(base + 'task', { action: 'list' })).json().tasks).toHaveLength(1);
    const started = await post(base + 'discuss', {
      action: 'start',
      question: 'Which one?',
      participants: ['Alice', 'Bob'],
      summarizer: 'Bob',
      rounds: 1,
      clientMessageId: 'd',
    });
    const id = started.json().discussion.id;
    for (const who of ['alice', 'bob'])
      expect((await post(base + 'discuss', { action: 'speak', id, text: who }, who)).statusCode).toBe(200);
    expect(
      (await post(base + 'discuss', { action: 'summarize', id, text: 'A' }, 'bob')).json().discussion.conclusion.by,
    ).toBe('Bob');
  } finally {
    await app.close();
  }
});
