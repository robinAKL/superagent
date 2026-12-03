import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { gatewayBrain, readDecision } from './brain.js';
import { bindRoomBrain, bindRoomStore, createCommandRoom, roomModule, roomState } from './index.js';
import { cleanBrief, CommandRoom, taskForViewer, type EmployeeRef, type Viewer } from './room.js';

/** P2: Super Agent is each group's project manager. It assigns and explains the work; employees do it. */

const employees: EmployeeRef[] = [
  { id: 'emp-dev', name: '开发员工', ownerUserId: 'user-dev', status: 'active', duty: '写代码、改网页' },
  { id: 'emp-ops', name: '运营员工', ownerUserId: 'user-ops', status: 'active', duty: '运营数据' },
];
const owner: Viewer = { userId: 'user-owner', roles: ['owner'], projectScopes: [] };
const reply = (text: string) => ({ text, toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'end', model: 'm', reservedMicroUsd: 0, costMicroUsd: 0 });

afterEach(() => { bindRoomBrain(null); bindRoomStore(null); });

it('reads the brief Super Agent writes for the employee with an assignment', () => {
  expect(readDecision('{"action":"assign","employeeId":"emp-dev","task":"修首页样式","brief":"目标：首页在手机上不错位。\\n完成标准：iPhone 尺寸下导航不换行。"}', employees))
    .toEqual({ employeeId: 'emp-dev', work: '修首页样式', brief: '目标：首页在手机上不错位。\n完成标准：iPhone 尺寸下导航不换行。' });
  // A brief that only repeats the task, or none, adds nothing.
  expect(readDecision('{"action":"assign","employeeId":"emp-dev","task":"修首页样式","brief":"修首页样式"}', employees)).toEqual({ employeeId: 'emp-dev', work: '修首页样式' });
  expect(readDecision('{"action":"assign","employeeId":"emp-dev","task":"修首页样式","brief":""}', employees)).toEqual({ employeeId: 'emp-dev', work: '修首页样式' });
});

it('tells the model which group it manages, its role, and that it never does the work itself', async () => {
  let system = '';
  let sent = '';
  const brain = gatewayBrain({
    check: async () => ({ ok: true, model: 'm' }),
    chat: async (_t, _tier, req) => {
      system = req.messages[0]!.content as string;
      sent = req.messages[1]!.content as string;
      return reply('{"action":"assign","employeeId":"emp-dev","task":"修首页样式","brief":"新官网要在月底上线，先保证手机端。"}');
    },
  });
  const decision = await brain.understand({
    tenantId: 't', body: '首页手机上乱了', room: { name: '官网改版', purpose: '新官网月底上线', company: false }, roster: employees, history: [],
  });
  expect(decision).toEqual({ employeeId: 'emp-dev', work: '修首页样式', brief: '新官网要在月底上线，先保证手机端。' });
  expect(JSON.parse(sent).group).toEqual({ name: '官网改版', purpose: '新官网月底上线', kind: 'project group', milestones: [] });
  expect(system).toContain('project manager of one group');
  expect(system).toContain('You never do the work yourself');
  expect(system).toContain('Explain knowledge and requirements to employees');
});

