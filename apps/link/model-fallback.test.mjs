import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { WorkerLink } from './link.mjs';

process.env.SUPERAGENT_LIVE_DISABLED = '1';
process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1';
process.env.SUPERAGENT_BROWSER_DISABLED = '1';
process.env.SUPERAGENT_DESKTOP_DISABLED = '1';

test('a model the client refuses: the task runs again on the default model, and the model is not tried again', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'superagent-model-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(root, 'ops'));
  const events = [];
  const reports = [];
  const progress = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.pathname.endsWith('/poll')) { await delay(20); return Response.json({ events: events.filter((event) => event.seq > body.since) }); }
    if (url.pathname.endsWith('/permissions')) return Response.json({ policies: { operations: { mode: 'full', model: 'gpt-6.3' } } });
    if (url.pathname.endsWith('/report')) reports.push(body.body);
    if (url.pathname.endsWith('/progress') || body.kind === 'progress') progress.push(body.body);
    return Response.json({});
  };
  const used = [];
  const launch = (project, prompt, session, notify, approver, { model } = {}) => {
    used.push(model ?? null);
    return {
      completed: Promise.resolve(model === 'gpt-6.3'
        ? { failure: "Agent CLI did not return a completed result. The 'gpt-6.3' model is not supported when using Codex with a ChatGPT account." }
        : { result: '完成' }),
      cancel() {},
    };
  };
  const projects = { operations: { directory: join(root, 'ops'), executable: join(root, 'codex.exe'), agent: 'codex' } };
  const link = new WorkerLink({ endpoint: 'http://127.0.0.1', stateFile: join(root, 'state.json'), workspaceRoot: root, projects }, 'test-token', {
    fetcher, launch, desktop: async () => 'available', discover: async () => null, openBrowser: () => 'opened', signInRequest: () => null,
  });
  const stop = new AbortController();
  const running = link.start(stop.signal);
  t.after(async () => { stop.abort(); await running.catch(() => {}); });

  events.push({ seq: 1, kind: 'wake', payload: { roomTaskId: 'task_1', projectId: 'operations', prompt: '写文案' } });
  for (let i = 0; i < 200 && !reports.length; i++) await delay(20);
  assert.deepEqual(reports, ['完成']);
  assert.deepEqual(used, ['gpt-6.3', null]);

  // The next task skips the refused model at once.
  events.push({ seq: 2, kind: 'wake', payload: { roomTaskId: 'task_2', projectId: 'operations', prompt: '再写一条' } });
  for (let i = 0; i < 200 && reports.length < 2; i++) await delay(20);
  assert.deepEqual(reports, ['完成', '完成']);
  assert.deepEqual(used, ['gpt-6.3', null, null]);
});

test('the client’s configured default is refused too: the task runs on the model the client lists as the account’s default', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'superagent-model-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await mkdir(join(root, 'ops'));
  const events = [];
  const reports = [];
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.pathname.endsWith('/poll')) { await delay(20); return Response.json({ events: events.filter((event) => event.seq > body.since) }); }
    if (url.pathname.endsWith('/permissions')) return Response.json({ policies: { operations: { mode: 'full', model: 'gpt-6.3' } } });
    if (url.pathname.endsWith('/report')) reports.push(body.body);
    return Response.json({});
  };
  const used = [];
  const refused = (name) => ({ failure: `Agent CLI did not return a completed result. The '${name}' model is not supported when using Codex with a ChatGPT account.` });
  const launch = (project, prompt, session, notify, approver, { model } = {}) => {
    used.push(model ?? null);
    // config.toml names gpt-6.3-astra, which this account cannot use either.
    return { completed: Promise.resolve(model === 'gpt-6.2-sol' ? { result: '完成' } : refused(model ?? 'gpt-6.3-astra')), cancel() {} };
  };
  const projects = { operations: { directory: join(root, 'ops'), executable: join(root, 'codex.exe'), agent: 'codex' } };
  const link = new WorkerLink({ endpoint: 'http://127.0.0.1', stateFile: join(root, 'state.json'), workspaceRoot: root, projects }, 'test-token', {
    fetcher, launch, desktop: async () => 'available', discover: async () => null, openBrowser: () => 'opened', signInRequest: () => null,
    models: async () => [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', isDefault: true }, { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' }],
  });
  const stop = new AbortController();
  const running = link.start(stop.signal);
  t.after(async () => { stop.abort(); await running.catch(() => {}); });
  await delay(200); // the first heartbeat asks the client for its models

  events.push({ seq: 1, kind: 'wake', payload: { roomTaskId: 'task_1', projectId: 'operations', prompt: '写文案' } });
  for (let i = 0; i < 200 && !reports.length; i++) await delay(20);
  assert.deepEqual(reports, ['完成']);
  assert.deepEqual(used, ['gpt-6.3', null, 'gpt-6.2-sol']);
});
