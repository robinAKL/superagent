import { test, expect } from './fixtures.js';

test.use({ lang: null });

test('command room defaults to English and switches system copy live', async ({ page }) => {
  expect((await page.request.post('/__e2e/room/reset')).ok()).toBe(true);
  const worker = await page.request.post('/api/v1/employees/', {
    data: { name: 'LanguageAnalyst', duty: 'Review source material', prompt: 'Review material', ownerUserId: 'e2e-owner' },
  });
  expect(worker.ok()).toBe(true);
  await page.goto('/#room');
  const room = page.getByRole('region', { name: 'Command room', exact: true });
  // The page title and the groups sit in the group list down the left (chat-app layout); the rest is the open group.
  const interfaceCopy = page.locator('.room-list-head, .room-list-search').or(room.locator('.page-head, .exec-grid, .exec-drawer'));
  // Agent confirmations (in the task column) carry user data written by other specs; they are not interface copy.
  const expectEnglishCopy = () => expect.poll(() => interfaceCopy.evaluateAll((sections) => sections.map((live) => {
    const section = live.cloneNode(true) as Element;
    section.querySelectorAll('.exec-approvals').forEach((approvals) => approvals.remove());
    return section;
  }).map((section) => [
    section.textContent,
    ...Array.from(section.querySelectorAll('[aria-label], [placeholder]'), (element) =>
      [element.getAttribute('aria-label'), element.getAttribute('placeholder')].join(' ')),
  ].join(' ')).join(' '))).not.toMatch(/\p{Script=Han}/u);
  await expect(page.locator('.room-list').getByRole('heading', { name: 'Command room', level: 1 })).toBeVisible();
  // Agent confirmations appear only while an agent is waiting (prototype); other specs may leave some behind.
  await expect(room.getByRole('heading', { name: 'Conversation' })).toBeVisible();
  await expect(room.getByRole('heading', { name: 'Tasks' })).toBeVisible();
  // UX plan step 5: the header keeps the team and workflows; super agent setup lives under Admin settings.
  await expect(room.getByRole('button', { name: 'Workflows' })).toBeVisible();
  await expect(room.getByText('No open tasks')).toBeVisible();
  await expect(room.getByRole('button', { name: 'Send', exact: true })).toBeEnabled();
  const textbox = room.getByRole('textbox', { name: 'Message the command room' });
  await expect(textbox).toHaveAttribute('placeholder', 'Write a message or @mention a digital employee to assign work.');
  // Confirmation summaries are user data and may already exist when other specs run first.
  await expectEnglishCopy();

  await textbox.fill('@LanguageAnalyst Review source material');
  await textbox.press('Enter');
  await expect(room.getByText('Assigned to @LanguageAnalyst. The employee is offline and the task is waiting for a connection.')).toBeVisible();
  await room.getByRole('button', { name: 'View task', exact: true }).first().click();
  const details = room.getByRole('complementary', { name: 'Task details' });
  await expect(details.getByText('Waiting for connection')).toBeVisible();
  await expect(details.getByText('Prompt snapshot')).toBeVisible();
  await expect(details.getByRole('button', { name: 'Save criteria' })).toBeVisible();
  await expectEnglishCopy();
  await details.getByRole('button', { name: 'Close' }).click();

  await textbox.fill('请保留这条原始消息');
  await textbox.press('Enter');
  await expect(room.getByText('请保留这条原始消息', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '中文', exact: true }).click();
  await expect(page.getByRole('heading', { name: '指挥室', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '共享协作记录' })).toBeVisible();
  await page.getByRole('button', { name: 'EN', exact: true }).click();
  await expect(room.getByRole('heading', { name: 'Conversation' })).toBeVisible();
  await expect(room.getByText('请保留这条原始消息', { exact: true })).toBeVisible();
  await page.reload();
  await expect(textbox).toHaveAttribute('placeholder', 'Write a message or @mention a digital employee to assign work.');
});
