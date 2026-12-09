import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePath, insideFolder, runTool, safeName, TOOLS } from './room-docs-mcp.mjs';
import { roomDocsServer, ROOM_DOCS_HINT } from './agent.mjs';

function setup() {
  const folder = mkdtempSync(join(tmpdir(), 'room docs '));
  const bridgeFile = join(mkdtempSync(join(tmpdir(), 'room bridge ')), 'bridge.json');
  writeFileSync(bridgeFile, JSON.stringify({ url: 'http://127.0.0.1:4567/room-docs', secret: 's3cret' }));
  const calls = [];
  const docs = { doc_1: { id: 'doc_1', name: '需求.md', mimeType: 'text/markdown', size: 6, uploaderKind: 'user', uploaderName: 'owner', createdAt: '2026-11-30T00:00:00.000Z' } };
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, auth: init.headers.authorization, body });
    const op = url.split('/').pop();
    const json = (status, data) => ({ ok: status < 300, status, json: async () => data });
    if (op === 'list') return json(200, { documents: Object.values(docs) });
    if (op === 'read') return docs[body.documentId] ? json(200, { document: docs[body.documentId], readable: true, text: '# 需求', offset: 0, total: 4, nextOffset: null }) : json(404, { error: 'document_not_found' });
    if (op === 'download') return json(200, { document: docs.doc_1, base64: Buffer.from('# 需求').toString('base64') });
    if (op === 'upload') return json(201, { document: { ...docs.doc_1, id: 'doc_2', name: body.name, uploaderKind: 'employee', uploaderName: '分析员' } });
    return json(404, {});
  };
  return { folder, env: { SUPERAGENT_ROOM_DOCS_FILE: bridgeFile, SUPERAGENT_ROOM_DOCS_DIR: folder }, fetcher, calls };
}

test('paths stay inside the project folder and never overwrite', () => {
  const folder = mkdtempSync(join(tmpdir(), 'room docs '));
  assert.equal(insideFolder(folder, '../escape.txt'), null);
  // Windows-rooted paths point outside the folder on every platform (on Linux/macOS they are not folder names).
  assert.equal(insideFolder(folder, 'C:/Windows/win.ini'), null);
  assert.equal(insideFolder(folder, '\\\\server\\share\\win.ini'), null);
  assert.equal(insideFolder(folder, '\\Windows\\win.ini'), null);
  assert.equal(insideFolder(folder, '/etc/passwd'), null);
  // An absolute path that is inside the folder is still fine.
  assert.ok(insideFolder(folder, join(realpathSync(folder), 'out', 'r.docx')).endsWith(join('out', 'r.docx')));
  assert.equal(insideFolder(folder, ''), null);
  assert.ok(insideFolder(folder, 'out/report.docx').endsWith(join('out', 'report.docx')));
  assert.equal(insideFolder(folder, 'missing.txt', { mustExist: true }), null);
  writeFileSync(join(folder, 'a.txt'), 'x');
  assert.equal(freePath(join(folder, 'a.txt')), join(folder, 'a (1).txt'));
  assert.equal(safeName('..\\..\\a:b.txt'), 'a_b.txt');
});

test('lists, reads, downloads and uploads through the Link bridge with the task secret', async () => {
  const { folder, env, fetcher, calls } = setup();
  const listed = await runTool('room_documents_list', {}, { env, fetcher });
  assert.deepEqual(listed.documents.map((doc) => doc.name), ['需求.md']);
  assert.equal(calls[0].url, 'http://127.0.0.1:4567/room-docs/list');
  assert.equal(calls[0].auth, 'Bearer s3cret');
  assert.equal((await runTool('room_document_read', { documentId: 'doc_1' }, { env, fetcher })).text, '# 需求');
  await assert.rejects(runTool('room_document_read', { documentId: 'doc_9' }, { env, fetcher }), /No such document/);

  const saved = await runTool('room_document_download', { documentId: 'doc_1' }, { env, fetcher });
  assert.equal(readFileSync(saved.savedTo, 'utf8'), '# 需求');
  assert.equal(saved.relativePath, join('room-documents', '需求.md'));
  const again = await runTool('room_document_download', { documentId: 'doc_1' }, { env, fetcher });
  assert.equal(again.relativePath, join('room-documents', '需求 (1).md'));
  await assert.rejects(runTool('room_document_download', { documentId: 'doc_1', saveAs: '../x.md' }, { env, fetcher }), /inside the project folder/);

  mkdirSync(join(folder, 'out'));
  writeFileSync(join(folder, 'out', '报价.csv'), 'a,b\n1,2');
  const up = await runTool('room_document_upload', { path: 'out/报价.csv' }, { env, fetcher });
  assert.equal(up.uploaded.name, '报价.csv');
  assert.equal(Buffer.from(calls.at(-1).body.base64, 'base64').toString(), 'a,b\n1,2');
  await assert.rejects(runTool('room_document_upload', { path: '../secret.txt' }, { env, fetcher }), /inside the project folder/);
  await assert.rejects(runTool('room_documents_list', {}, { env: { SUPERAGENT_ROOM_DOCS_DIR: folder }, fetcher }), /not available/);
});

