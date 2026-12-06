/**
 * 指挥室 (T-58): the command room page against the real server — no sample people, transcript or tasks.
 * Digital employees are created through the employee module (as an owner would) and named in the room by @mention.
 * Maps prototype QA qa-conversation, the conversation part of qa-outcomes, and the employee view of qa-room-header.
 * Each test starts from an empty room (test-only reset) and uses its own employee names and user ids.
 */
import type { APIResponse, Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures.js';

const T21_DIR = resolve(fileURLToPath(new URL('../../../deliverables/v12-compare-t21', import.meta.url)));

let seq = 0;
const tag = () => `${Date.now().toString(36)}${++seq}`;
const OWNER = 'e2e-room-owner|owner|';
const staffHeader = (userId: string) => `${userId}|employee|`;

async function ok<T>(r: Promise<APIResponse>): Promise<T> {
  const res = await r;
  expect(res.status(), await res.text()).toBeLessThan(300);
  return (await res.json()) as T;
}

interface Employee { id: string; name: string; ownerUserId: string }
interface Task {
  id: string; title: string; status: string; employeeId: string; assigneeUserId: string; messageId: string; createdByUserId: string;
  followupTo: string | null; approval: string; waitingReason: string | null; no?: number | null;
  verification?: string;
  inputSupplement?: string | null;
  hold?: { responsible: string; toolId?: string } | null;
  evidence?: { fields: { subject: string | null; body: string | null }; sent: boolean } | null;
  promptSnapshot: { employeeId: string; promptVersion: number | null; modelTier: string | null; takenAt: string } | null;
}
interface Message { id: string; seq: number; body: string; kind: string; taskIds: string[] }

/** A digital employee from the employee module, answered for by `ownerUserId`. Online unless `online` is false. */
async function employee(page: Page, label: string, ownerUserId: string, online = true): Promise<Employee> {
  const name = `${label}${tag()}`;
  const headers = { 'x-dev-user': OWNER };
  const created = await ok<{ id: string }>(page.request.post('/api/v1/employees/', { data: { name, duty: `${label}的日常工作`, prompt: `你是${label}`, ownerUserId }, headers }));
  if (online) {
    await ok(page.request.post(`/api/v1/employees/${created.id}/pause`, { headers }));
    expect((await ok<{ status: string }>(page.request.post(`/api/v1/employees/${created.id}/resume`, { headers }))).status).toBe('online');
  }
  return { id: created.id, name, ownerUserId };
}

const tasksOf = async (page: Page, who: string) =>
  (await ok<{ tasks: Task[] }>(page.request.get('/api/v1/room/tasks?roomId=room-1', { headers: { 'x-dev-user': who } }))).tasks;

/** Post to the room through the API, as the runtime or another person would. */
async function post(page: Page, who: string, body: string, followupTo?: string) {
  return ok<{ message: Message; reply: Message | null; task: Task | null }>(page.request.post('/api/v1/room/messages', {
    data: { roomId: 'room-1', body, clientMessageId: `e2e-${tag()}`, followupTo },
    headers: { 'x-dev-user': who },
  }));
}

const report = (page: Page, who: string, taskId: string, body: string) =>
  page.request.post(`/api/v1/room/tasks/${taskId}/report`, { data: { body, clientMessageId: `e2e-report-${tag()}` }, headers: { 'x-dev-user': who } });

/** Open the room as someone. */
async function as(page: Page, who: string) {
  await page.setExtraHTTPHeaders({ 'x-dev-user': who });
  await page.goto('/#room');
  await page.reload(); // a hash-only goto does not reload; the room must be fetched as the new identity
  await expect(page.locator(`.exec-room[data-view="${who === OWNER ? 'owner' : 'employee'}"]`)).toBeVisible();
}

const stream = (page: Page) => page.locator('.exec-stream');
const draft = (page: Page) => page.getByLabel('发给指挥室');
const taskCards = (page: Page) => page.locator('[data-task]');
const drawer = (page: Page) => page.getByRole('complementary', { name: '任务详情' });

/** Type a message and send it with Enter; the draft is empty again once the server has it. */
async function say(page: Page, text: string) {
  await draft(page).fill(text);
  await draft(page).press('Enter');
  await expect(draft(page)).toHaveValue('');
}

test.beforeEach(async ({ page }) => {
  await ok(page.request.post('/__e2e/room/reset'));
});

test('members list Super Agent first, then each employee with what it is doing; picking one starts an @mention', async ({ page }) => {
  const staff = `e2e-room-staff-${tag()}`;
  const busy = await employee(page, '运营员工', staff);
  const away = await employee(page, '财务员工', staff, false);
  await as(page, OWNER);
  // Members are a tab beside the tasks (chat-app layout: the group list is the page's left column).
  await page.locator('[data-side-tab="members"]').click();
  const agents = page.getByRole('complementary', { name: '成员' });
  await expect(agents.locator('[data-agent]').first()).toHaveAttribute('data-agent', 'super-agent');
  await expect(agents.locator('[data-agent="super-agent"]')).toHaveAttribute('data-state', 'idle');
  await expect(agents.locator(`[data-agent="${busy.id}"]`)).toHaveAttribute('data-state', 'idle');
  await expect(agents.locator(`[data-agent="${away.id}"]`)).toContainText('未连接电脑'); // never linked a computer; a linked one that drops shows 掉线

  await say(page, `@${busy.name} 整理本周的订单清单`);
  await expect(agents.locator(`[data-agent="${busy.id}"]`)).toHaveAttribute('data-state', 'queued');

  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/v1/room/messages', async (route) => {
    if (route.request().method() === 'POST') await held;
    await route.continue();
  });
  await draft(page).fill('你好');
  await draft(page).press('Enter');
  await expect(agents.locator('[data-agent="super-agent"]')).toHaveAttribute('data-state', 'thinking');
  await expect(agents.locator('[data-agent="super-agent"]')).toContainText('思考中');
  if (process.env.ROOM_SHOTS) await page.screenshot({ path: process.env.ROOM_SHOTS.replace('.png', '-agents.png') });
  release();
  await expect(agents.locator('[data-agent="super-agent"]')).toHaveAttribute('data-state', 'idle');
  await page.unroute('**/api/v1/room/messages');

  await agents.locator(`[data-agent="${away.id}"] button`).click();
  await expect(draft(page)).toHaveValue(`@${away.name} `);
});

test('a message the room already has is shown once, even before the send call returns', async ({ page }) => {
  await as(page, OWNER);
  // The server stores the message at once; the page hears back late (Super Agent is still thinking).
  await page.route('**/api/v1/room/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 6000));
    await route.fulfill({ response });
  });
  await draft(page).fill('对 T-5');
  await draft(page).press('Enter');
  const mine = stream(page).locator('.exec-message[data-mine]').filter({ hasText: '对 T-5' });
  // A refresh brings the saved message while the call is still open: it replaces the outbox, never beside it.
  await expect(stream(page).locator('[data-message]').filter({ hasText: '对 T-5' })).toHaveCount(1, { timeout: 6000 });
  await expect(mine).toHaveCount(1);
  await expect(stream(page).locator('[data-outbox]')).toHaveCount(0);
  await page.unroute('**/api/v1/room/messages');
});

