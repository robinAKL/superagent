import Fastify from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { setFallbackTenant } from '../../tenancy.js';
import { claimStore } from '../room/claims.js';
import { bindRoomBrain, bindRoomStore, createCommandRoom, roomModule, roomState, superviseRoom } from '../room/index.js';
import { CommandRoom, type EmployeeRef, type RoomTask } from '../room/room.js';
import type { BoardEntry } from '../room/board.js';
import type { Topic } from '../room/topics.js';
import { dispatchWaitingRoomTasks, registerWorker, resetWorkers, workerLinkModule, workersState } from './index.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
setFallbackTenant(tenantId);
const owner = { userId: 'owner', roles: ['owner' as const], projectScopes: [] };
const person = (userId: string) => ({ userId, roles: ['employee' as const], projectScopes: [] });
const a: EmployeeRef = { id: 'emp-a', name: '甲', ownerUserId: 'user-a', status: 'active' };
const b: EmployeeRef = { id: 'emp-b', name: '乙', ownerUserId: 'user-b', status: 'active' };
const c: EmployeeRef = { id: 'emp-c', name: '丙', ownerUserId: 'user-c', status: 'active' };
const MINUTE = 60_000;
let now = 0;
const employees = () => [a, b, c];
const newRoom = () => new CommandRoom(employees, () => new Date(now));

beforeEach(() => {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  now = Date.parse('2026-12-09T01:00:00.000Z');
  workersState.now = () => now;
  roomState.current = newRoom();
});

type Wake = { seq: number; kind: string; payload: { roomTaskId: string; prompt: string } };