it('keeps the brief on the task and hands it to the employee with the group and the knowledge', () => {
  const room = new CommandRoom(employees);
  const { room: group } = room.createRoom(owner, { name: '官网改版', purpose: '新官网月底上线', employeeIds: ['emp-dev'] }, 't');
  const posted = room.post({
    roomId: group.id, tenantId: 't', authorUserId: owner.userId, authorRoles: owner.roles, body: '首页手机上乱了', clientMessageId: 'sa-1',
    understood: { employeeId: 'emp-dev', work: '修首页在手机上的样式', brief: '完成标准：iPhone 尺寸下导航不换行。' },
  });
  const task = posted.task!;
  expect(task.brief).toEqual({ explanation: '完成标准：iPhone 尺寸下导航不换行。', knowledge: [] });
  expect(room.addBrief(task.id, 't', { knowledge: [{ title: '品牌规范', quote: '主色 #1F4E79，导航最多 5 项。', locator: '品牌规范.pdf 第 3 页' }] })).toBe(true);

  const prompt = room.dispatchPrompt(room.task(task.id, owner));
  expect(prompt.startsWith('修首页在手机上的样式\n')).toBe(true);
  expect(prompt).toContain('所在群：「官网改版」。这个群负责：新官网月底上线');
  expect(prompt).toContain('Super Agent 的需求说明');
  expect(prompt).toContain('完成标准：iPhone 尺寸下导航不换行。');
  expect(prompt).toContain('《品牌规范》主色 #1F4E79，导航最多 5 项。（出处：品牌规范.pdf 第 3 页）');

  // Restored from a snapshot, the brief is still there; a closed task takes no more.
  const restored = CommandRoom.restore(employees, JSON.parse(JSON.stringify(room.snapshot())));
  expect(restored.task(task.id, owner).brief?.knowledge).toHaveLength(1);
  room.cancel(task.id, owner, 'sa-cancel');
  expect(room.addBrief(task.id, 't', { knowledge: [] })).toBe(false);
});

it('a task in the company room with no brief is sent as before, with the rule to work on reasonable assumptions', () => {
  const room = new CommandRoom(employees);
  const task = room.post({ roomId: 'room-1', tenantId: 't', authorUserId: owner.userId, authorRoles: owner.roles, body: '@开发员工 修首页', clientMessageId: 'c-1' }).task!;
  expect(task.brief).toBeNull();
  const prompt = room.dispatchPrompt(task);
  expect(prompt.startsWith('修首页\n\n')).toBe(true);
  expect(prompt).not.toContain('之前的对话');
  expect(prompt).toContain('按最合理的理解去做');
});

it('sends the employee the conversation that led to the task, so it need not ask what was already said', () => {
  const room = new CommandRoom(employees);
  const { room: group } = room.createRoom(owner, { name: '官网改版', purpose: '新官网月底上线', employeeIds: ['emp-dev', 'emp-ops'] }, 't');
  const say = (body: string, id: string, understood?: Parameters<CommandRoom['post']>[0]['understood']) => room.post({
    roomId: group.id, tenantId: 't', authorUserId: owner.userId, authorRoles: owner.roles, body, clientMessageId: id, ...(understood ? { understood } : {}),
  });
  say('首页用的是 Next.js，仓库在 github.com/acme/site', 'h-1', { answer: '好的，记下了。' });
  say('品牌色换成 #1F4E79', 'h-2', { answer: '收到。' });
  const task = say('把刚才说的改一下', 'h-3', { employeeId: 'emp-dev', work: '把首页品牌色改成 #1F4E79' }).task!;

  const prompt = room.dispatchPrompt(task);
  expect(prompt).toContain('之前的对话');
  expect(prompt).toContain('派活的人：首页用的是 Next.js，仓库在 github.com/acme/site');
  expect(prompt).toContain('Super Agent：好的，记下了。');
  // The person's own words, when the task restates them.
  expect(prompt).toContain('派活的人：把刚才说的改一下（这条派出了本任务）');
  // Only what came before the task.
  room.post({ roomId: group.id, tenantId: 't', authorUserId: owner.userId, authorRoles: owner.roles, body: '之后的消息', clientMessageId: 'h-4', understood: { answer: 'ok' } });
  expect(room.dispatchPrompt(task)).not.toContain('之后的消息');
});

it('does not hand an employee a conversation its owner cannot see', () => {
  const room = new CommandRoom(employees);
  const member: Viewer = { userId: 'user-x', roles: ['employee'], projectScopes: [] };
  const other: Viewer = { userId: 'user-y', roles: ['employee'], projectScopes: [] };
  // In the company room another person's talk with Super Agent stays theirs.
  room.post({ roomId: 'room-1', tenantId: 't', authorUserId: other.userId, authorRoles: other.roles, body: '我的私事：工资条', clientMessageId: 'p-1', understood: { answer: '好的' } });
  const task = room.post({ roomId: 'room-1', tenantId: 't', authorUserId: member.userId, authorRoles: member.roles, body: '@开发员工 修首页', clientMessageId: 'p-2' }).task!;
  expect(room.dispatchPrompt(task)).not.toContain('工资条');
});