test('a sent message shows at once with Super Agent thinking under it; a failed send gives the draft back', async ({ page }) => {
  await as(page, OWNER);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/v1/room/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await held; // the server (and the model) take their time
    await route.continue();
  });
  await draft(page).fill('你好');
  await draft(page).press('Enter');
  // before the server answers: the box is clear, my message is there, and someone is visibly working on it
  await expect(draft(page)).toHaveValue('');
  await expect(stream(page).locator('[data-outbox]')).toContainText('你好');
  await expect(stream(page).locator('[data-typing="super-agent"]')).toContainText('正在思考');
  await expect(stream(page).locator('[data-typing="super-agent"]')).toBeInViewport(); // the view follows it down
  if (process.env.ROOM_SHOTS) await page.screenshot({ path: process.env.ROOM_SHOTS });
  release();
  await expect(stream(page).locator('[data-kind="reply"]').last()).toContainText('你好');
  await expect(stream(page).locator('[data-outbox], [data-typing="super-agent"]')).toHaveCount(0);
  await page.unroute('**/api/v1/room/messages');

  await page.route('**/api/v1/room/messages', (route) => route.request().method() === 'POST' ? route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"unavailable"}' }) : route.continue());
  await draft(page).fill('这条发不出去');
  await draft(page).press('Enter');
  await expect(page.getByRole('status', { name: '指挥室提示' })).toContainText('没有发出去');
  await expect(draft(page)).toHaveValue('这条发不出去');
  await expect(stream(page).locator('[data-outbox]')).toHaveCount(0);
});

test('a new room has no tasks; greetings, questions and discussion only get a reply; one @mention with work makes one task', async ({ page }) => {
  const staff = `e2e-room-staff-${tag()}`;
  const sales = await employee(page, '销售员工', staff);
  await as(page, OWNER);

  // nothing is invented before anyone speaks
  await expect(taskCards(page)).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: '任务列表' })).toContainText('当前没有由对话产生的任务。');
  await expect(stream(page).locator('[data-message]')).toHaveCount(0);

  await say(page, '你好'); // Enter sends
  await expect(stream(page)).toContainText(/可以派活的数字员工有|现在还没有数字员工/);
  await say(page, '现在有哪些数字员工在线？');
  await expect(stream(page)).toContainText(/当前有 \d+ 名数字员工在线/);
  await expect(stream(page).locator('[data-kind="reply"]').last()).toContainText(sales.name);
  await say(page, '我们希望把售后做得更好');
  await expect(stream(page)).toContainText('我还没读懂要交给谁');
  await say(page, '请给供应商付款'); // a payment with nobody named: ask first
  await expect(stream(page)).toContainText('请先补充具体对象');
  await expect(taskCards(page)).toHaveCount(0);
  expect(await tasksOf(page, OWNER)).toEqual([]);

  // typing @ opens the picker, which the keyboard drives: arrows move, Escape closes, Enter picks instead of sending
  const picker = page.getByRole('listbox', { name: '选择数字员工' });
  await draft(page).fill('');
  await draft(page).press('@');
  await expect(picker).toBeVisible();
  const first = picker.getByRole('option').first();
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await draft(page).press('ArrowDown');
  await draft(page).press('ArrowUp');
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await draft(page).press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(draft(page)).toHaveValue('@');
  await draft(page).fill('');
  await draft(page).press('@');
  const firstName = (await picker.getByRole('option').first().locator('strong').innerText()).replace(/^@/, '');
  await draft(page).press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(draft(page)).toHaveValue(`@${firstName} `);
  await expect(taskCards(page)).toHaveCount(0);
  await draft(page).fill('');

  // like any menu, a click anywhere outside the @ list closes it, and so does Escape once the focus has left the box
  await draft(page).press('@');
  await expect(picker).toBeVisible();
  await page.locator('.room-tasks').click({ position: { x: 10, y: 10 } });
  await expect(picker).toHaveCount(0);
  await page.getByRole('button', { name: '@ 提及' }).click();
  await expect(picker).toBeVisible();
  await page.locator('.room-head').click({ position: { x: 2, y: 2 } });
  await expect(picker).toHaveCount(0);
  await page.getByRole('button', { name: '@ 提及' }).click();
  await page.getByRole('button', { name: '@ 提及' }).focus();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await draft(page).fill('');

  // the mention picker opens, lists the real employee, and writes "@name " into the draft
  await page.getByRole('button', { name: '@ 提及' }).click();
  await expect(picker).toBeVisible();
  await picker.locator(`[data-mention="${sales.id}"]`).click();
  await expect(picker).toHaveCount(0);
  await expect(draft(page)).toHaveValue(`@${sales.name} `);
  await draft(page).pressSequentially('请整理一份供应商询价草稿');
  await expect(draft(page)).toHaveValue(`@${sales.name} 请整理一份供应商询价草稿`);
  await page.getByRole('button', { name: '发送' }).click();

  await expect(taskCards(page)).toHaveCount(1);
  const [task] = await tasksOf(page, OWNER);
  expect(task).toMatchObject({ title: '请整理一份供应商询价草稿', employeeId: sales.id, assigneeUserId: staff, createdByUserId: 'e2e-room-owner', status: 'assigned', followupTo: null });
  expect(task!.promptSnapshot).toMatchObject({ employeeId: sales.id, promptVersion: 1 });
  expect(task!.messageId).toBeTruthy();

  // the task carries who it went to, the message it came from and the prompt snapshot
  await taskCards(page).first().click();
  await expect(drawer(page).locator('[data-assignee]')).toHaveText(`@${sales.name}`);
  await expect(drawer(page).locator('[data-source]')).toContainText(`@${sales.name} 请整理一份供应商询价草稿`);
  await expect(drawer(page).locator('[data-snapshot]')).toContainText('提示词第 1 版');
  await expect(drawer(page).locator('[data-evidence]')).toContainText('还没有回报。');
  await drawer(page).getByRole('button', { name: '关闭' }).click();
  await expect(drawer(page)).toHaveCount(0);
  // The drawer closes like a side sheet: a click outside it, or Escape; Close stays in view while it scrolls.
  await taskCards(page).first().click();
  await drawer(page).evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(drawer(page).getByRole('button', { name: '关闭' })).toBeInViewport();
  await stream(page).click({ position: { x: 8, y: 8 } });
  await expect(drawer(page)).toHaveCount(0);
  await taskCards(page).first().click();
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveCount(0);
  // Something half-written in it keeps it open.
  await taskCards(page).first().click();
  await drawer(page).getByLabel('写验收契约').fill('必须列出三家供应商');
  await stream(page).click({ position: { x: 8, y: 8 } });
  await expect(drawer(page)).toBeVisible();
  await drawer(page).getByLabel('写验收契约').fill('');
  await drawer(page).getByRole('button', { name: '关闭' }).click();
  await expect(drawer(page)).toHaveCount(0);

  // Shift+Enter is a new line and sends nothing; Enter sends both lines as one message
  const before = await stream(page).locator('[data-message]').count();
  await draft(page).pressSequentially('背景第一行');
  await draft(page).press('Shift+Enter');
  await draft(page).pressSequentially('背景第二行');
  await expect(draft(page)).toHaveValue('背景第一行\n背景第二行');
  expect(await stream(page).locator('[data-message]').count()).toBe(before);
  await draft(page).press('Enter');
  await expect(draft(page)).toHaveValue('');
  await expect(stream(page).locator('[data-message]')).toHaveCount(before + 2); // the message and the reply
  await expect(taskCards(page)).toHaveCount(1);

  // the transcript is the scroll area; the page itself does not get a second scrollbar
  expect(await stream(page).evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto');
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight + 1)).toBe(true);
});

