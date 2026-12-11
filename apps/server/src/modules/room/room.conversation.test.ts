import { expect, it } from 'vitest';
import { asksAvailability, isExternalAction, isGreeting, needsParameters, workText } from './intent.js';
import { CommandRoom, stateText, taskCode, type EmployeeRef, type Viewer } from './room.js';

const employees: EmployeeRef[] = [
  { id: 'emp-sales', name: '销售员工', ownerUserId: 'user-sales', status: 'active', promptVersion: 3, modelTier: 'default' },
  { id: 'emp-finance', name: '财务员工', ownerUserId: 'user-finance', status: 'active', promptVersion: 1, modelTier: 'economy' },
  { id: 'emp-ops', name: '运营员工', ownerUserId: 'user-ops', status: 'offline' },
];

const owner: Viewer = { userId: 'user-owner', roles: ['owner'], projectScopes: [] };
const sales: Viewer = { userId: 'user-sales', roles: ['employee'], projectScopes: [] };
const finance: Viewer = { userId: 'user-finance', roles: ['employee'], projectScopes: [] };
const stranger: Viewer = { userId: 'user-stranger', roles: ['employee'], projectScopes: [] };

let n = 0;
function say(room: CommandRoom, viewer: Viewer, body: string, followupTo?: string) {
  return room.post({
    roomId: 'room-1', tenantId: 't', authorUserId: viewer.userId, authorRoles: viewer.roles, authorProjectScopes: viewer.projectScopes,
    body, clientMessageId: `c-${++n}`, followupTo,
  });
}
const room = () => new CommandRoom(employees, () => new Date('2026-11-10T00:00:00.000Z'));

it('reads the wording of a message without calling a model', () => {
  expect(isGreeting('你好！')).toBe(true);
  expect(isGreeting('你好，帮我整理报价')).toBe(false);
  expect(asksAvailability('现在有哪些数字员工在线？')).toBe(true);
  expect(asksAvailability('销售员工能不能用')).toBe(true);
  expect(asksAvailability('整理询价草稿')).toBe(false);
  expect(isExternalAction('请给供应商付款')).toBe(true);
  expect(isExternalAction('请发送邮件给客户')).toBe(false); // only spending money is held back
  expect(isExternalAction('请核对预算')).toBe(false);
  expect(workText('@销售员工  整理询价草稿')).toBe('整理询价草稿');
  expect(workText('@销售员工')).toBe('');
  expect(workText('请 @销售员工 整理询价草稿')).toBe('请 整理询价草稿');
  expect(needsParameters('@销售员工 请给供应商付款')).toBe(true);
  expect(needsParameters('@销售员工 请支付发票 INV-1001 给 buyer@synthetic.invalid')).toBe(false);
  expect(needsParameters('@销售员工 请付款给「华东一号客户」')).toBe(false);
  expect(needsParameters('@销售员工 请整理询价草稿')).toBe(false); // drafting is not an outward action
});

it('a new room has no tasks, and small talk, questions and discussion only get a reply', () => {
  const service = room();
  expect(service.listTasks(owner)).toEqual([]);
  expect(say(service, owner, '你好').reply?.body).toContain('你好');
  expect(say(service, owner, '现在有哪些数字员工在线？').reply?.body).toBe('当前有 2 名数字员工在线：销售员工、财务员工。');
  expect(say(service, sales, '有哪些员工在线').reply?.body).toBe('当前有 2 名数字员工在线：销售员工、财务员工。'); // everyone sees the whole team
  // The name alone asks after the employee.
  expect(say(service, owner, '@销售员工').reply?.body).toBe('@销售员工 在线，现在空闲。要派活请直接 @它 并说清楚要做的事。');
  expect(say(service, owner, '我们希望把售后做得更好').reply?.body).toContain('我还没读懂要交给谁');
  expect(service.listTasks(owner)).toEqual([]);
  // The name alone right after "交给谁" answers it: what was just said goes to that employee.
  expect(say(service, owner, '@销售员工').task).toMatchObject({ employeeId: 'emp-sales', title: '我们希望把售后做得更好' });
});

