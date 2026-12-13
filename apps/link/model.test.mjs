import test from 'node:test';
import assert from 'node:assert/strict';
import { headlessArgs, modelArgs } from './agents.mjs';
import { cleanPolicy } from './policy.mjs';

test('the model chosen in the console goes on each client command line', () => {
  assert.deepEqual(modelArgs('claude-code', 'opus'), ['--model', 'opus']);
  assert.deepEqual(modelArgs('codex', 'gpt-6.3'), ['-c', 'model="gpt-6.3"']);
  assert.deepEqual(modelArgs('gemini', 'gemini-3-pro'), ['-m', 'gemini-3-pro']);
  assert.deepEqual(modelArgs('codex', null), []);
  assert.deepEqual(modelArgs('codex', 'gpt; rm -rf /'), []);
  assert.ok(headlessArgs('cursor', { model: 'sonnet' }).includes('sonnet'));
});

test('the policy keeps a valid model and drops anything else', () => {
  assert.equal(cleanPolicy({ mode: 'full', model: 'gpt-6.3' }).model, 'gpt-6.3');
  assert.equal(cleanPolicy({ mode: 'full', model: '--dangerous' }).model, undefined);
  assert.equal(cleanPolicy({ mode: 'full' }).model, undefined);
});
