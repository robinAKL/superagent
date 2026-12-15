import Fastify from 'fastify';
import { beforeEach, expect, it, vi } from 'vitest';
import { setFallbackTenant } from '../../tenancy.js';
import { readDecision, type RoomBrainInput, type Understood } from '../room/brain.js';
import { bindRoomBrain, bindRoomStore, createCommandRoom, roomModule, roomState, superviseRoom } from '../room/index.js';
import { CommandRoom, type EmployeeRef } from '../room/room.js';
import { registerWorker, resetWorkers, workerLinkModule, workersState } from './index.js';

const tenantId = '11111111-1111-4111-8111-111111111111';
setFallbackTenant(tenantId);
const owner = { userId: 'owner', roles: ['owner' as const], projectScopes: [] };
const browser: EmployeeRef = { id: 'emp-browser', name: 'developer', ownerUserId: 'user-a', status: 'active', duty: '网页运营' };
const maker: EmployeeRef = { id: 'emp-maker', name: '开发编程ClaudeCode', ownerUserId: 'user-b', status: 'active' };
const SAID = '你看这个最火的这个视频，你把这个视频点开，把文案什么的发下，还有这个视频的风格你也总结下 发群里然后 @开发编程ClaudeCode 你来在继续创作一个 视频 还有封面图';

beforeEach(() => {
  resetWorkers();
  bindRoomStore(null);
  bindRoomBrain(null);
  roomState.current = createCommandRoom(() => [browser, maker]);
});

type LinkEvent = { seq: number; kind: string; payload: { roomTaskId: string; prompt?: string } };

async function setup(decide: ((input: RoomBrainInput) => Understood | null) | null) {
  const now = Date.now();
  workersState.now = () => now;
  const links = new Map<string, { token: string; cursor: number }>();
  for (const employee of [browser, maker]) {
    const link = await registerWorker(workersState.registry, {
      tenantId, name: employee.name, kind: 'link', createdBy: 'owner', capabilities: { roomAssignments: [{ projectId: 'p-' + employee.id, employeeId: employee.id }] },
    }, now);
    await workersState.registry.heartbeat(link.worker.id, now, {});
    links.set(employee.id, { token: link.token, cursor: 0 });
  }
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId, ...owner }; });
  await app.register(roomModule, { prefix: '/room' });
  await app.register(workerLinkModule, { prefix: '/link' });
  const read: RoomBrainInput[] = [];
  bindRoomBrain(decide ? { understand: async (input) => { read.push(input); return decide(input); } } : null);
  let n = 0;
  const say = async (body: string, replyTo?: string) => {
    const before = read.length;
    const sent = (await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body, replyTo, clientMessageId: `c${++n}` } })).json();
    // Super Agent answers after the message is stored: wait until it has.
    if (sent.awaiting) for (let i = 0; i < 100 && (read.length === before || roomState.current.listTasks(owner).every((task) => task.messageId !== sent.message.id) && !roomState.current.eventsAfter('room-1', 0, owner).some((m) => m.clientMessageId === `reply:${sent.message.id}`)); i += 1) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
    return sent;
  };
  const poll = async (employee: EmployeeRef): Promise<LinkEvent[]> => {
    const link = links.get(employee.id)!;
    const events: LinkEvent[] = (await app.inject({ method: 'POST', url: '/link/poll', headers: { authorization: 'Bearer ' + link.token }, payload: { waitMs: 0, since: link.cursor } })).json().events;
    link.cursor = Math.max(link.cursor, ...events.map((event) => event.seq));
    return events.filter((event) => event.kind === 'wake');
  };
  const update = (employee: EmployeeRef, runId: string, action: 'progress' | 'report', body: string) => app.inject({
    method: 'POST', url: `/link/room-tasks/${encodeURIComponent(runId)}/${action}`, headers: { authorization: 'Bearer ' + links.get(employee.id)!.token }, payload: { body },
  });
  return { app, say, poll, update, read };
}

