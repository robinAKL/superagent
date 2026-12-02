import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { draftStorageKey } from './CommandRoomPage';
import { chooseRoom, DEFAULT_ROOM_ID, RoomSwitcher, roomLabel, shortDuty, type RoomGroup } from './RoomGroups';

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
});