test('the server config keeps the secret off the command line and is removed afterwards', () => {
  const room = roomDocsServer({ directory: 'C:/work' }, { url: 'http://127.0.0.1:1/room-docs', secret: 'abc' });
  assert.ok(!room.server.args.join(' ').includes('abc'));
  assert.equal(JSON.parse(readFileSync(room.server.env.SUPERAGENT_ROOM_DOCS_FILE, 'utf8')).secret, 'abc');
  room.cleanup();
  assert.equal(existsSync(room.server.env.SUPERAGENT_ROOM_DOCS_FILE), false);
  assert.equal(roomDocsServer({ directory: 'C:/work' }, null), null);
  assert.match(ROOM_DOCS_HINT, /room_document_upload/);
});

test('knowledge_search goes through Link for this task and says where each passage comes from', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-'));
  const bridgeFile = join(dir, 'bridge.json');
  writeFileSync(bridgeFile, JSON.stringify({ url: 'http://127.0.0.1:4567/room-docs', secret: 's3cret' }));
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    if (url.endsWith('/knowledge-search')) return Response.json({ results: [{ id: 'd1', version: 'v1', title: '发布流程', quote: '上线前先在预发验证。', locator: '发布流程.md#L3', scope: 'personal' }] });
    return Response.json({ title: '发布流程', text: '全文', truncated: false });
  };
  const env = { SUPERAGENT_ROOM_DOCS_FILE: bridgeFile, SUPERAGENT_ROOM_DOCS_DIR: dir };
  const found = await runTool('knowledge_search', { query: '发布' }, { env, fetcher });
  assert.equal(calls[0].url, 'http://127.0.0.1:4567/room-docs/knowledge-search');
  assert.deepEqual(calls[0].body, { query: '发布' });
  assert.deepEqual(found.results[0], { documentId: 'd1', version: 'v1', title: '发布流程', passage: '上线前先在预发验证。', where: '发布流程.md#L3', from: "your owner's own knowledge" });
  const read = await runTool('knowledge_read', { documentId: 'd1', version: 'v1' }, { env, fetcher });
  assert.equal(read.text, '全文');
  await assert.rejects(runTool('knowledge_search', { query: ' ' }, { env, fetcher }), /query is required/);
});

test('asks the room for a sealed credential, waits for it, and reads it only by id', async () => {
  const { folder, env } = setup();
  const calls = [];
  let status = 'requested';
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ op: url.split('/').pop(), body });
    const json = (code, data) => ({ ok: code < 300, status: code, json: async () => data });
    const op = url.split('/').pop();
    if (op === 'secret-list') return json(200, { secrets: [] });
    if (op === 'secret-request') return json(200, { secret: { secretId: 's-1', label: body.label, kind: body.kind, status: 'requested' } });
    if (op === 'secret-wait') return json(200, { secret: { secretId: 's-1', label: 'GitHub 登录', kind: 'login', status, username: 'eb***@gmail.com' } });
    if (op === 'secret-value') return status === 'provided' ? json(200, { value: 'pw', username: 'eb@gmail.com' }) : json(409, { error: 'not_provided' });
    return json(404, {});
  };
  assert.match((await runTool('room_secrets_list', {}, { env, fetcher })).note, /room_secret_request/);
  const asked = await runTool('room_secret_request', { label: 'GitHub 登录', kind: 'login', note: '提交 PR' }, { env, fetcher });
  assert.equal(asked.secretId, 's-1');
  assert.deepEqual(calls.at(-1).body, { label: 'GitHub 登录', kind: 'login', note: '提交 PR' });
  assert.match((await runTool('room_secret_wait', { secretId: 's-1' }, { env, fetcher })).next, /again/);
  await assert.rejects(runTool('room_secret_read', { secretId: 's-1' }, { env, fetcher }), /room_secret_wait/);
  status = 'provided';
  assert.match((await runTool('room_secret_wait', { secretId: 's-1' }, { env, fetcher })).next, /browser_type/);
  assert.equal((await runTool('room_secret_read', { secretId: 's-1' }, { env, fetcher })).value, 'pw');
  await assert.rejects(runTool('room_secret_request', {}, { env, fetcher }), /label/);
  assert.ok(existsSync(folder));
});