it('Super Agent reads its options from the model: stay out, say nothing, or pieces that follow one another', () => {
  const roster = [browser, maker];
  expect(readDecision('{"action":"pass"}', roster)).toEqual({ pass: true });
  expect(readDecision('{"action":"silent"}', roster)).toEqual({ silent: true });
  expect(readDecision(JSON.stringify({ action: 'assign', assignments: [
    { employeeId: 'emp-browser', task: '打开视频，把文案和风格总结发到群里', doneWhen: '文案和风格总结发到群里' },
    { employeeId: 'emp-maker', task: '按总结创作一个视频和封面图', doneWhen: '视频和封面发到群里', after: 'developer' },
  ] }), roster)).toEqual({ team: [
    { employeeId: 'emp-browser', work: '打开视频，把文案和风格总结发到群里', doneWhen: '文案和风格总结发到群里' },
    { employeeId: 'emp-maker', work: '按总结创作一个视频和封面图', doneWhen: '视频和封面发到群里', after: 'emp-browser' },
  ] });
  // A wait for someone who has no piece, or for itself, is dropped; two that wait for each other keep one wait.
  const loop = readDecision(JSON.stringify({ action: 'assign', assignments: [
    { employeeId: 'emp-browser', task: 'a', after: 'emp-maker' }, { employeeId: 'emp-maker', task: 'b', after: 'emp-browser' },
  ] }), roster) as { team: { after?: string }[] };
  expect(loop.team.map((item) => item.after)).toEqual([undefined, 'emp-browser']);
});

it('a plain "@员工 做这件事" goes straight to that employee; Super Agent reads only a message that may be shared', async () => {
  const s = await setup(() => ({ pass: true }));
  const room = roomState.current;
  expect(room.namesButMayBeShared(owner, 'room-1', '@developer 你先点开 然后发群里，把总结的')).toBe(false);
  expect(room.namesButMayBeShared(owner, 'room-1', SAID)).toBe(true);
  expect(room.namesButMayBeShared(owner, 'room-1', '@developer 查一下 @开发编程ClaudeCode 写出来')).toBe(true);
  expect(room.namesButMayBeShared(owner, 'room-1', '@开发编程ClaudeCode 等 developer 查完你再写')).toBe(true);
  expect(room.namesButMayBeShared(owner, 'room-1', '好的 @developer 开始吧')).toBe(false);

  const direct = await s.say('@developer 你先点开 然后发群里，把总结的');
  expect(direct.task.employeeId).toBe('emp-browser');
  expect(s.read).toHaveLength(0);

  // Read, and found to be all for the employee it names: it goes to that employee as written, and nothing is said.
  await s.say('先别管前面那个了 @开发编程ClaudeCode 你写个封面文案');
  expect(s.read).toHaveLength(1);
  expect(s.read[0]!.named).toEqual(['开发编程ClaudeCode']);
  const tasks = room.listTasks(owner);
  expect(tasks).toHaveLength(2);
  expect(tasks[1]!.employeeId).toBe('emp-maker');
  expect(room.eventsAfter('room-1', 0, owner).filter((message) => message.authorUserId === 'super-agent')).toEqual([]);
});


it.each([
  ['without a model', null],
  ['when the model gives no answer', (): Understood | null => null],
  ['when the model passes', (): Understood => ({ pass: true })],
  ['when the model only assigns one person', (): Understood => ({ team: [{ employeeId: browser.id, work: '说一下谁更专业' }] })],
] as const)('gives each explicitly mentioned employee a conversation turn %s', async (_scenario, decide) => {
  const s = await setup(decide);
  const question = '@developer @开发编程ClaudeCode 你们两个谁操作微信更专业';
  const sent = await s.say(question);

  const room = roomState.current;
  const turns = room.listTasks(owner).filter((task) => task.messageId === sent.message.id);
  expect(turns).toMatchObject([
    { employeeId: browser.id, title: question, turn: 'chat' },
    { employeeId: maker.id, title: question, turn: 'chat' },
  ]);
  expect(turns.map((task) => task.id)).toEqual((await Promise.all([s.poll(browser), s.poll(maker)])).map(([event]) => event?.payload.roomTaskId));
  expect((await s.update(browser, turns[0]!.id, 'report', '我可以做日常运营。')).statusCode).toBe(200);
  expect((await s.update(maker, turns[1]!.id, 'report', '我可以提供技术支持。')).statusCode).toBe(200);
  expect(room.eventsAfter('room-1', 0, owner).filter((message) =>
    message.taskIds.some((id) => turns.some((task) => task.id === id)),
  ).map((message) => message.body)).toEqual(expect.arrayContaining(['我可以做日常运营。', '我可以提供技术支持。']));
});