async function setup(people: EmployeeRef[] = [a, b, c]) {
  const links = new Map<string, { token: string; cursor: number; id: string }>();
  for (const employee of [a, b, c]) {
    const link = await registerWorker(workersState.registry, {
      tenantId, name: employee.name, kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId: 'p-' + employee.id, employeeId: employee.id }] },
    }, now);
    await workersState.registry.heartbeat(link.worker.id, now, {});
    links.set(employee.id, { token: link.token, cursor: 0, id: link.worker.id });
  }
  const app = Fastify();
  let user: { userId: string; roles: ('owner' | 'employee')[]; projectScopes: string[] } = owner;
  app.addHook('preHandler', async (request) => { if (!request.url.startsWith('/link')) request.user = { tenantId, ...user }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const group = roomState.current.createRoom(owner, { name: '开发群', employeeIds: people.map((item) => item.id), memberUserIds: ['reader'] }, tenantId);
  const roomId = group.room.id;
  let n = 0;
  const http = async (method: 'GET' | 'POST', url: string, payload?: object, as: typeof user = owner) => {
    user = as;
    const response = await app.inject({ method, url: `/room${url}`, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, body: response.json() };
  };
  /** Work given to several employees in one message, sent out as Super Agent does. */
  const give = async (team: { employeeId: string; work: string; after?: string }[], clientMessageId = `give-${++n}`): Promise<RoomTask[]> => {
    const posted = roomState.current.post({ roomId, tenantId, authorUserId: 'owner', body: '请分工', clientMessageId, understood: { team } });
    for (const employee of new Set(team.map((item) => item.employeeId))) await dispatchWaitingRoomTasks(tenantId, employee);
    return posted.tasks ?? (posted.task ? [posted.task] : []);
  };
  const events = async (employee: EmployeeRef): Promise<Wake[]> => {
    const link = links.get(employee.id)!;
    const list: Wake[] = (await app.inject({ method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + link.token }, payload: { waitMs: 0, since: link.cursor } })).json().events;
    link.cursor = Math.max(link.cursor, ...list.map((event) => event.seq));
    return list;
  };
  const poll = async (employee: EmployeeRef) => (await events(employee)).filter((event) => event.kind === 'wake');
  const update = (employee: EmployeeRef, runId: string, action: 'progress' | 'report', body: string) => app.inject({
    method: 'POST', url: `/link/room-tasks/${encodeURIComponent(runId)}/${action}`, headers: { authorization: 'Bearer ' + links.get(employee.id)!.token }, payload: { body },
  });
  const tool = async (employee: EmployeeRef, runId: string, action: string, payload: object = {}) => {
    const response = await app.inject({
      method: 'POST', url: `/link/room-documents/${action}`, headers: { authorization: 'Bearer ' + links.get(employee.id)!.token }, payload: { roomTaskId: runId, ...payload },
    });
    return { status: response.statusCode, body: response.json() };
  };
  const said = () => roomState.current.eventsAfter(roomId, 0, owner).map((message) => message.body);
  /** Time passes; the computers stay connected; Super Agent looks at the board. */
  const later = async (minutes: number) => {
    now += minutes * MINUTE;
    for (const link of links.values()) await workersState.registry.heartbeat(link.id, now, {});
    await superviseRoom();
  };
  return { app, roomId, http, give, poll, events, update, tool, said, later };
}

const task = (id: string) => roomState.current.listTasks(owner).find((item) => item.id === id)!;

describe('the shared board', () => {
  it('an employee reads who has what in its group, how far it is, what blocks it, what is next, and the result with its links', async () => {
    const s = await setup();
    const [one, two, three] = await s.give([
      { employeeId: 'emp-a', work: '整理竞品价格' }, { employeeId: 'emp-b', work: '写周报' }, { employeeId: 'emp-c', work: '核对周报', after: 'emp-b' },
    ]);
    await s.poll(a);
    await s.update(a, one!.id, 'progress', '开始执行');
    expect((await s.tool(a, one!.id, 'progress', { text: '已收集 3 家，还差 2 家', next: '补齐后做对比表' })).status).toBe(200);
    // At once on the other employee's board.
    const board = (await s.tool(b, two!.id, 'board')).body.tasks as BoardEntry[];
    expect(board).toHaveLength(3);
    expect(board[0]).toMatchObject({
      code: 'T-1', employee: '甲', status: 'running', progress: '已收集 3 家，还差 2 家', next: '补齐后做对比表', updatedAt: new Date(now).toISOString(), blocked: null, result: null,
    });
    expect(board[2]).toMatchObject({ code: 'T-3', employee: '丙', after: 'T-2', blocked: { reason: '等 T-2 完成', who: 'system' } });

    await s.update(a, one!.id, 'report', '对比表已完成：https://example.com/table/1 。共 5 家。');
    const done = ((await s.tool(b, two!.id, 'board')).body.tasks as BoardEntry[]).find((item) => item.code === 'T-1')!;
    expect(done).toMatchObject({ status: 'completed', result: { links: ['https://example.com/table/1'] } });
    expect((await s.tool(b, two!.id, 'board', { task: 't-1' })).body.report).toContain('共 5 家');
    // The web board is the same board.
    expect((await s.http('GET', `/board?roomId=${s.roomId}`)).body.tasks).toHaveLength(3);
    expect(three!.after).toBe(two!.id);
  });

  it('shows only what its reader may see: nobody outside the group, and in the company room only their own work', async () => {
    const s = await setup([a, b]);
    const [one] = await s.give([{ employeeId: 'emp-a', work: '整理竞品价格' }, { employeeId: 'emp-b', work: '写周报' }]);
    expect((await s.http('GET', `/board?roomId=${s.roomId}`, undefined, person('reader'))).body.tasks).toHaveLength(2);
    expect((await s.http('GET', `/board?roomId=${s.roomId}`, undefined, person('user-c'))).status).toBe(404);
    // 丙 is not in the group: its task in the company room shows it nothing of the group, nor of the others there.
    const room = roomState.current;
    room.post({ roomId: 'room-1', tenantId, authorUserId: 'owner', body: 'x', clientMessageId: 'r1', understood: { team: [{ employeeId: 'emp-a', work: '私下的事' }, { employeeId: 'emp-c', work: '别的事' }] } });
    await dispatchWaitingRoomTasks(tenantId, 'emp-c');
    const mine = room.listTasks(owner, 'room-1').find((item) => item.employeeId === 'emp-c')!;
    expect(((await s.tool(c, mine.id, 'board')).body.tasks as BoardEntry[]).map((item) => item.title)).toEqual(['别的事']);
    expect((await s.tool(c, mine.id, 'board', { task: 'T-1' })).status).toBe(404);
    // Another employee's computer cannot act for a task that is not its own.
    expect((await s.tool(b, one!.id, 'progress', { text: 'x' })).status).toBe(404);
  });
});

describe('a message is done once, and one task holds a thing', () => {
  it('the same message delivered again, also to a second server that does not know it, starts no second run', async () => {
    const s = await setup();
    const url = { roomId: s.roomId, body: '@甲 把周报发到群里', clientMessageId: 'same-id' };
    const first = await s.http('POST', '/messages', url);
    const again = await s.http('POST', '/messages', url);
    expect(again.body).toMatchObject({ duplicate: true, message: { id: first.body.message.id } });
    expect(await s.poll(a)).toHaveLength(1);

    // During a deploy a second process reads the same message and makes its own task of it, under another id.
    const saved = roomState.current.snapshot();
    const second = CommandRoom.restore(employees, { ...saved, messages: [], tasks: [] });
    second.skipAhead(1000);
    roomState.current = second;
    const copy = await s.http('POST', '/messages', url);
    expect(copy.body.duplicate).toBe(false);
    expect(copy.body.task.id).not.toBe(first.body.task.id);
    expect(await s.poll(a)).toEqual([]);
    expect(task(copy.body.task.id)).toMatchObject({ status: 'cancelled', duplicateOf: first.body.task.id });
  });

  it('steps behind a repeated message are withdrawn with it and nobody is bothered', async () => {
    const s = await setup();
    const team = [{ employeeId: 'emp-a', work: '写初稿' }, { employeeId: 'emp-b', work: '校对', after: 'emp-a' }];
    await s.give(team, 'deploy');
    await s.poll(a);
    const second = CommandRoom.restore(employees, { ...roomState.current.snapshot(), messages: [], tasks: [] });
    second.skipAhead(1000);
    roomState.current = second;
    const copies = await s.give(team, 'deploy');
    expect(copies.map((item) => item.status)).toEqual(['cancelled', 'cancelled']);
    await s.later(1);
    expect(await s.poll(a)).toEqual([]);
    expect(await s.poll(b)).toEqual([]);
    expect(s.said().join('\n')).not.toContain('阻塞');
  });

  it('of many tasks claiming one thing at the same moment exactly one gets it; the others are pointed at it', async () => {
    const s = await setup();
    const [one, two, three] = await s.give([{ employeeId: 'emp-a', work: '看首页' }, { employeeId: 'emp-b', work: '看导航' }, { employeeId: 'emp-c', work: '看页脚' }]);
    const tries = await Promise.all([
      s.tool(a, one!.id, 'board-claim', { object: 'apps/web/src/App.tsx' }),
      s.tool(b, two!.id, 'board-claim', { object: './apps\\web\\src\\app.tsx ' }),
      s.tool(c, three!.id, 'board-claim', { object: 'apps/web/src/App.tsx' }),
    ]);
    const all = [one!, two!, three!];
    const won = tries.findIndex((item) => item.body.granted);
    expect(tries.filter((item) => item.body.granted)).toHaveLength(1);
    tries.forEach((item, index) => {
      if (index === won) return;
      expect(item.body.heldBy.id).toBe(all[won]!.id);
      expect(task(all[index]!.id).relatedTo).toBe(all[won]!.id);
    });
    const who = [a, b, c];
    // Asking again for what one holds is fine; when its task is finished it passes on, to one.
    expect((await s.tool(who[won]!, all[won]!.id, 'board-claim', { object: 'apps/web/src/App.tsx' })).body.granted).toBe(true);
    await s.update(who[won]!, all[won]!.id, 'report', '完成');
    const rest = [0, 1, 2].filter((index) => index !== won);
    const next = await Promise.all(rest.map((index) => s.tool(who[index]!, all[index]!.id, 'board-claim', { object: 'apps/web/src/App.tsx' })));
    expect(next.filter((item) => item.body.granted)).toHaveLength(1);
    expect((await claimStore().objects(tenantId, s.roomId)).size).toBe(1);
  });

  it('a new task that would change the same file as an open one is linked to it and told so; reading it is not', async () => {
    const s = await setup();
    const [first] = await s.give([{ employeeId: 'emp-a', work: '修改 docs/guide.md 的安装一节' }]);
    const [later] = await s.give([{ employeeId: 'emp-b', work: '更新 docs/guide.md，加上截图' }]);
    const [reads] = await s.give([{ employeeId: 'emp-c', work: '看一下 docs/guide.md 讲了什么' }]);
    expect(later!.relatedTo).toBe(first!.id);
    expect(reads!.relatedTo ?? null).toBeNull();
    expect((await s.poll(b))[0]!.payload.prompt).toContain('T-1「修改 docs/guide.md 的安装一节」（@甲）可能正在改同一个东西');
  });
});

describe('steps that wait for each other', () => {
  it('independent pieces start at once; the one behind them starts by itself when its step is finished', async () => {
    const s = await setup();
    const [one] = await s.give([{ employeeId: 'emp-a', work: '写初稿' }, { employeeId: 'emp-b', work: '做封面' }, { employeeId: 'emp-c', work: '排版', after: 'emp-a' }]);
    expect([await s.poll(a), await s.poll(b), await s.poll(c)].map((list) => list.length)).toEqual([1, 1, 0]);
    await s.update(a, one!.id, 'report', '初稿在这里');
    expect((await s.poll(c))[0]!.payload.prompt).toContain('初稿在这里');
  });

  it('a circle is refused: in a division of work nothing is sent, and it cannot be made later either', async () => {
    const s = await setup();
    const circle = await s.give([{ employeeId: 'emp-a', work: 'x', after: 'emp-c' }, { employeeId: 'emp-b', work: 'y', after: 'emp-a' }, { employeeId: 'emp-c', work: 'z', after: 'emp-b' }]);
    expect(circle).toEqual([]);
    expect(roomState.current.listTasks(owner)).toEqual([]);
    expect(s.said().at(-1)).toContain('循环等待');

    const [one, two, three] = await s.give([{ employeeId: 'emp-a', work: '写初稿' }, { employeeId: 'emp-b', work: '校对', after: 'emp-a' }, { employeeId: 'emp-c', work: '排版', after: 'emp-b' }]);
    expect(await s.http('POST', `/tasks/${one!.id}/after`, { after: three!.id })).toEqual({ status: 409, body: { error: 'dependency_cycle' } });
    expect(await s.http('POST', `/tasks/${one!.id}/after`, { after: one!.id })).toEqual({ status: 409, body: { error: 'dependency_cycle' } });
    expect(task(one!.id).status).toBe('assigned');
    // Only whoever asked decides the order.
    expect((await s.http('POST', `/tasks/${three!.id}/after`, { after: null }, person('reader'))).status).toBe(403);
    expect(two!.after).toBe(one!.id);
  });

  it('a task put behind another is taken back from its computer, and goes out again as a new run when its turn comes', async () => {
    const s = await setup();
    const [one, two] = await s.give([{ employeeId: 'emp-a', work: '写初稿' }, { employeeId: 'emp-b', work: '校对' }]);
    const [sent] = await s.poll(b);
    expect((await s.http('POST', `/tasks/${two!.id}/after`, { after: one!.id })).body.task).toMatchObject({ status: 'waiting', waitingReason: '等待上一步' });
    expect((await s.events(b)).map((event) => event.kind)).toEqual(['cancel']);
    expect((await s.update(b, sent!.payload.roomTaskId, 'report', '旧的结果')).statusCode).toBe(409);
    await s.update(a, one!.id, 'report', '初稿');
    const [again] = await s.poll(b);
    expect(again!.payload.roomTaskId).not.toBe(sent!.payload.roomTaskId);
    expect((await s.update(b, again!.payload.roomTaskId, 'report', '校对完成')).statusCode).toBe(200);
    expect(task(two!.id).status).toBe('completed');
  });

  it('a cancelled step blocks the whole chain behind it, said once, and whoever asked starts or cancels it', async () => {
    const s = await setup();
    const [one, two, three] = await s.give([{ employeeId: 'emp-a', work: '写初稿' }, { employeeId: 'emp-b', work: '校对', after: 'emp-a' }, { employeeId: 'emp-c', work: '排版', after: 'emp-b' }]);
    await s.http('POST', `/tasks/${one!.id}/cancel`, { clientMessageId: 'x' });
    expect([two, three].map((item) => task(item!.id).waitingReason)).toEqual(['前置未完成', '前置未完成']);
    const told = s.said().filter((text) => text.includes('标为阻塞'));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/T-2.*T-3/);
    await s.later(1);
    expect(task(two!.id).block).toMatchObject({ reason: '前置任务 T-1 已取消', who: 'requester', userId: 'owner', nextCheckAt: new Date(now + 120 * MINUTE).toISOString() });
    expect(await s.poll(b)).toEqual([]);

    const started = await s.http('POST', `/tasks/${two!.id}/start-anyway`, { clientMessageId: 'go' });
    expect(started.body.kind).toBe('resume');
    expect((await s.http('POST', `/tasks/${two!.id}/start-anyway`, { clientMessageId: 'go' })).body.id).toBe(started.body.id);
    expect(await s.poll(b)).toHaveLength(1);
    // The one behind it waits normally again, and starts when it is done.
    await s.later(1);
    expect(task(three!.id).waitingReason).toBe('等待上一步');
    await s.update(b, two!.id, 'report', '校对完成');
    expect(await s.poll(c)).toHaveLength(1);
  });

  it('a step that could not be done blocks what waits for it; when it succeeds after all, that starts by itself', async () => {
    const s = await setup();
    const [one, two] = await s.give([{ employeeId: 'emp-a', work: '写初稿' }, { employeeId: 'emp-b', work: '校对', after: 'emp-a' }]);
    await s.poll(a);
    await s.update(a, one!.id, 'report', '没有完成：缺少资料，无法继续。');
    expect(task(one!.id).waitingReason).toBe('没有做成');
    expect(task(two!.id).waitingReason).toBe('前置未完成');
    await s.http('POST', '/messages', { roomId: s.roomId, body: '重试 T-1', clientMessageId: 'retry' });
    const [again] = await s.poll(a);
    await s.later(1);
    expect(task(two!.id).waitingReason).toBe('等待上一步');
    await s.update(a, again!.payload.roomTaskId, 'report', '初稿写好了');
    expect(await s.poll(b)).toHaveLength(1);
  });
});

