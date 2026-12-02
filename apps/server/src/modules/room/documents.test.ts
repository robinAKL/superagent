import Fastify from 'fastify';
import { deflateRawSync } from 'node:zlib';
import { beforeEach, expect, it } from 'vitest';
import { setFallbackTenant } from '../../tenancy.js';
import { registerWorker, resetWorkers, workerLinkModule, workersState } from '../workers/index.js';
import { attachmentHeader, cleanName, decodeText, extractText, readPage, resetDocuments } from './documents.js';
import { bindRoomStore, createCommandRoom, roomModule, roomState } from './index.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
setFallbackTenant(tenantId);
const employeeId = 'employee-a';
const projectId = 'project-a';

/** A minimal zip (deflate) for OOXML fixtures. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8');
    const data = deflateRawSync(raw);
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

beforeEach(() => {
  resetDocuments();
  resetWorkers();
  bindRoomStore(null);
  roomState.current = createCommandRoom([{ id: employeeId, name: '分析员', ownerUserId: 'analyst-user', status: 'offline' }]);
});

it('reads text, Word, PowerPoint and Excel files, and pages long text', () => {
  expect(decodeText(Buffer.from('\ufeff你好', 'utf8'))).toBe('你好');
  expect(decodeText(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))).toBe('你好'); // GB18030
  const docx = zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>第一段</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">A &amp; B</w:t></w:r></w:p></w:body></w:document>' });
  expect(extractText({ name: '合同.docx', mimeType: '' }, docx)).toBe('第一段\nA & B');
  const pptx = zip({ 'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>二</a:t></a:r></a:p></p:sld>', 'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>一</a:t></a:r></a:p></p:sld>' });
  expect(extractText({ name: 'deck.pptx', mimeType: '' }, pptx)).toBe('# Slide 1\n一\n\n# Slide 2\n二');
  const xlsx = zip({
    'xl/sharedStrings.xml': '<sst><si><t>名称</t></si><si><t>金额</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="B2"><v>42</v></c></row></sheetData></worksheet>',
  });
  expect(extractText({ name: 'a.xlsx', mimeType: '' }, xlsx)).toBe('# Sheet 1\n名称\t金额\n\t42');
  expect(readPage({ name: 'scan.pdf', mimeType: 'application/pdf' }, Buffer.from('%PDF')).readable).toBe(false);
  const page = readPage({ name: 'long.txt', mimeType: 'text/plain' }, Buffer.from('abcdef'), 2, 3);
  expect(page).toMatchObject({ readable: true, text: 'cde', offset: 2, total: 6, nextOffset: 5 });
  expect(cleanName('C:\\Users\\x\\报价 v2.xlsx')).toBe('报价 v2.xlsx');
  expect(() => cleanName('..')).toThrow();
  expect(attachmentHeader('报价.xlsx')).toBe(`attachment; filename="__.xlsx"; filename*=UTF-8''${encodeURIComponent('报价.xlsx')}`);
});

it('shares documents between people in the room and the employee working a task there', async () => {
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

  // A person uploads a brief.
  const uploaded = await app.inject({ method: 'POST', url: '/room/documents', payload: { roomId: 'room-1', name: '需求说明.md', base64: Buffer.from('# 需求\n做一份报价').toString('base64') } });
  expect(uploaded.statusCode).toBe(201);
  const brief = uploaded.json().document;
  expect(brief).toMatchObject({ name: '需求说明.md', mimeType: 'text/markdown', uploaderKind: 'user', uploadedBy: 'owner' });
  expect((await app.inject({ method: 'POST', url: '/room/documents', payload: { roomId: 'room-1', name: 'x.txt', base64: '***' } })).statusCode).toBe(400);
  // Not in the room's file list until it is sent with a message.
  expect((await app.inject({ method: 'GET', url: '/room/documents?roomId=room-1' })).json().documents).toEqual([]);
  const text = (await app.inject({ method: 'GET', url: `/room/documents/${brief.id}/text` })).json();
  expect(text).toMatchObject({ readable: true, text: '# 需求\n做一份报价' });
  const content = await app.inject({ method: 'GET', url: `/room/documents/${brief.id}/content` });
  expect(content.headers['content-disposition']).toContain("filename*=UTF-8''");
  expect(content.body).toBe('# 需求\n做一份报价');

  // Someone else cannot send my upload; a made-up id is refused.
  who = { tenantId, userId: 'analyst-user', roles: ['employee'], projectScopes: [] };
  expect((await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '', attachments: [brief.id], clientMessageId: 'steal' } })).statusCode).toBe(400);
  who = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] };
  expect((await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '', attachments: ['doc_x'], clientMessageId: 'bad' } })).statusCode).toBe(400);
  expect((await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '', clientMessageId: 'empty' } })).statusCode).toBe(400);

  // Work goes to the employee with the brief attached: the message shows the file, the task's prompt names it.
  const posted = await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@分析员 按附件做报价', attachments: [brief.id], clientMessageId: 'ask-1' } });
  expect(posted.statusCode).toBe(200);
  const { task, message } = posted.json();
  expect(message.attachments).toEqual([{ id: brief.id, name: '需求说明.md', size: brief.size, mimeType: 'text/markdown' }]);
  expect(roomState.current.dispatchPrompt(roomState.current.task(task.id, { userId: 'owner', roles: ['owner'], projectScopes: [] }))).toContain(`需求说明.md（documentId: ${brief.id}）`);
  const listed = (await app.inject({ method: 'GET', url: '/room/documents?roomId=room-1' })).json();
  expect(listed.documents).toMatchObject([{ id: brief.id, messageId: message.id }]);
  // Sent once: it cannot be attached to a second message.
  expect((await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: 'again', attachments: [brief.id], clientMessageId: 'ask-2' } })).statusCode).toBe(400);

  // A message of only files gets no answer from Super Agent.
  const note = (await app.inject({ method: 'POST', url: '/room/documents', payload: { roomId: 'room-1', name: 'note.txt', base64: Buffer.from('hi').toString('base64') } })).json().document;
  const filesOnly = (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '', attachments: [note.id], clientMessageId: 'files-1' } })).json();
  expect(filesOnly).toMatchObject({ reply: null, task: null, message: { body: '', attachments: [{ id: note.id }] } });

  // Someone outside the room sees nothing.
  who = { tenantId, userId: 'stranger', roles: ['employee'], projectScopes: [] };
  // Not in the company room: its file list is empty for them (the page always asks), and no file opens.
  const outside = await app.inject({ method: 'GET', url: '/room/documents?roomId=room-1' });
  expect(outside.statusCode).toBe(200);
  expect(outside.json().documents).toEqual([]);
  expect((await app.inject({ method: 'GET', url: '/room/documents?roomId=room-9' })).statusCode).toBe(404);
  expect((await app.inject({ method: 'GET', url: `/room/documents/${brief.id}/content` })).statusCode).toBe(404);
  expect((await app.inject({ method: 'DELETE', url: `/room/documents/${brief.id}` })).statusCode).toBe(404);
  who = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] };

  // The employee's computer reads the brief and shares the result.
  const wake = (await app.inject({ method: 'POST', url: '/link/poll', headers: auth(target.token), payload: { waitMs: 0 } })).json().events[0];
  const runId = wake.payload.roomTaskId as string;
  const link = (token: string, action: string, payload: object) => app.inject({ method: 'POST', url: '/link/room-documents/' + action, headers: auth(token), payload: { roomTaskId: runId, ...payload } });

  expect((await link(other.token, 'list', {})).statusCode).toBe(404);
  expect((await link(target.token, 'list', { roomTaskId: 'not-a-task' })).statusCode).toBe(404);
  const seen = (await link(target.token, 'list', {})).json();
  expect(seen.documents.map((doc: { name: string }) => doc.name).sort()).toEqual(['note.txt', '需求说明.md']);
  expect(seen.attachedToTask).toEqual([brief.id]);
  expect(wake.payload.prompt).toContain('需求说明.md');
  expect((await link(target.token, 'read', { documentId: brief.id })).json().text).toBe('# 需求\n做一份报价');
  const downloaded = (await link(target.token, 'download', { documentId: brief.id })).json();
  expect(Buffer.from(downloaded.base64, 'base64').toString('utf8')).toBe('# 需求\n做一份报价');
  expect((await link(target.token, 'read', { documentId: 'doc_00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);

  const shared = await link(target.token, 'upload', { name: '报价.csv', base64: Buffer.from('item,price\nA,10').toString('base64') });
  expect(shared.statusCode).toBe(201);
  expect(shared.json().document).toMatchObject({ uploaderKind: 'employee', uploadedBy: employeeId, uploaderName: '分析员', taskId: task.id });
  const after = (await app.inject({ method: 'GET', url: '/room/documents?roomId=room-1' })).json();
  expect(after.documents.map((doc: { name: string }) => doc.name).sort()).toEqual(['note.txt', '报价.csv', '需求说明.md']);
  // It is in the conversation as the employee's message on that task, with the file.
  const fromEmployee = roomState.current.eventsAfter('room-1', 0, { userId: 'owner', roles: ['owner'], projectScopes: [] })
    .find((m) => m.attachments?.some((file) => file.name === '报价.csv'));
  expect(fromEmployee).toMatchObject({ authorUserId: 'analyst-user', taskIds: [task.id], clientMessageId: `worker-file:${shared.json().document.id}` });

  // A member removes only what they uploaded; an owner may remove any.
  who = { tenantId, userId: 'analyst-user', roles: ['employee'], projectScopes: [] };
  expect((await app.inject({ method: 'DELETE', url: `/room/documents/${brief.id}` })).statusCode).toBe(403);
  who = { tenantId, userId: 'owner', roles: ['owner'], projectScopes: [] };
  expect((await app.inject({ method: 'DELETE', url: `/room/documents/${brief.id}` })).statusCode).toBe(200);
  expect((await app.inject({ method: 'GET', url: `/room/documents/${brief.id}` })).statusCode).toBe(404);
});