it('asking after an employee by name gets its state from Super Agent, never a task', () => {
  let now = new Date('2026-11-10T00:00:00.000Z');
  const service = new CommandRoom(employees, () => now);
  expect(say(service, owner, '@销售员工 在吗').reply?.body).toBe('@销售员工 在线，现在空闲。要派活请直接 @它 并说清楚要做的事。');
  expect(say(service, owner, '@运营员工 你在线吗？').reply?.body).toBe('@运营员工 的电脑现在不在线。那台电脑上线后，我会把它的任务继续派过去。');
  expect(service.listTasks(owner)).toEqual([]);

  // Working, then quiet for a long while: Super Agent says which task and how long, and what can be done.
  const task = say(service, owner, '@销售员工 整理询价草稿').task!;
  service.updateFromWorker(task.id, 't', 'Agent started.', 'w1', false, () => true);
  service.supervise();
  expect(say(service, owner, '@销售员工 忙吗').reply?.body).toBe('@销售员工 在线，正在处理 ' + taskCode(task) + '「整理询价草稿」。要派活请直接 @它 并说清楚要做的事。');
  now = new Date('2026-11-10T00:47:00.000Z');
  const code = taskCode(task);
  expect(say(service, owner, '@销售员工 你在线吗').reply?.body).toBe(`@销售员工 在线，正在处理 ${code}「整理询价草稿」（已 47 分钟没有新进展）。如果 ${code} 卡住了，可以在任务上取消，或告诉我“重试 ${code}”。`);
  expect(service.listTasks(owner)).toHaveLength(1);
  // Real work in the same breath is still a task.
  expect(say(service, owner, '@销售员工 在吗，帮我核对报价').task?.title).toBe('在吗，帮我核对报价');
});

it('a report saying the work was not done is not a completion: Super Agent says why and what can be done', () => {
  const service = room();
  const task = say(service, owner, '@销售员工 用 Chrome 打开 https://www.google.com').task!;
  const code = taskCode(task);
  service.report(task.id, 'user-sales', `${code} 未完成：Chrome 控制被系统拒绝（Access is denied），无法打开 Google。请解锁桌面后重试。`, 'r1');
  expect(service.listTasks(owner)[0]).toMatchObject({ status: 'waiting', waitingReason: '没有做成' });
  const said = service.eventsAfter('room-1', 0, owner).at(-1)!;
  expect(said).toMatchObject({ authorUserId: 'super-agent', kind: 'nudge', taskIds: [task.id] });
  expect(said.body).toBe(`${code}「用 Chrome 打开 https://www.goog…」没有做成，我没有把它算作完成。原因：${code} 未完成：Chrome 控制被系统拒绝（Access is denied），无法打开 Google。 你可以补充说明后告诉我“重试 ${code}”，或在任务上取消。`);

  // What Link tells a client to say when the screen cannot be used.
  const screen = say(service, owner, '@销售员工 打开记账软件').task!;
  service.report(screen.id, 'user-sales', '没有做成：这台电脑的屏幕不可用（已锁屏）', 'r3');
  expect(service.listTasks(owner).find((item) => item.id === screen.id)).toMatchObject({ status: 'waiting', waitingReason: '没有做成' });
  expect(stateText({ status: 'waiting', waitingReason: '没有做成' })).toBe('未完成（没有做成）');
  // Asking about the employee no longer lists not-done work as if it were queued: it is counted as needing a person.
  const status = say(service, owner, '@销售员工 怎么样了').reply!.body;
  expect(status).toContain('2 个未完成，需要你处理');
  expect(status).not.toContain('在排队');
  expect(status).toContain(`重试 ${code}`);

  // A real result that mentions an error further down is still a result.
  const listed = say(service, owner, '@销售员工 列出项目文件').task!;
  service.report(listed.id, 'user-sales', ['项目里有 3 个文件：a.md、b.csv、c.txt。', '', '另外日志里有一行旧的 failed to connect，与本任务无关。'].join('\n'), 'r2');
  expect(service.listTasks(owner).find((item) => item.id === listed.id)?.status).toBe('completed');

  // T-453: a line of context first, then the verdict Link asks for. Not a completion; the reason quotes the verdict.
  const login = say(service, owner, '@销售员工 打开 Facebook 查找潜在客户').task!;
  const loginCode = taskCode(login);
  service.report(login.id, 'user-sales', [
    '已用员工浏览器重试，Facebook 仍显示登录页。',
    '没有做成：Facebook 需要登录。请在这台电脑的 Link 托盘里点「员工浏览器（登录网站）」，登录一次后告诉我重试。',
  ].join('\n'), 'r4');
  expect(service.listTasks(owner).find((item) => item.id === login.id)).toMatchObject({ status: 'waiting', waitingReason: '没有做成' });
  expect(service.eventsAfter('room-1', 0, owner).at(-1)!.body).toContain(`${loginCode}「打开 Facebook 查找潜在客户」没有做成，我没有把它算作完成。原因：没有做成：Facebook 需要登录。`);

  // A verdict word inside a sentence, not opening a line, is still part of a result.
  const summary = say(service, owner, '@销售员工 汇总本周任务').task!;
  service.report(summary.id, 'user-sales', ['本周 12 个任务，11 个完成。', 'T-7 当时显示未完成，后来已补做。'].join('\n'), 'r5');
  expect(service.listTasks(owner).find((item) => item.id === summary.id)?.status).toBe('completed');
});

