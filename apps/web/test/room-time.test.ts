import { describe, expect, it } from 'vitest';
import { messageTime } from '../src/pages/room-time';

const now = new Date(2026, 11, 6, 12, 30, 0);

describe('the time beside a command room message', () => {
  it('a message from today shows its time alone', () => {
    expect(messageTime(new Date(2026, 11, 6, 9, 5, 7).toISOString(), 'zh', now)?.short).toBe('09:05');
  });

  it('a message from another day says which day; from another year, the year too', () => {
    expect(messageTime(new Date(2026, 11, 5, 17, 13, 0).toISOString(), 'zh', now)?.short).toBe('12月5日 17:13');
    expect(messageTime(new Date(2025, 2, 1, 8, 0, 0).toISOString(), 'zh', now)?.short).toBe('2025年3月1日 08:00');
    expect(messageTime(new Date(2026, 11, 5, 17, 13, 0).toISOString(), 'en', now)?.short).toMatch(/5 Dec.* 17:13/);
  });

  it('the full time, to the second, is kept for the tooltip', () => {
    expect(messageTime(new Date(2026, 11, 6, 9, 5, 7).toISOString(), 'zh', now)?.full).toContain('09:05:07');
  });

  it('a message from before times were kept shows nothing', () => {
    expect(messageTime(undefined, 'zh', now)).toBeNull();
    expect(messageTime('not a time', 'zh', now)).toBeNull();
  });
});