test('a report shows up without touching the draft; the reported task completes directly and links its evidence', async ({ page }) => {
  const staff = `e2e-room-staff-${tag()}`;
  const sales = await employee(page, '销售员工', staff);
  await as(page, OWNER);
  await say(page, `@${sales.name} 请整理一份供应商询价草稿`);
  await expect(taskCards(page)).toHaveCount(1);
  // The owner assigned it directly: Super Agent does not repeat it back; the task shows under the owner's message.
  await expect(stream(page).locator('[data-mine="yes"] [data-open-task]')).toHaveCount(1);
  await expect(stream(page)).not.toContainText(`已交给 @${sales.name}`);
  const [task] = await tasksOf(page, OWNER);

  // the owner is in the middle of typing when the employee's report arrives
  await draft(page).fill('我还在补充背景，请不要丢失这段文字');
  await draft(page).evaluate((el) => { (window as unknown as { composer?: Element }).composer = el; });
  expect((await report(page, OWNER, task!.id, '不是我的任务')).status()).toBe(403); // only the assignee reports
  expect((await report(page, staffHeader(staff), task!.id, '询价草稿已放在对话里，尚未发送给供应商')).status()).toBe(200);
  await expect(stream(page).locator('[data-kind="report"]')).toContainText('尚未发送给供应商', { timeout: 15_000 });
  await expect(stream(page).locator('[data-kind="report"] strong')).toHaveText(sales.name);
  await expect(draft(page)).toHaveValue('我还在补充背景，请不要丢失这段文字');
  expect(await draft(page).evaluate((el) => (window as unknown as { composer?: Element }).composer === el)).toBe(true); // same composer, not re-created
  await draft(page).fill('');

  // reporting completes the task directly; the task stays on the list with its evidence linked back to the conversation
  await expect(taskCards(page)).toHaveCount(1);
  await expect(taskCards(page).first()).toContainText('已完成');
  await taskCards(page).first().click();
  await expect(drawer(page).locator('[data-status]')).toHaveText('已完成');
  await expect(drawer(page).locator('[data-evidence]')).toContainText('询价草稿已放在对话里，尚未发送给供应商');
  await expect(drawer(page).locator('[data-evidence]')).toContainText('已回报完成。');
  await expect(drawer(page).getByRole('button', { name: '复核通过' })).toHaveCount(0);
  await drawer(page).getByRole('button', { name: '回到原消息' }).click();
  await expect(stream(page).locator(`#room-msg-${task!.messageId}`)).toHaveClass(/exec-message-focus/);
  await expect(stream(page).locator(`#room-msg-${task!.messageId}`)).toBeInViewport();
  expect((await tasksOf(page, OWNER))[0]).toMatchObject({ status: 'completed', reviewedByUserId: null });
});