describe('an outside action nobody is sure of', () => {
  it('a run lost after "started" is held as 待核实 and never sent again by itself; a person settles it', async () => {
    const s = await setup();
    const [one, two] = await s.give([{ employeeId: 'emp-a', work: '处理 12 月的笔记' }, { employeeId: 'emp-b', work: '统计', after: 'emp-a' }]);
    await s.poll(a);
    await s.update(a, one!.id, 'progress', '开始执行');
    expect((await s.tool(a, one!.id, 'external', { text: '发布第一篇笔记', state: 'started' })).body.external.state).toBe('started');
    await s.update(a, one!.id, 'progress', '执行失败：Agent exited with code 1.');
    if (task(one!.id).status === 'running') await s.update(a, one!.id, 'report', 'Agent exited with code 1.');
    expect(task(one!.id)).toMatchObject({ status: 'waiting', waitingReason: '待核实' });
    for (let i = 0; i < 12; i += 1) await s.later(30);
    expect(await s.poll(a)).toEqual([]);
    expect(task(one!.id)).toMatchObject({ waitingReason: '待核实', block: { who: 'requester', userId: 'owner' } });
    // Not by "全部重试" either.
    await s.http('POST', '/messages', { roomId: s.roomId, body: '全部重试', clientMessageId: 'all' });
    expect(await s.poll(a)).toEqual([]);
    const settled = await s.http('POST', `/tasks/${one!.id}/took-effect`, { clientMessageId: 'yes' });
    expect(settled.status).toBe(200);
    expect(task(one!.id)).toMatchObject({ status: 'completed', external: { state: 'confirmed' } });
    expect(await s.poll(b)).toHaveLength(1);
    expect(two!.status).not.toBe('cancelled');
  });

  it('a report without confirmation stays open; with it, the task is done; a named retry says to check first', async () => {
    const s = await setup();
    const [one, two] = await s.give([{ employeeId: 'emp-a', work: '处理第一篇' }, { employeeId: 'emp-b', work: '处理第二篇' }]);
    await s.poll(a);
    await s.tool(a, one!.id, 'external', { text: '发布第一篇', state: 'started' });
    await s.update(a, one!.id, 'report', '已点发布，页面还在转圈。');
    expect(task(one!.id).waitingReason).toBe('待核实');
    await s.http('POST', '/messages', { roomId: s.roomId, body: '重试 T-1', clientMessageId: 'again' });
    const [again] = await s.poll(a);
    expect(again!.payload.prompt).toContain('先去核实');
    await s.tool(b, two!.id, 'external', { text: '发布第二篇', state: 'started' });
    await s.tool(b, two!.id, 'external', { text: '发布第二篇', state: 'confirmed' });
    expect(await s.tool(b, two!.id, 'external', { text: '发布第二篇', state: 'started' })).toEqual({ status: 409, body: { error: 'already_done' } });
    await s.update(b, two!.id, 'report', '第二篇已发布。');
    expect(task(two!.id).status).toBe('completed');
  });
});