it('naming an employee with work creates one task carrying who, the source message and the prompt snapshot', () => {
  const service = room();
  const posted = say(service, owner, '@销售员工 请整理一份供应商询价草稿');
  expect(service.listTasks(owner)).toHaveLength(1);
  expect(posted.task).toMatchObject({
    employeeId: 'emp-sales',
    assigneeUserId: 'user-sales',
    createdByUserId: 'user-owner',
    messageId: posted.message.id,
    status: 'assigned',
    approval: 'none',
    followupTo: null,
    promptSnapshot: { employeeId: 'emp-sales', promptVersion: 3, modelTier: 'default', takenAt: '2026-11-10T00:00:00.000Z' },
  });
  // The person assigned it themselves: Super Agent does not repeat it back, but the task is on its board.
  expect(posted.reply).toBeNull();
  expect(posted.task?.title).toBe('请整理一份供应商询价草稿');
  expect(posted.message.taskIds).toEqual([posted.task!.id]);
  expect(service.supervise().messages).toEqual([]);
  expect(service.listTasks(owner)[0]!.watch).toMatchObject({ state: expect.any(String) });
});

it('Super Agent still speaks up when a task someone assigned directly cannot start', () => {
  const service = room();
  service.post({ roomId: 'room-1', tenantId: 't1', authorUserId: 'user-owner', body: '@销售员工 整理询价', clientMessageId: 'c-model', modelAvailable: false });
  expect(service.eventsAfter('room-1', 0, owner).map((message) => message.body)).toContain('暂时无法处理。任务已保留，状态是等待模型。');
});

it('an outward action with no object asks for it first; with one, the task is marked as needing approval', () => {
  const service = room();
  const vague = say(service, owner, '请给供应商付款');
  expect(vague.task).toBeNull();
  expect(vague.reply?.body).toContain('先补充具体对象');
  const named = say(service, owner, '@销售员工 请给供应商付款');
  expect(named.task).toBeNull();
  expect(named.reply?.body).toContain('先补充具体对象');
  const concrete = say(service, owner, '@销售员工 请支付发票 INV-1001 给 buyer@synthetic.invalid');
  // Sending, ordering, refunding and invoicing are ordinary work: a task, no approval.
  expect(say(service, owner, '@销售员工 请发送邮件给客户').task?.approval).toBe('none');
  expect(concrete.task?.approval).toBe('required');
  const readOnly = say(service, owner, '@财务员工 请核对预算');
  expect(readOnly.task?.approval).toBe('none'); // reading needs no payment approval
});

it('a follow-up continues the original task: same employee, same project, linked both ways', () => {
  const service = room();
  const first = service.post({ roomId: 'room-1', tenantId: 't', projectId: 'p1', authorUserId: 'user-owner', body: '@销售员工 请整理询价草稿', clientMessageId: 'f1' });
  const next = say(service, owner, '请补充交期问题', first.task!.id);
  expect(next.task).toMatchObject({ followupTo: first.task!.id, employeeId: 'emp-sales', projectId: 'p1', assigneeUserId: 'user-sales' });
  expect(next.message.taskIds).toEqual([first.task!.id, next.task!.id]);
  expect(next.reply?.body).toContain('的追问交给 @销售员工');
  // a follow-up to a task the author cannot see says nothing about it
  const hidden = say(service, finance, '继续', first.task!.id);
  expect(hidden.task).toBeNull();
  expect(hidden.reply?.body).toContain('找不到要追问的任务');
  expect(hidden.message.taskIds).toEqual([]);
});