test('a new message lands in view; a follow-up keeps the original task; read-only work needs no approval; a task can be cancelled', async ({ page }) => {
  const staff = `e2e-room-staff-${tag()}`;
  const sales = await employee(page, '销售员工', staff);
  const finance = await employee(page, '财务员工', `e2e-room-fin-${tag()}`);
  const ops = await employee(page, '运营员工', `e2e-room-ops-${tag()}`, false); // never connected
  const first = (await post(page, OWNER, `@${sales.name} 请整理询价草稿`)).task!;
  for (let i = 1; i <= 8; i++) await post(page, OWNER, `我们讨论一下第 ${i} 个想法`); // enough lines to scroll
  await as(page, OWNER);
  await expect(stream(page).locator('[data-message]')).toHaveCount(17); // 9 messages; Super Agent answers the 8 without an employee named

  // reading old history, then sending: the new message is where the reader is looking
  await stream(page).evaluate((el) => { el.scrollTop = 0; });
  await say(page, '我们再看看交期');
  await expect(stream(page).locator('[data-message]')).toHaveCount(19);
  await expect.poll(() => stream(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(100);
  await expect(stream(page).locator('[data-message]').last()).toBeInViewport();

  // follow-up: no employee named again, the original task's employee and context carry over
  await page.locator(`[data-task="${first.id}"]`).click();
  await drawer(page).getByRole('button', { name: '追问' }).click();
  await expect(page.locator(`[data-followup="${first.id}"]`)).toContainText('追问：');
  await say(page, '请补充交期问题');
  // What is added to a task that is still open goes onto that task, which is sent again: no second task.
  await expect(stream(page)).toContainText('没有新建任务');
  await expect(taskCards(page)).toHaveCount(1);
  const all = await tasksOf(page, OWNER) as Array<{ id: string; notes?: string[]; turn?: string }>;
  expect(all.find((task) => task.id === first.id)?.notes).toEqual(['请补充交期问题']);
  await expect(page.locator('[data-followup]')).toHaveCount(0); // one follow-up, then back to normal sending
  await expect(drawer(page).locator('[data-task-notes]')).toContainText('请补充交期问题');
  await expect(drawer(page).locator('[data-assignee]')).toHaveText(`@${sales.name}`);
  // A question about the task is conversation for its employee: answered there, nothing new on the board.
  await drawer(page).getByRole('button', { name: '追问' }).click();
  await say(page, '大概什么时候能好？');
  await expect(stream(page)).toContainText(`我请 @${sales.name} 来回答`);
  await expect(taskCards(page)).toHaveCount(1);
  expect((await tasksOf(page, OWNER) as Array<{ followupTo?: string | null; turn?: string }>).find((task) => task.followupTo === first.id)?.turn).toBe('chat');

  // read-only finance work is a task with no action approval: nothing lands in anyone's approval inbox
  const inbox = async () => (await ok<{ items: unknown[] }>(page.request.get('/api/v1/work-items/', { headers: { 'x-dev-user': OWNER } }))).items.length;
  const approvalsBefore = await inbox();
  await say(page, `@${finance.name} 请核对预算`);
  await expect(taskCards(page)).toHaveCount(2);
  const budget = (await tasksOf(page, OWNER)).find((task) => task.employeeId === finance.id);
  expect(budget).toMatchObject({ approval: 'none', status: 'assigned' });
  await page.locator(`[data-task="${budget!.id}"]`).click();
  await expect(drawer(page).locator('[data-approval]')).toContainText('不需要动作审批');
  expect(await inbox()).toBe(approvalsBefore);

  // an employee that is not connected gets a waiting task, never a pretend result; the owner cancels it
  await say(page, `@${ops.name} 请核对当前库存`);
  await expect(taskCards(page)).toHaveCount(3);
  const stock = (await tasksOf(page, OWNER)).find((task) => task.employeeId === ops.id);
  expect(stock).toMatchObject({ status: 'waiting', waitingReason: '等待连接' });
  await page.locator(`[data-task="${stock!.id}"]`).click();
  await drawer(page).getByRole('button', { name: '取消任务' }).click();
  await expect(drawer(page).locator('[data-status]')).toHaveText('已取消');
  await expect(stream(page).locator('[data-kind="cancel"]')).toHaveText(/已取消：请核对当前库存/);
  await expect(drawer(page).getByRole('button', { name: '取消任务' })).toHaveCount(0);
  await expect(taskCards(page)).toHaveCount(3); // cancelled, not deleted
  expect((await tasksOf(page, OWNER)).find((task) => task.id === stock!.id)?.status).toBe('cancelled');
});

test('an employee works with every digital employee but reads only their own work; drafts stay with the person who wrote them', async ({ page }) => {
  const staff = `e2e-room-staff-${tag()}`;
  const other = `e2e-room-fin-${tag()}`;
  const sales = await employee(page, '销售员工', staff);
  const finance = await employee(page, '财务员工', other);
  const budget = (await post(page, OWNER, `@${finance.name} 请核对预算`)).task!;
  const mine = (await post(page, OWNER, `@${sales.name} 请整理询价草稿`)).task!;
  await post(page, OWNER, '你好');

  // the owner leaves an unsent draft
  await as(page, OWNER);
  await expect(page.locator('.topnav a')).toHaveCount(6);
  // UX plan step 5: the owner's header has 业务流程; super agent setup moved under 管理设置.
  await expect(page.locator('.room-head-actions').getByRole('button', { name: '业务流程' })).toBeVisible();
  await draft(page).fill('负责人私有草稿');

  // the employee signs in on the same browser
  await as(page, staffHeader(staff));
  await expect(draft(page)).toHaveValue(''); // the owner's draft does not follow the identity
  await expect(page.locator('a[href="#brain"]')).toHaveCount(0); // no super-agent configuration for an employee
  await expect(page.locator('.topnav a')).toHaveCount(3); // 指挥室, 待我处理 and 日历 only
  await expect(page.locator('.room-list h1')).toHaveText('指挥室');

  // their own task is there; the other employee's work is nowhere on the page
  await expect(taskCards(page)).toHaveCount(1);
  await expect(page.locator(`[data-task="${mine.id}"]`)).toBeVisible();
  await expect(stream(page)).toContainText('请整理询价草稿');
  await expect(page.locator('body')).not.toContainText('核对预算');
  expect((await tasksOf(page, staffHeader(staff))).map((task) => task.id)).toEqual([mine.id]);
  for (const action of ['cancel', 'review']) {
    const res = await page.request.post(`/api/v1/room/tasks/${budget.id}/${action}`, { data: { clientMessageId: `e2e-${tag()}` }, headers: { 'x-dev-user': staffHeader(staff) } });
    expect(res.status()).toBe(404); // not even that it exists
  }

  // the mention menu offers every digital employee, the colleague's too
  await page.getByRole('button', { name: '@ 提及' }).click();
  const picker = page.getByRole('listbox', { name: '选择数字员工' });
  await expect(picker.locator(`[data-mention="${sales.id}"]`)).toBeVisible();
  await expect(picker.locator(`[data-mention="${finance.id}"]`)).toBeVisible();
  await draft(page).press('Escape');
  await expect(picker).toHaveCount(0);

  // work for the colleague's employee goes through, to the colleague who answers for it
  await say(page, `@${finance.name} 请核对报销`);
  await expect(taskCards(page)).toHaveCount(2);
  const handed = (await tasksOf(page, OWNER)).filter((task) => task.employeeId === finance.id);
  expect(handed).toHaveLength(2);
  expect(handed.find((task) => task.createdByUserId === staff)?.assigneeUserId).toBe(other);

  // and so does work for their own
  await say(page, `@${sales.name} 请整理客户回复草稿`);
  await expect(taskCards(page)).toHaveCount(3);
  expect((await tasksOf(page, staffHeader(staff))).map((task) => task.createdByUserId)).toContain(staff);

  // the person answering for the other employee sees none of this
  const theirs = await ok<{ messages: Message[] }>(page.request.get('/api/v1/room/messages?roomId=room-1&after=0', { headers: { 'x-dev-user': staffHeader(other) } }));
  expect(theirs.messages.map((message) => message.body).join('\n')).not.toContain(sales.name);

  // they report on their own task from the page
  await page.locator(`[data-task="${mine.id}"]`).click();
  await expect(drawer(page).locator('[data-assignee]')).toContainText('由你负责');
  await expect(drawer(page).getByRole('button', { name: '提交回报' })).toBeDisabled(); // an empty report is not a report
  await drawer(page).getByLabel('回报内容').fill('询价草稿已整理好，尚未发送');
  await drawer(page).getByRole('button', { name: '提交回报' }).click();
  await expect(drawer(page).locator('[data-status]')).toHaveText('已完成');
  await expect(drawer(page).getByRole('button', { name: '复核通过' })).toHaveCount(0);

  // back as the owner: the draft they left is restored
  await as(page, OWNER);
  await expect(draft(page)).toHaveValue('负责人私有草稿');
  await expect(taskCards(page)).toHaveCount(4);
});

test('an empty summary invents nothing; an unsent draft stays unsent; failed evidence cannot be accepted', async ({ page }) => {
  await as(page, OWNER);
  // An empty room shows one empty state, not an empty 已完成 list as well.
  await expect(page.getByRole('complementary', { name: '任务列表' })).toContainText('还没有待处理任务');
  await expect(page.locator('[data-outcome="summary-message"]')).toHaveCount(0);

  const staff = `e2e-room-staff-${tag()}`;
  const fin = `e2e-room-fin-${tag()}`;
  const sales = await employee(page, '销售员工', staff);
  const finance = await employee(page, '财务员工', fin);
  const draftTask = (await post(page, OWNER, `@${sales.name} 请整理询价草稿`)).task!;
  const financeTask = (await post(page, OWNER, `@${finance.name} 请核对预算`)).task!;
  expect((await report(page, staffHeader(staff), draftTask.id, '询价草稿已放在对话里')).status()).toBe(200);

  await as(page, staffHeader(staff));
  await expect(page.locator('[data-outcome="summary"]')).toContainText('请整理询价草稿');
  await expect(page.locator('[data-outcome="summary"]')).not.toContainText('请核对预算');
  await expect(page.locator('[data-outcome="summary"]')).not.toContainText(finance.name);
  await page.locator('[data-outcome="summary-message"]').click();
  await expect(stream(page).locator(`#room-msg-${draftTask.messageId}`)).toBeVisible();

  await as(page, OWNER);
  await page.locator(`[data-task="${draftTask.id}"]`).click();
  await expect(drawer(page).locator('[data-overview]')).toContainText('尚未发送');
  await expect(drawer(page).locator('[data-overview]')).not.toContainText('"subject"');
  await expect(drawer(page).locator('[data-boundary]')).toHaveText('尚未发送');

  expect((await page.request.post(`/api/v1/room/tasks/${draftTask.id}/contract`, {
    data: { criteria: '必须核对金额、供应商和产品编号', clientMessageId: `e2e-contract-${tag()}` },
    headers: { 'x-dev-user': OWNER },
  })).status()).toBe(200);
  expect((await page.request.post(`/api/v1/room/tasks/${draftTask.id}/verify`, {
    data: { body: '改写成通过，金额、供应商、产品编号' },
    headers: { 'x-dev-user': OWNER },
  })).status()).toBe(200);
  await expect.poll(async () => (await tasksOf(page, OWNER)).find((task) => task.id === draftTask.id)?.verification).toBe('failed');
  expect((await tasksOf(page, OWNER)).find((task) => task.id === draftTask.id)?.status).toBe('assigned');
  expect((await tasksOf(page, OWNER)).find((task) => task.id === draftTask.id)?.evidence?.fields.body).toBe('询价草稿已放在对话里');
  await expect(drawer(page).locator('[data-review]')).toHaveCount(0);

  expect((await report(page, staffHeader(staff), draftTask.id, '金额、供应商和产品编号都已核对')).status()).toBe(200);
  expect((await page.request.post(`/api/v1/room/tasks/${draftTask.id}/verify`, {
    headers: { 'x-dev-user': OWNER },
  })).status()).toBe(200);
  await expect.poll(async () => (await tasksOf(page, OWNER)).find((task) => task.id === draftTask.id)?.status).toBe('completed');
  expect((await tasksOf(page, OWNER)).find((task) => task.id === draftTask.id)?.verification).toBe('verified');

  expect((await page.request.post(`/api/v1/room/tasks/${financeTask.id}/ask-input`, { headers: { 'x-dev-user': OWNER } })).status()).toBe(200);
  await page.reload();
  await page.locator(`[data-task="${financeTask.id}"]`).click();
  await page.locator('#outcome-input').fill('   ');
  await page.getByRole('button', { name: '保存补充' }).click();
  await expect(page.locator('#outcome-input-help')).toHaveText('请填写');
  await page.locator('#outcome-input').fill('客户ID C-DEMO-002');
  await page.getByRole('button', { name: '保存补充' }).click();
  await expect.poll(async () => (await tasksOf(page, OWNER)).find((task) => task.id === financeTask.id)?.inputSupplement).toBe('客户ID C-DEMO-002');
  expect(await tasksOf(page, OWNER)).toHaveLength(2);

  expect((await page.request.post(`/api/v1/room/tasks/${financeTask.id}/hold`, {
    data: { toolId: 'crm.contact.read' },
    headers: { 'x-dev-user': OWNER },
  })).status()).toBe(200);
  await page.reload();
  await page.locator(`[data-task="${financeTask.id}"]`).click();
  await expect(drawer(page).locator('[data-blocker]')).toContainText('企业负责人');
  expect((await page.request.post(`/api/v1/room/tasks/${financeTask.id}/release-hold`, {
    data: { clientMessageId: `e2e-release-${tag()}`, toolUsable: true },
    headers: { 'x-dev-user': OWNER },
  })).status()).toBe(409);
  const stillHeld = (await tasksOf(page, OWNER)).find((task) => task.id === financeTask.id);
  expect(stillHeld).toMatchObject({ id: financeTask.id, status: 'waiting', hold: { responsible: '企业负责人', toolId: 'crm.contact.read' } });
  expect(await tasksOf(page, OWNER)).toHaveLength(2);
});

test('an employee that disconnects keeps the same task waiting; the owner reconnects it and resumes that task, never a new one', async ({ page }) => {
  const staff = `e2e-room-staff-${tag()}`;
  const ops = await employee(page, '运营员工', staff);
  await as(page, OWNER);
  await say(page, `@${ops.name} 请核对客户资料`);
  await expect(taskCards(page)).toHaveCount(1);
  const [task] = await tasksOf(page, OWNER);
  expect(task).toMatchObject({ status: 'assigned', employeeId: ops.id });

  // the employee goes offline in the employee module (the client disconnects or the owner pauses it)
  await ok(page.request.post(`/api/v1/employees/${ops.id}/pause`, { headers: { 'x-dev-user': OWNER } }));
  await expect(taskCards(page).first()).toContainText('等待连接', { timeout: 15_000 });
  await expect(taskCards(page)).toHaveCount(1); // not dropped, not re-created
  await expect(stream(page).locator('[data-kind="hold"]')).toContainText('保留为等待连接');
  expect((await tasksOf(page, OWNER)).map((t) => [t.id, t.status, t.waitingReason])).toEqual([[task!.id, 'waiting', '等待连接']]);

  // resuming before the employee is back is refused and changes nothing
  await taskCards(page).first().click();
  await drawer(page).getByRole('button', { name: '恢复任务' }).click();
  await expect(page.getByLabel('指挥室提示')).toHaveText('数字员工还没有重新连接。请先在「数字员工」里恢复它，再恢复这条任务。');
  await expect(drawer(page).locator('[data-status]')).toHaveText('等待连接');

  // the owner reconnects the employee; that alone does not restart anything
  expect((await ok<{ status: string }>(page.request.post(`/api/v1/employees/${ops.id}/resume`, { headers: { 'x-dev-user': OWNER } }))).status).toBe('online');
  await page.reload();
  await expect(taskCards(page).first()).toContainText('等待连接');

  // resuming continues the same task: same id, same source message, still one task
  await taskCards(page).first().click();
  await drawer(page).getByRole('button', { name: '恢复任务' }).click();
  await expect(drawer(page).locator('[data-status]')).toHaveText('进行中');
  await expect(drawer(page).getByRole('button', { name: '恢复任务' })).toHaveCount(0);
  await expect(stream(page).locator('[data-kind="resume"]')).toContainText('同一任务');
  const after = await tasksOf(page, OWNER);
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ id: task!.id, messageId: task!.messageId, status: 'assigned', waitingReason: null });

  // the employee's report lands on that same task and completes it
  expect((await report(page, staffHeader(staff), task!.id, '客户资料已核对')).status()).toBe(200);
  expect((await tasksOf(page, OWNER))[0]).toMatchObject({ id: task!.id, status: 'completed' });
});