it('waits for an offline recipient without delaying the other explicitly mentioned employee', async () => {
  const s = await setup(() => null);
  roomState.current = createCommandRoom(() => [browser, { ...maker, status: 'offline' }]);
  const sent = await s.say('@developer @开发编程ClaudeCode 你们两个谁操作微信更专业');

  const turns = roomState.current.listTasks(owner).filter((task) => task.messageId === sent.message.id);
  expect(turns).toMatchObject([
    { employeeId: browser.id, status: 'assigned' },
    { employeeId: maker.id, status: 'waiting', waitingReason: '等待连接' },
  ]);
  expect(await s.poll(browser)).toHaveLength(1);
});

it('routes an explicit duty and a reply to its employee without calling the model', async () => {
  const s = await setup(() => null);
  const sent = await s.say('请网页运营：核对视频说明');
  expect(sent.awaiting).toBeUndefined();
  expect(sent.task.employeeId).toBe(browser.id);
  const [wake] = await s.poll(browser);
  const report = await s.update(browser, wake!.payload.roomTaskId, 'report', '已核对视频说明。');
  expect(report.statusCode).toBe(200);
  const original = roomState.current.eventsAfter('room-1', 0, owner).at(-1)!;
  const response = await s.say('目前还有什么问题？', original.id);
  expect(response.task.employeeId).toBe(browser.id);
  expect(await s.poll(browser)).toHaveLength(1);
  expect(await s.poll(maker)).toHaveLength(0);
  expect(s.read).toHaveLength(0);
});

it('keeps unknown routing visible and allows correction from the original message', async () => {
  const s = await setup(() => null);
  const sent = await s.say('帮我处理一下这项工作');
  const original = roomState.current.eventsAfter('room-1', 0, owner).find((m) => m.clientMessageId === 'reply:' + sent.message.id);
  expect(original?.body).toContain('待确认分派');
  const correct = (employeeId: string) => s.app.inject({
    method: 'POST', url: '/room/messages/' + sent.message.id + '/route', payload: { roomId: 'room-1', employeeId },
  });
  const result = await correct(maker.id);
  expect(result.statusCode).toBe(200);
  expect(result.json().task).toMatchObject({ employeeId: maker.id, messageId: sent.message.id });
  expect((await correct(maker.id)).json().task.id).toBe(result.json().task.id);
  expect((await correct(browser.id)).statusCode).toBe(409);
  expect(await s.poll(maker)).toHaveLength(1);
});

it('tracks an employee reply estimate and reminds once when it expires', async () => {
  const s = await setup(() => null);
  let now = Date.now();
  roomState.current = new CommandRoom([browser, maker], () => new Date(now));
  const sent = await s.say('@developer 现在怎么样？');
  const [wake] = await s.poll(browser);
  await s.update(browser, wake!.payload.roomTaskId, 'progress', '预计 2 分钟内回复');
  const task = roomState.current.listTasks(owner).find((item) => item.id === sent.task.id)!;
  expect(task.watch?.replyDueAt).toBe(new Date(now + 120_000).toISOString());
  now += 121_000;
  await superviseRoom();
  await superviseRoom();
  expect(task.watch?.replyOverdue).toBe(true);
  expect(roomState.current.eventsAfter('room-1', 0, owner).filter((m) => m.clientMessageId.startsWith('reply-overdue:'))).toHaveLength(1);
});

it('keeps the original task pending when dispatch fails and replays it once when restored', async () => {
  const s = await setup(() => null);
  const append = vi.spyOn(workersState.registry, 'appendEvent').mockRejectedValueOnce(new Error('dispatch unavailable'));
  try {
    const sent = await s.say('请网页运营：核对视频说明');
    expect(sent.task).toMatchObject({ status: 'waiting', waitingReason: '等待派发' });
    expect(await s.poll(browser)).toHaveLength(0);
    await superviseRoom();
    const [wake] = await s.poll(browser);
    expect(wake?.payload.roomTaskId).toBe(sent.task.id);
    await superviseRoom();
    expect(await s.poll(browser)).toHaveLength(0);
  } finally {
    append.mockRestore();
  }
});