it('a reported task completes directly once evidence verifies; the review step is retired (T-86)', () => {
  const service = room();
  const posted = say(service, owner, '@销售员工 请整理询价草稿');
  const id = posted.task!.id;
  expect(() => service.review(id, owner, 'r0')).toThrow(/not_reported/);
  const report = service.report(id, 'user-sales', '询价草稿已放在对话里，尚未发送', 'rep-1');
  expect(report.kind).toBe('report');
  expect(service.listTasks(owner).map((task) => task.status)).toEqual(['completed']);
  expect(() => service.review(id, sales, 'r1')).toThrow(/forbidden/);
  expect(() => service.review(id, stranger, 'r2')).toThrow(/task_not_found/);
  expect(() => service.review(id, owner, 'r3')).toThrow(/task_closed/);
  expect(() => service.report(id, 'user-sales', '再报一次', 'rep-2')).toThrow(/task_closed/);
});

it('the person who asked can cancel an open task, once; nobody else can', () => {
  const service = room();
  const id = say(service, owner, '@运营员工 请核对当前库存').task!.id;
  expect(service.listTasks(owner)[0]?.status).toBe('waiting');
  expect(() => service.cancel(id, sales, 'x1')).toThrow(/task_not_found/);
  const notice = service.cancel(id, owner, 'x2');
  expect(notice).toMatchObject({ kind: 'cancel', body: '已取消：请核对当前库存', taskIds: [id] });
  expect(service.listTasks(owner)[0]).toMatchObject({ status: 'cancelled', waitingReason: null });
  expect(() => service.cancel(id, owner, 'x3')).toThrow(/task_closed/);
  expect(() => service.report(id, 'user-ops', '已核对', 'x4')).toThrow(/task_closed/);
});

it('everyone sees and assigns every employee; each still reads only their own work in the company room', () => {
  const service = room();
  say(service, owner, '你好');
  say(service, owner, '@财务员工 请核对预算');
  const mine = say(service, owner, '@销售员工 请整理询价草稿');

  expect(service.roster(owner).map((employee) => employee.id)).toEqual(['emp-sales', 'emp-finance', 'emp-ops']);
  expect(service.roster(sales).map((employee) => employee.id)).toEqual(['emp-sales', 'emp-finance', 'emp-ops']);
  expect(service.listTasks(sales).map((task) => task.id)).toEqual([mine.task!.id]);
  const seen = service.eventsAfter('room-1', 0, sales).map((message) => message.body).join('\n');
  expect(seen).toContain('请整理询价草稿');
  expect(seen).not.toContain('核对预算'); // neither the request nor the super agent's hand-over
  expect(seen).not.toContain('你好'); // the owner's own conversation is not theirs to read

  // Work for someone else's employee goes to the person who answers for it.
  const other = say(service, sales, '@财务员工 请核对预算');
  expect(other.task).toMatchObject({ employeeId: 'emp-finance', createdByUserId: 'user-sales', assigneeUserId: 'user-finance' });
  const own = say(service, sales, '@销售员工 请整理客户回复草稿');
  expect(own.task).toMatchObject({ employeeId: 'emp-sales', createdByUserId: 'user-sales', assigneeUserId: 'user-sales' });
  // they read their own messages and the replies to them
  const after = service.eventsAfter('room-1', 0, sales).map((message) => message.body);
  expect(after.some((body) => body.includes('请核对预算'))).toBe(true);
  // the finance owner sees the request that became their employee's task
  expect(service.eventsAfter('room-1', 0, finance).some((message) => message.authorUserId === 'user-sales')).toBe(true);
  // someone answering for nobody is not in the room at all
  expect(service.eventsAfter('room-1', 0, stranger)).toEqual([]);
  expect(service.listTasks(stranger)).toEqual([]);
});