test('an async report leaves the SOP draft and the field being edited', async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'x-dev-user': OWNER });
  const staff = `e2e-room-staff-${tag()}`;
  const sales = await employee(page, '销售员工', staff);
  const task = (await post(page, OWNER, `@${sales.name} 请整理询价草稿`)).task!;
  const sopId = `e2e.keep-draft-${tag()}`;
  const step = '保持正在编辑的业务步骤';
  expect((await page.request.post('/api/v1/sop/drafts', {
    data: {
      sopId,
      definition: {
        requiredFields: ['发票号'],
        employeeStatus: 'active',
        graph: { nodes: [{ id: 't', kind: 'trigger', label: '原草稿步骤', ref: 'date:month-end' }], edges: [] },
      },
    },
  })).status()).toBe(200);

  await page.goto('/#brain?tab=sop');
  await page.getByLabel('选择流程').selectOption(sopId);
  const field = page.getByLabel('必填字段');
  const name = page.getByLabel('节点名称');
  await expect(field).toHaveValue('发票号');
  await field.fill(step);
  await name.fill(step);
  await field.evaluate((el) => {
    const mark = window as unknown as { __sopField?: Element; __sopForm?: Element | null };
    mark.__sopField = el;
    mark.__sopForm = el.closest('fieldset');
  });

  expect((await report(page, staffHeader(staff), task.id, '询价草稿已放在对话里，尚未发送')).status()).toBe(200);
  await page.waitForTimeout(1200);

  await expect(field).toHaveValue(step);
  await expect(name).toHaveValue(step);
  await expect(page.getByRole('group', { name: '流程图' })).toContainText('原草稿步骤');
  expect(await page.evaluate(() => {
    const mark = window as unknown as { __sopField?: Element; __sopForm?: Element | null };
    const current = document.querySelector('[aria-label="必填字段"]');
    return current === mark.__sopField && current?.closest('fieldset') === mark.__sopForm;
  })).toBe(true);
});

test('typing right after picking a mention never splits the name from the work (caret race)', async ({ page }) => {
  const staff = `e2e-room-staff-${tag()}`;
  const sales = await employee(page, '销售员工', staff);
  await as(page, OWNER);
  // CI machines are slower than a laptop; throttle the page so a late caret move would land between keystrokes
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const rounds = 6;
  for (let i = 1; i <= rounds; i++) {
    await page.getByRole('button', { name: '@ 提及' }).click();
    await page.getByRole('listbox', { name: '选择数字员工' }).locator(`[data-mention="${sales.id}"]`).click();
    // keys go straight in, with no wait for the picker to settle, as a fast typist would
    await draft(page).pressSequentially(`请整理第${i}份询价草稿`);
    await page.getByRole('button', { name: '发送' }).click();
    await expect(draft(page)).toHaveValue('');
  }
  const tasks = await tasksOf(page, OWNER);
  expect(tasks).toHaveLength(rounds); // every message kept "@name " intact, so each one made a task
  expect(tasks.every((task) => task.employeeId === sales.id)).toBe(true);
});