describe('一起讨论', () => {
  const open = (s: Awaited<ReturnType<typeof setup>>, more: object = {}) =>
    s.http('POST', `/rooms/${s.roomId}/topics`, { question: '先做网页还是先做手机端？', participants: ['emp-a', 'emp-b'], summarizer: 'emp-b', minutes: 12, clientMessageId: 'topic', ...more });
  const topic = async (s: Awaited<ReturnType<typeof setup>>): Promise<Topic> => (await s.http('GET', `/rooms/${s.roomId}/topics`)).body.topics[0];

  it('two rounds, then the one named sums up; nobody else is asked and nothing lands on the board', async () => {
    const s = await setup();
    const made = await open(s);
    expect(made.status).toBe(201);
    expect((await open(s)).body.topic.id).toBe(made.body.topic.id);
    const [a1] = await s.poll(a);
    const [b1] = await s.poll(b);
    expect(await s.poll(c)).toEqual([]);
    expect(a1!.payload.prompt).toContain('第 1 轮');
    await s.update(a, a1!.payload.roomTaskId, 'report', '先做网页：用户都在电脑上。');
    expect(await s.poll(a)).toEqual([]);
    await s.update(b, b1!.payload.roomTaskId, 'report', '先做手机端，无法在外面用网页。');
    const [a2] = await s.poll(a);
    const [b2] = await s.poll(b);
    expect(a2!.payload.prompt).toContain('无法在外面用网页');
    await s.update(a, a2!.payload.roomTaskId, 'report', '网页也要适配手机。');
    await s.update(b, b2!.payload.roomTaskId, 'report', '同意，适配手机的网页。');
    expect(await s.poll(a)).toEqual([]);
    const [sum] = await s.poll(b);
    expect(sum!.payload.prompt).toContain('由你汇总');
    await s.update(b, sum!.payload.roomTaskId, 'report', '结论：先做适配手机的网页。');
    expect(await topic(s)).toMatchObject({ stage: 'closed', round: 2, conclusion: { kind: 'conclusion', by: 'emp-b', text: '结论：先做适配手机的网页。' } });
    expect((await s.http('GET', `/board?roomId=${s.roomId}`)).body.tasks).toEqual([]);
  });

  it('at the deadline it ends whatever happened, with the proposals as options, and a person decides', async () => {
    const s = await setup();
    await open(s);
    const [a1] = await s.poll(a);
    await s.poll(b);
    await s.update(a, a1!.payload.roomTaskId, 'report', '先做网页。');
    await s.later(10); // the time for summing up: 乙 said nothing and is absent, its run is stopped
    expect((await topic(s)).turns.find((turn) => turn.employeeId === 'emp-b')).toMatchObject({ absent: true });
    expect((await s.events(b)).map((event) => event.kind)).toEqual(['cancel', 'wake']);
    await s.later(3);
    const ended = await topic(s);
    expect(ended).toMatchObject({ stage: 'closed', conclusion: { kind: 'options', by: 'system', options: ['@甲：先做网页。'] } });
    expect(s.said().at(-1)).toContain('请群主选一个');
    expect((await s.http('POST', `/rooms/${s.roomId}/topics/${ended.id}/decide`, { text: '先做网页' }, person('reader'))).status).toBe(403);
    expect((await s.http('POST', `/rooms/${s.roomId}/topics/${ended.id}/decide`, { text: '先做网页' })).body.topic.conclusion).toMatchObject({ kind: 'conclusion', by: 'owner', text: '先做网页' });
  });

  it('with nobody answering there are still options; bad requests are refused; an employee starts one by names, not inside one', async () => {
    const s = await setup();
    expect((await open(s, { participants: ['emp-a'] })).body.error).toBe('invalid_topic');
    expect((await open(s, { summarizer: 'emp-c' })).body.error).toBe('invalid_topic');
    const [work] = await s.give([{ employeeId: 'emp-c', work: '选一个方案' }]);
    const made = await s.tool(c, work!.id, 'topic-start', { question: '用哪个方案？', participants: ['@甲', '乙'] });
    expect(made.body.topic).toMatchObject({ rounds: 2, summarizer: 'emp-a', createdByUserId: 'owner' });
    const [turn] = await s.poll(a);
    expect((await s.tool(a, turn!.payload.roomTaskId, 'topic-start', { question: '再开一个？', participants: ['甲', '乙'] })).body.error).toBe('in_discussion');
    await s.later(11);
    expect((await topic(s)).conclusion).toMatchObject({ kind: 'options' });
    expect((await topic(s)).conclusion!.options.length).toBeGreaterThan(0);
  });
});

it('what this adds to tasks and groups survives a save and a restart', async () => {
  const s = await setup();
  const [one, two] = await s.give([{ employeeId: 'emp-a', work: '写初稿' }, { employeeId: 'emp-b', work: '校对', after: 'emp-a' }]);
  await s.tool(a, one!.id, 'progress', { text: '一半' });
  await s.http('POST', `/rooms/${s.roomId}/topics`, { question: '标题用哪个？', participants: ['emp-a', 'emp-b'], clientMessageId: 't' });
  await s.later(1);
  const back = CommandRoom.restore(employees, JSON.parse(JSON.stringify(roomState.current.snapshot())));
  expect(back.listTasks(owner).find((item) => item.id === one!.id)!.progress!.text).toBe('一半');
  expect(back.listTasks(owner).find((item) => item.id === two!.id)!.block!.reason).toBe('等 T-1 完成');
  expect(back.listTopics(owner, s.roomId)).toHaveLength(1);
  expect(createCommandRoom(employees).listTopics(owner, 'room-1')).toEqual([]);
});