it('Super Agent can give one request to several or all employees', () => {
  expect(readDecision('{"action":"assign","assignments":[{"employeeId":"emp-dev","task":"初始化开发环境"},{"employee":"@运营员工","task":"初始化运营看板","brief":"先接 CRM"}]}', employees))
    .toEqual({ team: [{ employeeId: 'emp-dev', work: '初始化开发环境' }, { employeeId: 'emp-ops', work: '初始化运营看板', brief: '先接 CRM' }] });
  expect(readDecision('{"action":"assign","employeeIds":"all","task":"自我介绍一下"}', employees))
    .toEqual({ team: [{ employeeId: 'emp-dev', work: '自我介绍一下' }, { employeeId: 'emp-ops', work: '自我介绍一下' }] });
  // One employee in the list is a single assignment; unknown employees are left out.
  expect(readDecision('{"action":"assign","employeeIds":["emp-dev","nobody"],"task":"修首页"}', employees)).toEqual({ employeeId: 'emp-dev', work: '修首页' });
  expect(readDecision('{"action":"assign","assignments":[{"employeeId":"nobody","task":"x"}]}', employees)).toBeNull();

  const room = new CommandRoom(employees);
  const posted = room.post({
    roomId: 'room-1', tenantId: 't', authorUserId: owner.userId, authorRoles: owner.roles, body: '大家都初始化一下自己的环境', clientMessageId: 't-1',
    understood: { team: [{ employeeId: 'emp-dev', work: '初始化开发环境' }, { employeeId: 'emp-ops', work: '初始化运营环境', brief: '先装 CRM 连接' }] },
  });
  expect(posted.tasks?.map((task) => [task.employeeId, task.title])).toEqual([['emp-dev', '初始化开发环境'], ['emp-ops', '初始化运营环境']]);
  expect(new Set(posted.tasks!.map((task) => task.id)).size).toBe(2);
  expect(posted.tasks![0]!.no).not.toBe(posted.tasks![1]!.no);
  expect(posted.tasks![1]!.brief?.explanation).toBe('先装 CRM 连接');
  expect(posted.message.taskIds).toEqual(posted.tasks!.map((task) => task.id));
  expect(posted.reply?.body).toContain('已分给 2 位数字员工');
  expect(posted.reply?.body).toContain('@开发员工：初始化开发环境');
  expect(posted.reply?.body).toContain('@运营员工：初始化运营环境');
});

it('bounds what a brief may hold', () => {
  const long = 'x'.repeat(5000);
  const brief = cleanBrief({ explanation: long, knowledge: Array.from({ length: 9 }, (_, i) => ({ title: `t${i}`, quote: long, locator: 'l' })) })!;
  expect(brief.explanation).toHaveLength(2000);
  expect(brief.knowledge).toHaveLength(4);
  expect(brief.knowledge[0]!.quote).toHaveLength(600);
  expect(cleanBrief({ explanation: '  ', knowledge: [{ title: 'a', quote: ' ', locator: '' }] })).toBeNull();
});