test('qa-human-work#41: an existing conversation still produces a draft task, and the draft never completes itself', async ({ page }) => {
  const staff = `e2e-room-staff-${tag()}`;
  const sales = await employee(page, '销售员工', staff);
  await post(page, OWNER, '我们先讨论一下这周的供应商');
  const earlier = (await post(page, OWNER, `@${sales.name} 请整理上周的报价对比`)).task!;
  expect((await report(page, staffHeader(staff), earlier.id, '报价对比已放在对话里')).status()).toBe(200);
  await as(page, OWNER);
  await expect(taskCards(page)).toHaveCount(1);
  expect(await stream(page).locator('[data-message]').count()).toBeGreaterThan(0);

  await say(page, `@${sales.name} 请整理询价草稿`);
  await expect(taskCards(page)).toHaveCount(2);
  await expect(stream(page).locator('[data-mine="yes"] [data-open-task]').last()).toBeVisible();
  const draftTask = (await tasksOf(page, OWNER)).find((task) => task.id !== earlier.id);
  expect(draftTask).toMatchObject({ title: '请整理询价草稿', employeeId: sales.id, assigneeUserId: staff, status: 'assigned', followupTo: null });
  // A title that says 草稿 stores an unsent shell. That is not a report, and it does not complete the task.
  expect(draftTask!.evidence).toMatchObject({ fields: { subject: null, body: null }, sent: false });

  const card = page.locator(`[data-task="${draftTask!.id}"]`);
  await expect(card).toContainText('进行中');
  await expect(card).not.toContainText(/已完成|已复核|已回报/);
  await card.click();
  await expect(drawer(page).locator('[data-status]')).toHaveText('进行中');
  await expect(drawer(page).locator('[data-evidence]')).toContainText('还没有回报。');
  await expect(drawer(page).getByRole('button', { name: '复核通过' })).toHaveCount(0);
  await drawer(page).getByRole('button', { name: '关闭' }).click();

  await page.reload();
  await expect(taskCards(page)).toHaveCount(2);
  const after = await tasksOf(page, OWNER);
  expect(after.find((task) => task.id === draftTask!.id)).toMatchObject({ status: 'assigned' });
  expect(after.find((task) => task.id === earlier.id)).toMatchObject({ status: 'completed' });
});

test('qa-outcomes#18 / qa-outcomes#23: a task held for a missing tool resumes the same task only after the tool completes all seven lifecycle steps for that employee', async ({ page }) => {
  const finStaff = `e2e-room-fin-${tag()}`;
  const finance = await employee(page, '财务员工', finStaff);
  const toolId = `e2e.invoice.lookup.${tag()}`;
  const reviewerHeaders = { 'x-dev-user': 'e2e-room-reviewer|reviewer|' };

  await as(page, OWNER);
  await say(page, `@${finance.name} 请查询供应商发票金额`);
  await expect(taskCards(page)).toHaveCount(1);
  const [originalTask] = await tasksOf(page, OWNER);
  expect(originalTask).toMatchObject({ status: 'assigned', employeeId: finance.id });

  // 1) Hold the command-room task for the missing tool; hold records toolId
  expect((await page.request.post(`/api/v1/room/tasks/${originalTask!.id}/hold`, {
    data: { toolId },
    headers: { 'x-dev-user': OWNER },
  })).status()).toBe(200);
  await page.reload();
  await expect(taskCards(page)).toHaveCount(1);
  await expect(taskCards(page).first()).toContainText('等待企业负责人授权');
  await taskCards(page).first().click();
  // Waiting on the owner's authorisation is blocked on a person (#299).
  await expect(drawer(page).locator('[data-status]')).toHaveText('阻塞 · 等待企业负责人授权');
  await expect(drawer(page).locator('[data-blocker]')).toContainText('企业负责人');
  expect((await tasksOf(page, OWNER))[0]).toMatchObject({
    id: originalTask!.id,
    status: 'waiting',
    waitingReason: '等待企业负责人授权',
    hold: { responsible: '企业负责人', toolId },
  });

  // Release-hold is refused before the tool is callable, even if the body claims toolUsable: true
  expect((await page.request.post(`/api/v1/room/tasks/${originalTask!.id}/release-hold`, {
    data: { clientMessageId: `e2e-release-early-${tag()}`, toolUsable: true },
    headers: { 'x-dev-user': OWNER },
  })).status()).toBe(409);

  // 2) Walk the 7-step tool card lifecycle for this tool and employee
  await ok(page.request.post('/api/v1/tools/', {
    headers: { 'x-dev-user': OWNER },
    data: {
      name: '发票查询工具',
      contract: {
        toolId,
        action: 'lookup invoice',
        purpose: 'read invoice amount by lot',
        targetSystem: 'sample-erp',
        effect: 'read',
        input: { type: 'object', properties: { lot: { type: 'string' } }, required: ['lot'] },
        output: { type: 'object', properties: { amount: { type: 'string' } } },
        risk: 'low',
        requiresExactApproval: false,
      },
      acceptanceCases: ['normal', 'missing lot'],
      consumers: [finance.id],
    },
  }));
  await ok(page.request.post(`/api/v1/tools/${toolId}/confirm`, { headers: { 'x-dev-user': OWNER } }));
  await ok(page.request.post(`/api/v1/tools/${toolId}/acquire`, {
    headers: { 'x-dev-user': OWNER },
    data: { route: 'import', artifact: 'script-v1' },
  }));
  await ok(page.request.post(`/api/v1/tools/${toolId}/test`, {
    headers: { 'x-dev-user': OWNER },
    data: { results: { normal: true, 'missing lot': true } },
  }));
  await ok(page.request.post(`/api/v1/tools/${toolId}/release`, { headers: reviewerHeaders }));
  await ok(page.request.post(`/api/v1/tools/${toolId}/deploy`, {
    headers: { 'x-dev-user': OWNER },
    data: { version: '1.0.0', healthy: true, artifact: 'script-v1' },
  }));
  await ok(page.request.post(`/api/v1/tools/${toolId}/install`, {
    headers: { 'x-dev-user': OWNER },
    data: { employeeId: finance.id },
  }));

  // Installed without account binding is still not callable, so release-hold still refuses with 409
  expect((await page.request.post(`/api/v1/room/tasks/${originalTask!.id}/release-hold`, {
    data: { clientMessageId: `e2e-release-unbound-${tag()}` },
    headers: { 'x-dev-user': OWNER },
  })).status()).toBe(409);

  await ok(page.request.post(`/api/v1/tools/${toolId}/bind`, {
    headers: { 'x-dev-user': OWNER },
    data: { employeeId: finance.id, credentialRef: 'kv://finance-invoice-lookup', scope: { projects: ['P-1'] } },
  }));

  // Verify the tool card UI shows all 7 steps completed and available for the employee
  await page.goto('/#tools');
  await page.getByRole('textbox').first().fill(toolId);
  await page.getByRole('button', { name: '打开工具卡' }).click();
  const steps = page.getByRole('list', { name: '工具进度' });
  await expect(steps.locator('li.done')).toHaveCount(7);
  await expect(page.locator('main')).toContainText('就绪：主要使用员工可用');

  // 3) Release the hold; the same task returns to assigned (in progress) and task count stays 1
  expect((await page.request.post(`/api/v1/room/tasks/${originalTask!.id}/release-hold`, {
    data: { clientMessageId: `e2e-release-ok-${tag()}` },
    headers: { 'x-dev-user': OWNER },
  })).status()).toBe(200);

  await as(page, OWNER);
  await expect(taskCards(page)).toHaveCount(1);
  await expect(page.locator(`[data-task="${originalTask!.id}"]`)).toContainText('进行中');
  await page.locator(`[data-task="${originalTask!.id}"]`).click();
  await expect(drawer(page).locator('[data-status]')).toHaveText('进行中');
  await expect(drawer(page).locator('[data-blocker]')).toHaveCount(0);
  await expect(stream(page)).toContainText(`已恢复：${originalTask!.title}`);

  const afterTasks = await tasksOf(page, OWNER);
  expect(afterTasks).toHaveLength(1);
  expect(afterTasks[0]).toMatchObject({
    id: originalTask!.id,
    messageId: originalTask!.messageId,
    status: 'assigned',
    waitingReason: null,
    hold: null,
  });
});

