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

test('Codex is asked which models the signed-in account may use', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { listModels } = await import('./agent.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'models-'));
  const fake = join(dir, 'codex.mjs');
  writeFileSync(fake, `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') console.log(JSON.stringify({ id: m.id, result: {} }));
  if (m.method === 'model/list') console.log(JSON.stringify({ id: m.id, result: { data: [
    { id: 'gpt-6', model: 'gpt-6', displayName: 'GPT-6', isDefault: true },
    { id: 'gpt-6-mini', model: 'gpt-6-mini', displayName: 'GPT-6 mini' },
    { id: 'bad one', model: 'bad one' },
  ] } }));
});
`);
  const models = await listModels({ agent: 'codex', executable: fake, directory: dir });
  assert.deepEqual(models, [{ id: 'gpt-6', label: 'GPT-6', isDefault: true }, { id: 'gpt-6-mini', label: 'GPT-6 mini' }]);
  assert.equal((await listModels({ agent: 'claude-code' }))[0].id, 'opus');
  assert.equal(await listModels({ agent: 'gemini' }), null);
});