test('room_task_open puts what was asked in conversation on the board, with a title and a done-when', async () => {
  const { env } = setup();
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ op: url.split('/').pop(), body: JSON.parse(init.body) });
    const json = (code, data) => ({ ok: code < 300, status: code, json: async () => data });
    return calls.length === 1
      ? json(200, { task: { code: 'T-7', title: '导出上周的销售数据', doneWhen: '表格发到群里' } })
      : json(409, { error: 'task_closed' });
  };
  assert.ok(TOOLS.some((tool) => tool.name === 'room_task_open'));
  const opened = await runTool('room_task_open', { title: ' 导出上周的销售数据 ', done_when: '表格发到群里' }, { env, fetcher });
  assert.equal(opened.code, 'T-7');
  assert.deepEqual(calls[0], { op: 'task-open', body: { title: '导出上周的销售数据', doneWhen: '表格发到群里' } });
  await assert.rejects(runTool('room_task_open', { title: 'x' }, { env, fetcher }), /already finished or cancelled/);
  await assert.rejects(runTool('room_task_open', {}, { env, fetcher }), /title is required/);
});

test('the shared board: read it, claim a thing, update progress, register an outside action, start a discussion', async () => {
  const { env } = setup();
  const calls = [];
  const fetcher = async (url, init) => {
    const op = url.split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ op, body });
    if (op === 'board') return body.task === 'T-9' ? Response.json({ error: 'task_not_found' }, { status: 404 }) : Response.json({ tasks: [{ code: 'T-1' }] });
    if (op === 'board-claim') return Response.json(body.object === 'a.ts' ? { granted: true, object: 'a.ts' } : { granted: false, object: body.object, heldBy: { code: 'T-1' } });
    if (op === 'external') return body.text === '已发过' ? Response.json({ error: 'already_done' }, { status: 409 }) : Response.json({ external: { what: body.text, state: body.state } });
    return Response.json({ topic: { id: 'topic_1' } });
  };
  const run = (name, args) => runTool(name, args, { env, fetcher });
  for (const name of ['room_board', 'room_claim', 'room_progress', 'room_external', 'room_topic_start', 'room_topics']) assert.ok(TOOLS.some((tool) => tool.name === name));
  assert.deepEqual((await run('room_board', {})).tasks, [{ code: 'T-1' }]);
  await assert.rejects(run('room_board', { task: 'T-9' }), /No such task on the board/);
  assert.equal((await run('room_claim', { object: ' a.ts ' })).granted, true);
  const refused = await run('room_claim', { object: 'b.ts' });
  assert.equal(refused.heldBy.code, 'T-1');
  assert.match(refused.note, /Do not change it/);
  await run('room_progress', { text: '初稿完成', next: '配图' });
  assert.deepEqual(calls.at(-1), { op: 'progress', body: { text: '初稿完成', next: '配图' } });
  assert.match((await run('room_external', { what: '发布笔记', state: 'started' })).note, /confirmed/);
  await assert.rejects(run('room_external', { what: '已发过', state: 'started' }), /Do not do it again/);
  await run('room_topic_start', { question: '先做哪个', participants: ['甲', '乙'], minutes: 5 });
  assert.deepEqual(calls.at(-1), { op: 'topic-start', body: { question: '先做哪个', participants: ['甲', '乙'], minutes: 5 } });
});

test('room_schedule puts repeating work on the platform calendar and says what the platform answered', async () => {
  const { env } = setup();
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ op: url.split('/').pop(), body: JSON.parse(init.body) });
    const json = (code, data) => ({ ok: code < 300, status: code, json: async () => data });
    return calls.length === 1 ? json(200, { ok: true, message: '定时任务建好了：「每日 Shorts」每天 14:00' })
      : calls.length === 2 ? json(200, { ok: false, message: '只有管理员才能安排它的定时任务。' })
        : json(409, { error: 'no_person' });
  };
  assert.ok(TOOLS.some((tool) => tool.name === 'room_schedule'));
  const made = await runTool('room_schedule', { op: 'create', title: ' 每日 Shorts ', work: '制作并排期一支 Shorts', done_when: '已排期', when: { freq: 'daily', time: '14:00' } }, { env, fetcher });
  assert.equal(made.ok, true);
  assert.match(made.message, /定时任务建好了/);
  assert.deepEqual(calls[0], { op: 'schedule', body: { op: 'create', title: '每日 Shorts', work: '制作并排期一支 Shorts', doneWhen: '已排期', rule: { freq: 'daily', time: '14:00' } } });
  const refused = await runTool('room_schedule', { op: 'pause', target: '每日 Shorts' }, { env, fetcher });
  assert.equal(refused.ok, false);
  assert.match(refused.note, /not done/);
  assert.deepEqual(calls[1].body, { op: 'pause', target: '每日 Shorts' });
  await assert.rejects(runTool('room_schedule', { op: 'list' }, { env, fetcher }), /started by the calendar/);
  await assert.rejects(runTool('room_schedule', { op: 'create', title: 'x' }, { env, fetcher }), /create needs title, work and when/);
});