test('a picture sent in the room shows in the conversation; what people write keeps its line breaks, lists and links', async ({ page }) => {
  await as(page, OWNER);
  // A 2×2 PNG.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4nGP8z8Dwn4GBgYGJAQoAAAxEAQMr0e2bAAAAAElFTkSuQmCC', 'base64');
  await page.locator('[data-room-file-input]').setInputFiles({ name: '设计稿.png', mimeType: 'image/png', buffer: png });
  await expect(page.locator('[data-pending-file="设计稿.png"]')).toHaveAttribute('data-state', 'ready');
  await draft(page).fill('看下设计：\n- 首页\n- 指挥室\n详见 https://example.com/design');
  await draft(page).press('Enter');
  await expect(draft(page)).toHaveValue('');

  const card = stream(page).locator('[data-image]').last();
  await expect(card).toContainText('设计稿.png');
  const shot = card.locator('img');
  await expect(shot).toBeVisible();
  await expect.poll(() => shot.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(2);
  await card.locator('.room-image-shot').click();
  await expect(page.locator('.room-file-preview img')).toBeVisible();
  await page.locator('.room-file-preview').getByRole('button', { name: '关闭' }).click();

  const message = stream(page).locator('[data-mine="yes"]').filter({ has: page.locator('[data-image]') }).last();
  await expect(message.locator('.rich-text ul li')).toHaveText(['首页', '指挥室']);
  await expect(message.locator('.rich-text a[href="https://example.com/design"]')).toBeVisible();
  if (process.env.ROOM_SHOTS) await message.screenshot({ path: process.env.ROOM_SHOTS.replace('.png', '-picture.png') });
});

test('the group list never draws one section over another, however many groups and employees there are', async ({ page }) => {
  const staff = `e2e-room-staff-${tag()}`;
  for (const label of ['开发', '运营', '财务', '销售', '客服']) await employee(page, label, staff);
  for (let i = 0; i < 6; i++) {
    await ok(page.request.post('/api/v1/room/rooms', { data: { name: `项目群${i}${tag()}`, purpose: '' }, headers: { 'x-dev-user': OWNER } }));
  }
  await page.setViewportSize({ width: 1280, height: 600 });
  await as(page, OWNER);
  const blocks = page.locator('.room-list-scroll > *');
  await expect(page.locator('.room-list-scroll .room-list-item').nth(8)).toBeAttached();
  const boxes = await blocks.evaluateAll((els) => els.map((el) => {
    const r = el.getBoundingClientRect();
    return { tag: el.tagName, top: r.top, bottom: r.bottom, content: el.scrollHeight };
  }));
  for (let i = 1; i < boxes.length; i++) {
    expect(boxes[i]!.top, `block ${i} (${boxes[i]!.tag}) starts below the one before`).toBeGreaterThanOrEqual(boxes[i - 1]!.bottom - 1);
  }
  // Each list is as tall as its rows: none is squeezed so its rows spill over the next section.
  for (const box of boxes) expect(box.bottom - box.top).toBeGreaterThanOrEqual(box.content - 1);
  if (process.env.ROOM_SHOTS) await page.locator(".room-list").screenshot({ path: process.env.ROOM_SHOTS.replace(".png", "-list.png") });
});

test('the conversation pane is wider than the task board at 1440 and 1024; the board stacks below on a phone', async ({ page }) => {
  await as(page, OWNER);
  const chat = page.locator('.room-chat');
  const board = page.locator('.room-tasks');
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    const chatBox = await chat.boundingBox();
    const boardBox = await board.boundingBox();
    expect(chatBox, `${width} chat`).toBeTruthy();
    expect(boardBox, `${width} board`).toBeTruthy();
    expect(chatBox!.width, `${width} conversation vs board`).toBeGreaterThan(boardBox!.width);
    if (width === 1440) {
      expect(chatBox!.width / (chatBox!.width + boardBox!.width), '1440 conversation share of the main grid').toBeGreaterThanOrEqual(0.6);
    }
    // From 801 to 1200px the board is clamp(240px, 28vw, 320px) so the composer keeps its buttons (#295).
    expect(boardBox!.width).toBeGreaterThanOrEqual(width <= 1200 ? 240 : 320);
    expect(boardBox!.width).toBeLessThanOrEqual(360);
    // The composer starts at one line so the conversation keeps the height (#285), and grows with the draft.
    const empty = await draft(page).evaluate((el) => el.getBoundingClientRect().height);
    expect(empty).toBeGreaterThanOrEqual(32);
    expect(empty).toBeLessThan(48);
    await draft(page).fill(['一', '二', '三', '四', '五'].join('\n'));
    expect(await draft(page).evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(empty + 40);
    await draft(page).fill('');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await page.setViewportSize({ width: 375, height: 812 });
  const phoneChat = await chat.boundingBox();
  const phoneBoard = await board.boundingBox();
  expect(phoneBoard!.y).toBeGreaterThan((phoneChat!.y + phoneChat!.height) - 8);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  // On a phone the board is not a scroll box of its own: a swipe on the task list (even one a pixel taller than its
  // box after rounding) must reach the page, or the page freezes under the finger there.
  const boardScroll = await board.evaluate((el) => {
    const style = getComputedStyle(el);
    return { overflowY: style.overflowY, overscroll: style.overscrollBehaviorY };
  });
  expect(boardScroll).toEqual({ overflowY: 'visible', overscroll: 'auto' });
});

test('on a phone the group bar stays inside its box and the composer keeps File, @ Mention and Send whole on one line', async ({ page }) => {
  const dev = await employee(page, '开发', 'e2e-staff-dev');
  const created = await ok<{ room: { id: string } }>(page.request.post('/api/v1/room/rooms', {
    data: { name: `super agent开发群${tag()}`, purpose: 'Super Agent 产品开发、界面优化和上线协调，以及各种上线前的检查', employeeIds: [dev.id] },
    headers: { 'x-dev-user': OWNER },
  }));
  await ok(page.request.post('/api/v1/room/messages', { data: { roomId: created.room.id, body: '手机版看一下', clientMessageId: `e2e-${tag()}` }, headers: { 'x-dev-user': OWNER } }));
  await as(page, OWNER);
  await page.locator(`.room-list-item`, { hasText: 'super agent开发群' }).first().click();
  await expect(page.locator(`.room-title-row[data-room="${created.room.id}"]`)).toBeVisible();
  await expect(page.locator('.room-head .room-filters')).toBeVisible();
  for (const width of [320, 375, 414, 800]) {
    await page.setViewportSize({ width, height: 800 });
    const m = await page.evaluate(() => {
      const head = document.querySelector('.room .room-head')!.getBoundingClientRect();
      const outside = [...document.querySelectorAll('.room .room-head *')].filter((el) => {
        const b = el.getBoundingClientRect();
        return b.width > 0 && (b.left < head.left - 0.5 || b.right > head.right + 0.5 || b.top < head.top - 0.5 || b.bottom > head.bottom + 0.5);
      }).map((el) => el.className);
      const bar = document.querySelector('.room .room-composer-bar')!;
      const buttons = [...bar.querySelectorAll(':scope > button')].map((el) => el.getBoundingClientRect());
      const box = bar.getBoundingClientRect();
      return {
        outside,
        oneLine: Math.max(...buttons.map((b) => b.top + b.height / 2)) - Math.min(...buttons.map((b) => b.top + b.height / 2)) < 2,
        inside: buttons.every((b) => b.left >= box.left - 0.5 && b.right <= box.right + 0.5),
        whole: [...bar.querySelectorAll(':scope > button')].every((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().height < 50),
        hint: getComputedStyle(bar.querySelector(':scope > span')!).display,
        pageW: document.documentElement.scrollWidth,
      };
    });
    expect(m.outside, `${width}: nothing sticks out of the group bar`).toEqual([]);
    expect(m.oneLine, `${width}: composer buttons on one line`).toBe(true);
    expect(m.inside, `${width}: composer buttons inside the composer`).toBe(true);
    expect(m.whole, `${width}: button words whole`).toBe(true);
    expect(m.hint, `${width}: keyboard hint hidden on a phone`).toBe('none');
    expect(m.pageW).toBeLessThanOrEqual(width);
  }
  // Desktop keeps the one-row bar and the keyboard hint.
  await page.setViewportSize({ width: 1280, height: 800 });
  const titleTop = await page.locator('.room-head .room-title-row').evaluate((el) => el.getBoundingClientRect().top);
  const filtersTop = await page.locator('.room-head .room-filters').evaluate((el) => el.getBoundingClientRect().top);
  expect(Math.abs(filtersTop - titleTop)).toBeLessThan(20);
  await expect(page.locator('.room-composer-bar > span')).toBeVisible();
});

test.describe('T-21 screenshots', () => {
  test.skip(!process.env.T21_SHOTS, 'set T21_SHOTS=1 to capture command-room layout screenshots');

  async function shoot(page: Page, lang: 'zh' | 'en') {
    mkdirSync(T21_DIR, { recursive: true });
    await as(page, OWNER);
    for (const [width, height, tag] of [[1440, 900, '1440'], [1024, 768, '1024'], [375, 812, '375']] as const) {
      await page.setViewportSize({ width, height });
      await expect(page.locator('.room-chat')).toBeVisible();
      await page.screenshot({ path: resolve(T21_DIR, `t21-room-${tag}-${lang}.png`), fullPage: true });
    }
  }

  test('zh 1440, 1024 and 375', async ({ page }) => {
    await shoot(page, 'zh');
  });

  test.describe('en', () => {
    test.use({ lang: 'en' });
    test('en 1440, 1024 and 375', async ({ page }) => {
      await shoot(page, 'en');
    });
  });
});

test('the board puts what needs a person in its own lane, never under 进行中; retry sends the same task again', async ({ page }) => {
  const staff = `e2e-room-lanes-${tag()}`;
  const dev = await employee(page, '开发员工', staff);
  await as(page, OWNER);
  await say(page, `@${dev.name} 请整理本周的需求清单`);
  await say(page, `@${dev.name} 请登录 GitHub 并克隆仓库`);
  await expect(taskCards(page)).toHaveCount(2);
  const tasks = await tasksOf(page, OWNER);
  const login = tasks.find((task) => task.title.includes('GitHub'))!;
  expect((await report(page, staffHeader(staff), login.id, '没有做成：GitHub 需要用 Google 账号登录，这一步只能由人来做。')).status()).toBe(200);

  const attention = page.locator('[data-lane="attention"]');
  const open = page.locator('[data-lane="open"]');
  await expect(attention.locator(`[data-task="${login.id}"]`)).toContainText('未完成', { timeout: 15_000 });
  await expect(attention.locator('h3')).toContainText('需要你处理');
  await expect(open.locator('[data-task]')).toHaveCount(1);
  await expect(open).not.toContainText('未完成');
  // The lane that needs a person comes first.
  const [attentionBox, openBox] = [await attention.boundingBox(), await open.boundingBox()];
  expect(attentionBox!.y).toBeLessThan(openBox!.y);

  await attention.locator(`[data-task="${login.id}"]`).click();
  await drawer(page).getByRole('button', { name: '重试' }).click();
  await expect(stream(page)).toContainText(`重试 T-${login.no}`);
  await expect(stream(page)).toContainText('开始重试', { timeout: 15_000 });
  // Super Agent sends the same task again (no new task); with no computer here it stays where it was.
  await expect(taskCards(page)).toHaveCount(2);
});

test('a one-to-one chat with an employee has no Super Agent: "在吗" goes to the employee and nobody else answers', async ({ page }) => {
  const staff = `e2e-room-dm-${tag()}`;
  const dev = await employee(page, '私聊员工', staff);
  await as(page, OWNER);
  await page.locator(`[data-employee-option="${dev.id}"]`).click();
  await expect(page.locator(`[data-direct-employee="${dev.id}"]`)).toBeVisible();
  await expect(page.locator('.room-faces .is-agent')).toHaveCount(0);
  const roomId = (await page.locator(`[data-direct-employee="${dev.id}"]`).getAttribute('data-room'))!;
  await say(page, '在吗');
  // Said to the employee, who answers it on its computer: conversation, not a task on the board.
  await expect.poll(async () => (await ok<{ tasks: Array<{ turn?: string }> }>(page.request.get(`/api/v1/room/tasks?roomId=${roomId}`, { headers: { 'x-dev-user': OWNER } }))).tasks.filter((task) => task.turn === 'chat').length).toBe(1);
  await expect(taskCards(page)).toHaveCount(0);
  await say(page, '你觉得首页标题怎么样？');
  await expect.poll(async () => (await ok<{ tasks: Array<{ turn?: string }> }>(page.request.get(`/api/v1/room/tasks?roomId=${roomId}`, { headers: { 'x-dev-user': OWNER } }))).tasks.filter((task) => task.turn === 'chat').length).toBe(2);
  await expect(taskCards(page)).toHaveCount(0);
  // A clear instruction is a task from the start.
  await say(page, '把首页标题改成新品上市');
  await expect(taskCards(page)).toHaveCount(1);
  await page.waitForTimeout(1500);
  await expect(stream(page).locator('[data-author="super-agent"], [data-kind="reply"]')).toHaveCount(0);
  await expect(stream(page)).not.toContainText('超级智能体');
  // What the platform has to say here (the task was cancelled) is a plain system line: Super Agent is not in this chat.
  await taskCards(page).first().click();
  await drawer(page).getByRole('button', { name: '取消任务' }).click();
  await expect(stream(page).locator('[data-kind="cancel"]')).toHaveText(/已取消：把首页标题改成新品上市/);
  await expect(stream(page).locator('[data-kind="cancel"]')).toHaveAttribute('data-author', 'system');
  await expect(stream(page).locator('[data-author="super-agent"]')).toHaveCount(0);
  await expect(stream(page).locator('.is-system-note .room-msg-avatar')).toHaveCount(0);
  await expect(stream(page)).not.toContainText('超级智能体');
  await expect(stream(page)).not.toContainText('Super Agent');
  await page.locator('[data-side-tab="members"]').click();
  await expect(page.locator('[data-agent="super-agent"]')).toHaveCount(0);
});
