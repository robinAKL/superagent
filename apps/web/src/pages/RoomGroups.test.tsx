import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { draftStorageKey } from './CommandRoomPage';
import { chatMatches, chatOrder, chooseRoom, DEFAULT_ROOM_ID, presenceLabel, RoomList, RoomSwitcher, roomLabel, shortDuty, standsFor, type DirectChat, type RoomGroup } from './RoomGroups';

const group = (id: string, name: string, extra: Partial<RoomGroup> = {}): RoomGroup => ({
  id, name, purpose: '', isDefault: id === DEFAULT_ROOM_ID, allEmployees: id === DEFAULT_ROOM_ID, employees: [], memberUserIds: [],
  createdByUserId: 'u', createdAt: '2026-12-01T00:00:00Z', archivedAt: null, canManage: false, ...extra,
});

describe('command room groups', () => {
  it('cuts an employee duty to its first clause and a few words for the group sheet', () => {
    expect(shortDuty('从网上寻找客户')).toBe('从网上寻找客户');
    expect(shortDuty('Validate order configuration and pricing, accept orders to create deposit invoice drafts.'))
      .toBe('Validate order configura…');
    expect(shortDuty('校验订单配置和价格。接单并创建定金发票')).toBe('校验订单配置和价格');
  });

  it('opens the group last used while it is still listed, otherwise the company room', () => {
    const rooms = [group(DEFAULT_ROOM_ID, '公司总群'), group('room-2', '官网改版')];
    expect(chooseRoom(rooms, 'room-2')).toBe('room-2');
    expect(chooseRoom(rooms, 'room-9')).toBe(DEFAULT_ROOM_ID);
    expect(chooseRoom(rooms, null)).toBe(DEFAULT_ROOM_ID);
    expect(chooseRoom([], 'room-2')).toBe(DEFAULT_ROOM_ID);
  });

  it('names the company room in the reader\'s language and other groups by their own name', () => {
    expect(roomLabel(group(DEFAULT_ROOM_ID, '公司总群'), 'en')).toBe('Company room');
    expect(roomLabel(group('room-2', '官网改版'), 'en')).toBe('官网改版');
  });

  it('keeps a draft per group', () => {
    expect(draftStorageKey('u1', 'room-2')).not.toBe(draftStorageKey('u1', DEFAULT_ROOM_ID));
    expect(draftStorageKey('u1')).toBe(draftStorageKey('u1', DEFAULT_ROOM_ID));
  });

  it('shows settings only to someone who may manage the open group', () => {
    const rooms = [group(DEFAULT_ROOM_ID, '公司总群'), group('room-2', '官网改版', { canManage: true })];
    const noop = () => {};
    const managed = renderToStaticMarkup(<RoomSwitcher rooms={rooms} current="room-2" canCreate lang="zh" onSelect={noop} onCreate={noop} onSettings={noop} />);
    expect(managed).toContain('官网改版');
    expect(managed).toContain('群设置');
    const company = renderToStaticMarkup(<RoomSwitcher rooms={rooms} current={DEFAULT_ROOM_ID} canCreate lang="zh" onSelect={noop} onCreate={noop} onSettings={noop} />);
    expect(company).toContain('公司总群');
    expect(company).not.toContain('群设置');
  });

  const chat = (id: string, name: string, extra: Partial<DirectChat> = {}, employee: Partial<DirectChat['employee']> = {}): DirectChat => ({
    employee: { id, name, duty: '', status: 'active', ownerUserId: `owner-${id}`, ...employee }, roomId: null, last: null, ...extra,
  });
  const owners = new Map([['owner-emp-a', '王芳'], ['owner-emp-b', '李雷']]);

  it('lists the groups and then every digital employee, each with the person it stands for and whether it is online', () => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      <RoomList rooms={[group(DEFAULT_ROOM_ID, '公司总群')]} current={DEFAULT_ROOM_ID} canCreate lang="zh" onSelect={noop} onCreate={noop}
        owners={owners} viewerId="owner-emp-b"
        chats={[chat('emp-a', '销售小助手', {}, { duty: '从网上寻找客户。整理线索' }), chat('emp-b', '开发员工', {}, { status: 'offline' })]} />,
    );
    expect(html).toContain('群聊');
    expect(html).toContain('数字员工');
    expect(html).toContain('data-employee-option="emp-a"');
    expect(html).toContain('代表 王芳');
    expect(html).toContain('代表 李雷（我）');
    expect(html).toContain('在线 · 从网上寻找客户');
    expect(html).toContain('离线');
    expect(html).toContain('搜索群或数字员工');
    expect(html.indexOf('公司总群')).toBeLessThan(html.indexOf('销售小助手'));
  });

  it('finds employees by name, duty or the person they stand for, and lists the latest chats first', () => {
    const a = chat('emp-a', '销售小助手', {}, { duty: 'Find customers online' });
    const b = chat('emp-b', '开发员工', { roomId: 'room-5', last: { seq: 9, author: 'user-1', preview: '好的' } });
    expect(chatMatches(a, owners, '销售')).toBe(true);
    expect(chatMatches(a, owners, 'customers')).toBe(true);
    expect(chatMatches(a, owners, '王芳')).toBe(true);
    expect(chatMatches(a, owners, '李雷')).toBe(false);
    expect(chatMatches(a, owners, '  ')).toBe(true);
    expect(chatOrder([a, b]).map((item) => item.employee.id)).toEqual(['emp-b', 'emp-a']);
    // An unknown owner is shown by id rather than hidden.
    expect(standsFor(chat('emp-x', 'X'), owners, null, 'en')).toBe('Represents owner-emp-x');
    expect(presenceLabel('active', 'en')).toBe('Online');
    expect(presenceLabel('unconnected', 'zh')).toBe('未连接电脑');
  });

  it('reopens a chat that was open last, like a group', () => {
    expect(chooseRoom([group(DEFAULT_ROOM_ID, '公司总群'), { id: 'room-5' }], 'room-5')).toBe('room-5');
  });
});
