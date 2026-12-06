import assert from 'node:assert/strict';
import { it } from 'vitest';
import { CommandRoom, isTurn, type EmployeeRef, type Viewer } from './room.js';
import { asksRetryLast, isTalk } from './intent.js';
import { readDecision } from './brain.js';

const owner: Viewer = { userId: 'user-owner', roles: ['owner'], projectScopes: [] };

function setup() {
  const employee: EmployeeRef = { id: 'emp-ops', name: '运营员工', ownerUserId: 'user-ops', status: 'active' };
  const room = new CommandRoom(() => [employee]);
  let n = 0;
  const post = (body: string, extra: Partial<Parameters<CommandRoom['post']>[0]> = {}) => room.post({
    roomId: 'room-1', tenantId: 't', authorUserId: 'user-owner', authorRoles: ['owner'], body, clientMessageId: `c${++n}`, ...extra,
  });
  return { room, employee, post };
}

it('talk is told from a request for work', () => {
  for (const text of ['你觉得这个方案怎么样', '为什么失败了？', '这个要多久', '密码', '好的', '在吗']) assert.equal(isTalk(text), true, text);
  for (const text of ['列出项目文件', '整理询价草稿', '能不能帮我把报表整理一下？', '把首页标题改成新品上市', '检查本地 worker 是否在线']) assert.equal(isTalk(text), false, text);
  for (const text of ['再试一次', '在试一次', '重试', '你再试试吧', '重新做一下']) assert.equal(asksRetryLast(text), true, text);
  for (const text of ['再试一次登录 GitHub', '重试 T-5', '试一下新方案']) assert.equal(asksRetryLast(text), false, text);
});

it('a question for an employee is a conversation turn: no number, not on the board, never "not done"', () => {
  const s = setup();
  const asked = s.post('@运营员工 你觉得这个方案怎么样？').task!;
  assert.equal(isTurn(asked), true);
  assert.equal(asked.no, undefined);
  assert.deepEqual(s.room.boardTasks(owner), []);
  assert.match(s.room.boardSummary(owner, 'room-1'), /没有未完成的任务/);
  const prompt = s.room.dispatchPrompt(asked);
  assert.match(prompt, /这是对话，不是任务/);
  assert.match(prompt, /room_task_open/);
  // The employee answers: the answer is its reply, and nothing waits to be checked.
  s.room.updateFromWorker(asked.id, 't', '我觉得可行，但第二步风险大。', 'r1', true, () => true);
  const after = s.room.listTasks(owner).find((task) => task.id === asked.id)!;
  assert.equal(isTurn(after), true);
  assert.equal(after.verification, 'none');
  assert.deepEqual(s.room.boardTasks(owner), []);
  // The next real task is T-1: turns take no numbers.
  const work = s.post('@运营员工 整理询价草稿').task!;
  assert.equal(isTurn(work), false);
  assert.equal(work.no, 1);
});

it('the employee opens a task itself when the conversation turns out to be work', () => {
  const s = setup();
  const turn = s.post('@运营员工 上周的数据呢？').task!;
  assert.equal(isTurn(turn), true);
  const opened = s.room.openTask(turn.id, 't', { title: '导出上周的销售数据', doneWhen: '表格发到群里，含每天的数字' }, () => true);
  assert.equal(isTurn(opened), false);
  assert.equal(opened.no, 1);
  assert.equal(opened.title, '导出上周的销售数据');
  assert.equal(opened.doneWhen, '表格发到群里，含每天的数字');
  assert.deepEqual(s.room.boardTasks(owner).map((task) => task.id), [turn.id]);
  assert.throws(() => s.room.openTask(turn.id, 'other', { title: 'x' }, () => true), /task_not_found/);
  // Letters stay as written; only runs of white space are folded (a title in English keeps its "s").
  const english = s.room.openTask(s.post('@运营员工 what about the sales numbers?').task!.id, 't', { title: 'Export  last   week sales' }, () => true);
  assert.equal(english.title, 'Export last week sales');
});

it('what Super Agent assigns carries its done-when; what it only passes on is a turn', () => {
  const s = setup();
  const task = s.post('把 11 月报表整理出来', { understood: { employeeId: 'emp-ops', work: '整理 11 月销售报表', doneWhen: '报表发到群里，含每周数字' } }).task!;
  assert.equal(isTurn(task), false);
  assert.equal(task.doneWhen, '报表发到群里，含每周数字');
  assert.match(s.room.dispatchPrompt(task), /完成标准：报表发到群里，含每周数字/);
  const passed = s.post('这个表用什么口径比较好', { understood: { employeeId: 'emp-ops', work: '报表用什么口径比较好', chat: true } });
  assert.equal(isTurn(passed.task!), true);
  assert.match(passed.reply!.body, /我请 @运营员工 来回答/);
  assert.equal(s.room.boardTasks(owner).length, 1);
});

it('a follow-up that adds to an open task continues it; a question about it does not', () => {
  const s = setup();
  const task = s.post('@运营员工 整理询价草稿').task!;
  assert.equal(s.room.continuable(owner, 'room-1', task.id, '这个要多久？'), null);
  const open = s.room.continuable(owner, 'room-1', task.id, '加上上个月的数据')!;
  assert.equal(open.id, task.id);
  s.room.addNote(open, '加上上个月的数据');
  const { retry } = s.room.retryRequested(owner, 'room-1', { taskId: task.id });
  assert.equal(retry.length, 1);
  const said = s.post('加上上个月的数据', { followupTo: task.id, continued: '已把你的补充加到原任务，没有新建任务。' });
  assert.equal(said.task, null);
  assert.match(said.reply!.body, /没有新建任务/);
  assert.equal(s.room.listTasks(owner).length, 1);
  assert.match(s.room.dispatchPrompt(task), /加上上个月的数据/);
  // "再试一次" means the latest task that is open and not being worked.
  assert.equal(s.room.latestStuck(owner, 'room-1')!.id, task.id);
  s.room.updateFromWorker(task.id, 't', 'Link received the task.', 'p1', false, () => true);
  assert.equal(s.room.latestStuck(owner, 'room-1'), null);
});

it('Super Agent reads consult, continue and done-when from the model', () => {
  const roster: EmployeeRef[] = [{ id: 'emp-ops', name: '运营员工', ownerUserId: 'u', status: 'active' }];
  assert.deepEqual(readDecision('{"action":"consult","employeeId":"emp-ops","question":"这个接口能支持批量吗"}', roster),
    { employeeId: 'emp-ops', work: '这个接口能支持批量吗', chat: true });
  assert.deepEqual(readDecision('{"action":"continue","task":"T-12","note":"按月汇总"}', roster), { follow: { task: 12, note: '按月汇总' } });
  assert.deepEqual(readDecision('{"action":"continue","task":"T-3"}', roster), { follow: { task: 3, note: '' } });
  assert.deepEqual(readDecision('{"action":"assign","employeeId":"emp-ops","task":"整理报表","doneWhen":"报表发到群里","brief":""}', roster),
    { employeeId: 'emp-ops', work: '整理报表', doneWhen: '报表发到群里' });
  assert.deepEqual(readDecision('{"action":"assign","assignments":[{"employeeId":"emp-ops","task":"自我介绍","doneWhen":"在群里说明职责"}]}', roster),
    { employeeId: 'emp-ops', work: '自我介绍', doneWhen: '在群里说明职责' });
});