it('one message with work for two employees is split: the second starts by itself when the first is done, with its result', async () => {
  const s = await setup(() => ({ team: [
    { employeeId: 'emp-browser', work: '打开最火的那个视频，把文案和风格总结发到群里', doneWhen: '文案和风格总结发到群里' },
    { employeeId: 'emp-maker', work: '结合 TaxTidy，按总结创作一个视频和封面图', doneWhen: '视频和封面发到群里', after: 'emp-browser' },
  ] }));
  // The employee that was working in the browser has just reported: the model sees who spoke.
  const first = await s.say('@developer 对小红书笔记管理页面截图发群里');
  const [shot] = await s.poll(browser);
  await s.update(browser, shot!.payload.roomTaskId, 'report', '截图已发到群里，浏览器停在笔记管理页。');

  await s.say(SAID);
  expect(s.read).toHaveLength(1);
  expect(s.read[0]!.history.some((item) => item.from === 'employee' && item.name === 'developer')).toBe(true);
  const room = roomState.current;
  const [, open, make] = room.listTasks(owner);
  expect([open!.employeeId, open!.status]).toEqual(['emp-browser', 'assigned']);
  expect([make!.employeeId, make!.status, make!.waitingReason, make!.after]).toEqual(['emp-maker', 'waiting', '等待上一步', open!.id]);
  const said = room.eventsAfter('room-1', 0, owner).at(-1)!;
  expect(said.body).toContain('已分给 2 位数字员工');
  expect(said.body).toMatch(/@开发编程ClaudeCode：.+（等 @developer 的 T-2 完成后自动开始）/);
  expect(room.boardSummary(owner, 'room-1')).toContain('等 T-2 完成后自动开始');

  // Only the first piece is on a computer; the second is not sent, and cannot be retried into starting early.
  const [sent] = await s.poll(browser);
  expect(sent!.payload.roomTaskId).toBe(open!.id);
  expect(await s.poll(maker)).toEqual([]);
  expect(room.mayRetry(owner, make!)).toBe(false);

  await s.update(browser, open!.id, 'report', '视频文案：三步搞定报税。风格：快节奏口播，大字幕，结尾引导关注。');
  const [next] = await s.poll(maker);
  expect(next!.payload.roomTaskId).toBe(make!.id);
  expect(next!.payload.prompt).toContain('上一步 T-2');
  expect(next!.payload.prompt).toContain('快节奏口播');
  expect(room.listTasks(owner)[2]!.status).toBe('assigned');
  expect(first.task).toBeTruthy();
});

it('a step that is cancelled blocks what waited for its result, for whoever asked to decide; a message for nobody gets no answer', async () => {
  const s = await setup((input) => input.body.includes('午饭') ? { silent: true } : { team: [
    { employeeId: 'emp-browser', work: '打开视频并总结' }, { employeeId: 'emp-maker', work: '按总结创作视频', after: 'emp-browser' },
  ] });
  await s.say(SAID);
  const [open, make] = roomState.current.listTasks(owner);
  const cancelled = await s.app.inject({ method: 'POST', url: `/room/tasks/${open!.id}/cancel`, payload: { clientMessageId: 'x1' } });
  expect(cancelled.statusCode).toBe(200);
  expect(roomState.current.listTasks(owner).map((task) => [task.status, task.waitingReason])).toEqual([['cancelled', null], ['waiting', '前置未完成']]);
  expect(await s.poll(maker)).toEqual([]);
  expect(make!.after).toBe(open!.id);

  const before = roomState.current.eventsAfter('room-1', 0, owner).length;
  await s.say('老王，中午午饭一起吃吗');
  // Said to a colleague, not to Super Agent or an employee: only the message itself is added, whoever runs the group.
  expect(roomState.current.eventsAfter('room-1', 0, owner).length).toBe(before + 1);
  expect(roomState.current.eventsAfter('room-1', 0, owner).at(-1)?.body).toBe('老王，中午午饭一起吃吗');
  expect(roomState.current.listTasks(owner)).toHaveLength(2);
});

