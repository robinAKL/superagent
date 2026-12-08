import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.SUPERAGENT_BROWSER_DISABLED = '1';
process.env.SUPERAGENT_DESKTOP_DISABLED = '1';
process.env.SUPERAGENT_AFTER_ANSWER_MS = '1500';
const { launchAgent } = await import('./agent.mjs');

/** A Codex stand-in: reads the prompt, prints its answer and the end of the turn, then does `after`. */
function fakeCodex(after) {
  const directory = mkdtempSync(join(tmpdir(), 'link finish '));
  const executable = join(directory, 'codex.mjs');
  writeFileSync(executable, `
    import { spawn } from 'node:child_process';
    let prompt = '';
    for await (const chunk of process.stdin) prompt += chunk;
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'session-1' }));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Files: a.txt, b.txt' } }));
    console.log(JSON.stringify({ type: 'turn.completed' }));
    ${after}
  `);
  return { directory, executable, agent: 'codex' };
}

async function run(project) {
  const started = Date.now();
  const { completed } = launchAgent(project, 'List the files', null, () => {}, null, { browser: null });
  const outcome = await Promise.race([completed, new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 20_000))]);
  return { outcome, ms: Date.now() - started };
}

test('stops a client that printed its final answer but does not exit, and reports the answer', async () => {
  const project = fakeCodex(`setInterval(() => {}, 1000);`);
  const { outcome, ms } = await run(project);
  assert.equal(outcome.result, 'Files: a.txt, b.txt');
  assert.equal(outcome.stoppedAfterAnswer, true);
  assert.ok(ms < 15_000, `took ${ms} ms`);
});

test('a client that ends normally is reported as before', async () => {
  const { outcome } = await run(fakeCodex(''));
  assert.deepEqual(outcome, { result: 'Files: a.txt, b.txt', exitCode: 0 });
});
