import { describe, expect, it } from 'vitest';
import { lastSeenText, removeQuestion } from './link-devices';
import { takeOverChoices } from './OwnEmployee';

describe('removing a computer', () => {
  const device = { name: 'pc-hp-02', capabilities: { roomAssignments: [{ employeeId: 'e1', projectId: 'p1' }, { employeeId: 'e1', projectId: 'p2' }, { employeeId: 'e2', projectId: 'p1' }] } };
  it('says what happens to the employees on it', () => {
    const text = removeQuestion(device, new Map([['e1', '运营'], ['e2', '财务']]), 'zh');
    expect(text).toContain('移除「pc-hp-02」');
    expect(text).toContain('@运营、@财务');
    expect(text).toContain('已下线');
    expect(removeQuestion({ name: 'x', capabilities: {} }, new Map(), 'zh')).toContain('没有数字员工');
  });
  it('tells when Link was last heard from', () => {
    const now = Date.parse('2026-12-14T10:00:00Z');
    expect(lastSeenText(null, 'zh', now)).toBeNull();
    expect(lastSeenText(now - 20_000, 'zh', now)).toBe('刚刚');
    expect(lastSeenText(now - 5 * 60_000, 'zh', now)).toBe('5 分钟前');
    expect(lastSeenText(now - 3 * 3_600_000, 'en', now)).toBe('3 h ago');
  });
});

describe('taking over offline employees', () => {
  const employees = [
    { id: 'a', name: 'A', ownerUserId: 'me', retired: { from: 'old' } },
    { id: 'b', name: 'B', ownerUserId: 'other', retired: { from: 'old' } },
    { id: 'c', name: 'C', ownerUserId: 'me', retired: { from: 'old', takenOverBy: 'x' } },
    { id: 'd', name: 'D', ownerUserId: 'me' },
  ];
  it('offers a member their own retired employees not yet taken over', () => {
    expect(takeOverChoices({ viewer: { userId: 'me' }, employees }).map((e) => e.id)).toEqual(['a']);
  });
  it('offers an owner every retired employee not yet taken over', () => {
    expect(takeOverChoices({ viewer: { userId: 'boss', owner: true }, employees }).map((e) => e.id)).toEqual(['a', 'b']);
    expect(takeOverChoices(null)).toEqual([]);
  });
});