it('a snapshot written before tasks carried context still loads, and reports keep their kind', () => {
  const service = room();
  const posted = say(service, owner, '@销售员工 请整理询价草稿');
  service.report(posted.task!.id, 'user-sales', '询价草稿已放在对话里', 'old-report');
  const saved = service.snapshot();
  const old = {
    ...saved,
    messages: saved.messages.map(({ kind: _kind, ...message }) => message),
    tasks: saved.tasks.map(({ createdByUserId: _c, followupTo: _f, promptSnapshot: _p, approval: _a, reviewedByUserId: _r, ...task }) => task),
  } as unknown as typeof saved;
  const reloaded = CommandRoom.restore(employees, old);
  expect(reloaded.eventsAfter('room-1', 0, owner).map((message) => message.kind)).toEqual(['message', 'report']);
  expect(reloaded.listTasks(owner)[0]).toMatchObject({ approval: 'none', followupTo: null, promptSnapshot: null, reviewedByUserId: null });
  expect(CommandRoom.restore(employees, saved).listTasks(owner)[0]?.promptSnapshot?.promptVersion).toBe(3);
});

it('an employee that goes offline holds its task as the same waiting task; the asker resumes it only once it is back', () => {
  const live: EmployeeRef[] = employees.map((employee) => ({ ...employee }));
  const service = new CommandRoom(() => live, () => new Date('2026-11-10T00:00:00.000Z'));
  const posted = say(service, owner, '@销售员工 请核对客户资料');
  const id = posted.task!.id;
  expect(service.holdDisconnected()).toEqual([]); // nothing to do while the employee is online

  live[0]!.status = 'paused';
  const held = service.holdDisconnected();
  expect(held).toHaveLength(1);
  expect(held[0]).toMatchObject({ kind: 'hold', taskIds: [id] });
  expect(service.holdDisconnected()).toEqual([]); // held once
  expect(service.listTasks(owner)).toHaveLength(1);
  expect(service.listTasks(owner)[0]).toMatchObject({ id, status: 'waiting', waitingReason: '等待连接', messageId: posted.message.id });

  expect(() => service.resume(id, owner, 'r1')).toThrow(/employee_offline/);
  expect(() => service.resume(id, sales, 'r2')).toThrow(/forbidden/); // the assignee did not ask for it
  expect(() => service.resume(id, finance, 'r3')).toThrow(/task_not_found/);

  live[0]!.status = 'active';
  expect(service.holdDisconnected()).toEqual([]); // coming back does not resume anything by itself
  expect(service.listTasks(owner)[0]?.status).toBe('waiting');
  const resumed = service.resume(id, owner, 'r4');
  expect(resumed).toMatchObject({ kind: 'resume', taskIds: [id] });
  expect(service.resume(id, owner, 'r4').id).toBe(resumed.id);
  expect(() => service.resume(id, owner, 'r5')).toThrow(/not_waiting/);
  expect(service.listTasks(owner)).toEqual([expect.objectContaining({ id, status: 'assigned', waitingReason: null, messageId: posted.message.id })]);
  // a task waiting for the model is not something reconnecting can fix
  const model = service.post({ roomId: 'room-1', tenantId: 't', authorUserId: 'user-owner', body: '@销售员工 整理报价', clientMessageId: 'm-down', modelAvailable: false });
  expect(() => service.resume(model.task!.id, owner, 'r6')).toThrow(/not_waiting/);
});