it('more asked of a task that is finished goes to its employee to carry on, not answered with the old report', async () => {
  const s = await setup(() => ({ follow: { task: 1, note: '封面和文案也填好' } }) as never);
  await s.say('@developer 用这个封面+视频+文案在小红书上发帖子');
  const [sent] = await s.poll(browser);
  await s.update(browser, sent!.payload.roomTaskId, 'report', '没有发布成功。视频已上传，标题已填好，正文和封面还没填。');
  expect(roomState.current.listTasks(owner)[0]!.status).toBe('completed');

  await s.say('还有封面和文案呢 也填好啊');
  const [next] = await s.poll(browser);
  expect(next!.payload.roomTaskId).not.toBe(sent!.payload.roomTaskId);
  expect(next!.payload.prompt).toContain('还有封面和文案呢 也填好啊');
  expect(next!.payload.prompt).toContain('接着 T-1');
  const said = roomState.current.eventsAfter('room-1', 0, owner).filter((message) => message.authorUserId === 'super-agent');
  expect(said.some((message) => message.body.includes('回报：'))).toBe(false);
});

it('words that name nobody go to the employee they are about as written; it may say they are not its business', async () => {
  expect(readDecision('{"action":"hand","employeeId":"developer"}', [browser, maker])).toEqual({ employeeId: 'emp-browser', work: '', chat: true, hand: true });
  const s = await setup(() => ({ employeeId: 'emp-browser', work: '', chat: true, hand: true }));
  const room = roomState.current;
  const agentSaid = () => room.eventsAfter('room-1', 0, owner).filter((message) => message.authorUserId === 'super-agent');
  await s.say('@developer 用这个封面+视频+文案在小红书上发帖子');
  const [first] = await s.poll(browser);
  await s.update(browser, first!.payload.roomTaskId, 'report', '视频已上传，标题已填好，正文和封面还没填。');

  // Handed on: Super Agent says nothing, the employee gets the person's own words and may decline them.
  await s.say('还有封面和文案呢 也填好啊');
  expect(agentSaid()).toEqual([]);
  const [heard] = await s.poll(browser);
  expect(heard!.payload.prompt!.startsWith('还有封面和文案呢 也填好啊')).toBe(true);
  expect(heard!.payload.prompt).toContain('NOT_MINE');
  expect(heard!.payload.prompt).toContain('视频已上传');
  await s.update(browser, heard!.payload.roomTaskId, 'report', '好的，正文和封面现在补上。');
  expect(room.eventsAfter('room-1', 0, owner).at(-1)!.body).toBe('好的，正文和封面现在补上。');

  // Not its business: nothing of that is shown, and the other employee in the group hears the same words.
  const before = room.eventsAfter('room-1', 0, owner).length;
  await s.say('封面图再做一版亮一点的');
  const [again] = await s.poll(browser);
  const declined = await s.update(browser, again!.payload.roomTaskId, 'report', 'NOT_MINE');
  expect(declined.json()).toEqual({ declined: true });
  expect(room.eventsAfter('room-1', 0, owner).length).toBe(before + 1);
  const [passed] = await s.poll(maker);
  expect(passed!.payload.prompt!.startsWith('封面图再做一版亮一点的')).toBe(true);
  // Nobody takes it: Super Agent asks the person whom they meant.
  await s.update(maker, passed!.payload.roomTaskId, 'report', '`NOT_MINE`');
  expect(agentSaid()).toHaveLength(1);
  expect(agentSaid()[0]!.body).toMatch(/@developer、@开发编程ClaudeCode.*都说不是自己的事/);

  // An employee the person named cannot decline: what it says is its answer.
  await s.say('@developer 这个要多久？');
  const [asked] = await s.poll(browser);
  expect(asked!.payload.prompt).not.toContain('NOT_MINE');
  await s.update(browser, asked!.payload.roomTaskId, 'report', 'NOT_MINE');
  expect(room.eventsAfter('room-1', 0, owner).at(-1)!.body).toBe('NOT_MINE');
});