it('looks up knowledge for a new task as its employee may read it (its owner, in the task group), before it goes out', async () => {
  roomState.current = createCommandRoom(employees);
  const searched: Array<{ userId: string; rooms: readonly string[] | undefined; query: string }> = [];
  bindRoomBrain(null, {
    sources: async () => [],
    ask: async () => ({ answer: '' }),
    knowledge: async (reader, query) => {
      searched.push({ userId: reader.userId, rooms: reader.knowledgeRooms, query });
      return [{ title: '发布流程', quote: '上线前要在预发环境验证。', locator: '发布流程.md', scope: 'personal' }];
    },
  });
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId: 't', userId: 'user-owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  const sent = await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@开发员工 发布新首页', clientMessageId: 'k-1' } });
  expect(sent.statusCode).toBe(200);
  // Searched as user-dev (who answers for 开发员工), not as the owner who asked.
  expect(searched).toEqual([{ userId: 'user-dev', rooms: ['room-1'], query: '发布新首页' }]);
  const task = roomState.current.task(sent.json().task.id, owner);
  expect(task.brief?.knowledge).toEqual([{ title: '发布流程', quote: '上线前要在预发环境验证。', locator: '发布流程.md', scope: 'personal' }]);
  expect(roomState.current.dispatchPrompt(task)).toContain('上线前要在预发环境验证。');
  // The passage is user-dev's personal knowledge: the owner who asked sees the task without it; user-dev sees it.
  expect(sent.json().task.brief).toBeNull();
  const asOwner = await app.inject({ method: 'GET', url: '/room/tasks' });
  expect(asOwner.json().tasks[0].brief).toBeNull();
  await app.close();
});

it('sends the task as it is when the knowledge search fails', async () => {
  roomState.current = createCommandRoom(employees);
  bindRoomBrain(null, { sources: async () => [], ask: async () => ({ answer: '' }), knowledge: async () => { throw new Error('index down'); } });
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId: 't', userId: 'user-owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  const sent = await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '@开发员工 发布新首页', clientMessageId: 'k-2' } });
  expect(sent.statusCode).toBe(200);
  expect(roomState.current.task(sent.json().task.id, owner).brief).toBeNull();
  await app.close();
});

it('shows a task\'s personal passages only to the person whose knowledge they are', () => {
  const task = {
    assigneeUserId: 'user-dev',
    brief: { explanation: '说明', knowledge: [
      { title: 'a', quote: '私人', locator: 'a.md', scope: 'personal' as const },
      { title: 'b', quote: '群里', locator: 'b.md', scope: 'group' as const },
    ] },
  };
  expect(taskForViewer(task, 'user-dev')).toBe(task);
  expect(taskForViewer(task, 'user-owner').brief).toEqual({ explanation: '说明', knowledge: [{ title: 'b', quote: '群里', locator: 'b.md', scope: 'group' }] });
  expect(taskForViewer({ assigneeUserId: 'u', brief: { explanation: null, knowledge: [{ title: 'a', quote: 'q', locator: 'l', scope: 'personal' as const }] } }, 'x').brief).toBeNull();
});

it('gives Super Agent background from the asker and from the owners of the group\'s employees, marked by whose it is', async () => {
  roomState.current = createCommandRoom(employees);
  const readers: string[] = [];
  let sentBackground: unknown;
  bindRoomBrain({
    understand: async (input) => { sentBackground = input.background; return { answer: '好的' }; },
  }, {
    sources: async () => [],
    ask: async () => ({ answer: '' }),
    knowledge: async (reader) => {
      readers.push(reader.userId);
      return reader.userId === 'user-ops'
        ? [{ title: '运营手册', quote: '周报每周五发。', locator: 'ops.md', scope: 'personal' }]
        : [{ title: '公司制度', quote: '周报格式统一。', locator: 'policy.md', scope: 'company' }];
    },
  });
  const app = Fastify();
  app.addHook('preHandler', async (request) => { request.user = { tenantId: 't', userId: 'user-owner', roles: ['owner'], projectScopes: [] }; });
  await app.register(roomModule, { prefix: '/room' });
  const sent = await app.inject({ method: 'POST', url: '/room/messages', payload: { roomId: 'room-1', body: '周报谁来写比较合适', clientMessageId: 'bg-1' } });
  expect(sent.json().awaiting).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(readers.sort()).toEqual(['user-dev', 'user-ops', 'user-owner']);
  expect(sentBackground).toEqual(expect.arrayContaining([
    expect.objectContaining({ title: '公司制度', from: 'asker_or_group' }),
    expect.objectContaining({ title: '运营手册', from: 'employee_owner', employees: ['运营员工'] }),
  ]));
  await app.close();
});