it('revising the acceptance contract voids the earlier acceptance and keeps the task, its reports and its run', () => {
  const service = room();
  const posted = say(service, owner, '@销售员工 请登记付款 INV-555');
  const id = posted.task!.id;
  expect(posted.task).toMatchObject({ contract: null, runId: null, approval: 'required' });
  expect(() => service.reviseContract(id, sales, '核对金额', 'k0')).toThrow(/forbidden/); // the assignee did not ask
  expect(() => service.reviseContract(id, owner, '   ', 'k1')).toThrow(/invalid_contract/);

  const first = service.reviseContract(id, owner, '核对金额与供应商', 'k2');
  expect(first).toMatchObject({ revised: false, task: { contract: { version: 1, criteria: '核对金额与供应商' } } });
  expect(first.message).toMatchObject({ kind: 'contract', taskIds: [id] });
  expect(service.reviseContract(id, owner, '核对金额与供应商', 'k2').message.id).toBe(first.message.id); // same click
  expect(() => service.reviseContract(id, owner, '核对金额与供应商', 'k3')).toThrow(/contract_unchanged/);

  service.linkRun(id, owner, 'run_1');
  expect(service.linkRun(id, owner, 'run_1').runId).toBe('run_1');
  expect(() => service.linkRun(id, owner, 'run_2')).toThrow(/run_already_linked/);
  service.report(id, 'user-sales', '已登记，回读一致', 'rep');
  expect(service.task(id, owner)).toMatchObject({ status: 'completed', reviewedByUserId: null });

  const revised = service.reviseContract(id, owner, '必须核对金额、供应商和产品编号', 'k4');
  expect(revised.revised).toBe(true);
  expect(revised.message.body).toContain('第 2 版');
  expect(revised.task).toMatchObject({ id, status: 'assigned', verification: 'failed', reviewedByUserId: null, runId: 'run_1', messageId: posted.message.id, contract: { version: 2 } });
  expect(service.listTasks(owner)).toHaveLength(1);
  // reporting against the new contract completes the task again
  service.report(id, 'user-sales', '金额、供应商和产品编号均已核对，回读一致', 'rep-2');
  const reloaded = CommandRoom.restore(employees, service.snapshot());
  expect(reloaded.task(id, owner)).toMatchObject({ runId: 'run_1', contract: { version: 2 }, status: 'completed', verification: 'verified' });
});

it('refuses hold and ask-input on reported tasks so a reported task is not overwritten back to waiting (T-82 #6)', () => {
  const service = new CommandRoom(employees);
  const task = say(service, sales, '@销售员工 请整理客户跟进草稿').task!;
  service.report(task.id, 'user-sales', '跟进草稿已整理好', 'rep-t82-1');
  expect(() => service.askInput(task.id, sales)).toThrow(/task_reported/);
  expect(() => service.holdForPermission(task.id, sales, 'crm.contact.read')).toThrow(/task_reported/);
  expect(service.task(task.id, sales).status).toBe('completed');
});

it('does not take a ruled-out outward action for one (T-450), but keeps every real one', () => {
  // T-450: Super Agent's own safety line "不进行私信或下单动作" made a public-research task an "order" that never ran.
  const t450 = '帮我在 Facebook 上查找新西兰本地的公司、个体商户或独立个体，并至少提供一个联系方式（邮箱或手机号）。把结果整理为列表回报会话。只做公开信息采集，不进行私信或下单动作。';
  expect(isExternalAction(t450)).toBe(false);
  for (const ruledOut of ['不要发送，只起草邮件', '无需付款，先核对金额', '禁止转账', '整理报价，别发给客户', '避免下单，只比价', '查订单，不退款'])
    expect(isExternalAction(ruledOut), ruledOut).toBe(false);
  // Still outward: forgetting, "not only", a later clause that does act, and plain requests.
  for (const real of ['别忘了付款', '不要忘记付款给供应商', '不要漏掉汇款', '不仅要核对还要付款', '不用改格式，直接转账给客户', '核对后不改金额，然后转账',
    '请支付这笔货款', '汇款 300 元', '给供应商付款'])
    expect(isExternalAction(real), real).toBe(true);
});

it('only spending money is held back; a part of the product named by a payment word is not spending', () => {
  // A phone-layout bug report was refused as "对外动作" for naming the send button.
  const report = '手机版 uiux有问题，首先发送这里 这个文字都折叠了，其次 顶部的群信息也被框框鼎出去了 @开发 你改下';
  expect(isExternalAction(report)).toBe(false);
  for (const part of ['把报价发送给客户', '发送邮件给 buyer@x.com', '帮我下单 3 件', '把发票发给客户', '给客户退款', '开票', '把发送按钮改大一点', '支付页面在手机上错位', '退款流程的文案改一下', '下单 按钮颜色不对', '截图发给我', '结果发给大家看看', '修一下支付宝登录', '开票功能加个导出'])
    expect(isExternalAction(part), part).toBe(false);
  for (const real of ['给供应商付款 300 元', '转账给客户', '汇款到对方账户', '支付这笔货款'])
    expect(isExternalAction(real), real).toBe(true);
});
