import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REASON_LIMIT, REJECTED_LIMIT, addRejection, logLine, outcomeOf, rejectionOf, shortReason } from './run-log.mjs';

test('a reason is one short line without keys or tokens', () => {
  assert.equal(shortReason('Error:\n  token sk-abcdefghijklmnop expired'), 'Error: token [redacted] expired');
  assert.equal(shortReason('Bearer saw_abcdefghijklmnopqrstuvwxyz failed'), '[redacted] failed');
  assert.equal(shortReason('x'.repeat(2_000)).length, REASON_LIMIT);
  assert.equal(shortReason(''), null);
  assert.equal(shortReason(undefined), null);
});

test("a refused update keeps its status and the server's code; an unreachable server is status 0", () => {
  assert.deepEqual(rejectionOf('report', { status: 409, body: { error: 'run_replaced' } }), { call: 'report', status: 409, code: 'run_replaced' });
  assert.deepEqual(rejectionOf('progress', { status: 404, body: null }), { call: 'progress', status: 404, code: 'http_404' });
  assert.deepEqual(rejectionOf('report', new Error('fetch failed')), { call: 'report', status: 0, code: 'unreachable' });
  // A code that is not a plain identifier is not passed on.
  assert.deepEqual(rejectionOf('report', { status: 409, body: { error: '<b>no</b>' } }), { call: 'report', status: 409, code: 'http_409' });
});

test('the same refusal twice in a row counts once, and a run keeps a short list', () => {
  const list = [];
  addRejection(list, { call: 'report', status: 500, code: 'http_500' });
  addRejection(list, { call: 'report', status: 500, code: 'http_500' });
  assert.equal(list.length, 1);
  for (let i = 0; i < 20; i++) addRejection(list, { call: 'progress', status: 400 + i, code: 'x' });
  assert.equal(list.length, REJECTED_LIMIT);
});

test("outcomes in the admins' terms", () => {
  assert.deepEqual(outcomeOf({ result: 'done' }), { outcome: 'result', reason: null });
  assert.deepEqual(outcomeOf({ cancelled: true }), { outcome: 'cancelled', reason: null });
  assert.deepEqual(outcomeOf({ authentication: 'codex requires sign-in.' }), { outcome: 'auth', reason: 'codex requires sign-in.' });
  assert.deepEqual(outcomeOf({ failure: 'Agent CLI did not return a completed result.' }), { outcome: 'failure', reason: 'Agent CLI did not return a completed result.' });
  assert.match(logLine({ kind: 'error', reason: 'x' }), /^LINK_ERROR:/);
});
