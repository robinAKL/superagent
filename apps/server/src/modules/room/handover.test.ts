import { expect, it } from 'vitest';
import { CommandRoom, type EmployeeRef } from './room.js';

it('an employee handed to a new owner takes its unfinished tasks along; finished ones stay', () => {
  const employees: EmployeeRef[] = [{ id: 'emp-sales', name: '销售获客', ownerUserId: 'hello', status: 'active' }];
  const room = new CommandRoom(() => employees);
  const post = (body: string, id: string) => room.post({ roomId: 'room-1', tenantId: 't', authorUserId: 'hello', authorRoles: ['owner'], body, clientMessageId: id }).task!;
  const open = post('@销售获客 列下你文件夹的文件', 'a');
  const done = post('@销售获客 整理客户名单', 'b');
  room.report(done.id, 'hello', '名单已整理好', 'r1');

  employees[0]!.ownerUserId = 'robin';
  expect(room.handOver('emp-sales', 'robin')).toBe(1);
  const robin = { userId: 'robin', roles: ['employee' as const], projectScopes: [] };
  // Robin now sees the employee and the task that is still open, and can report on it.
  expect(room.roster(robin).map((employee) => employee.id)).toEqual(['emp-sales']);
  expect(room.listTasks(robin).map((task) => task.id)).toEqual([open.id]);
  expect(room.handOver('emp-sales', 'robin')).toBe(0);
});
