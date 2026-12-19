import { describe, expect, it } from 'vitest';
import { insertMentionText, mentionCandidates, mentionQueryAt } from './groupMentions';

const people = [
  { id: '1', displayName: 'Robin', kind: 'human' },
  { id: '2', displayName: 'Claude Code', kind: 'agent' },
  { id: '3', displayName: '小李', kind: 'human' },
  { id: '4', displayName: 'Codex', kind: 'agent' },
];
const names = people.map((p) => p.displayName);

describe('group composer mentions', () => {
  it('opens on a token-start @ and not inside an email', () => {
    expect(mentionQueryAt('hi @cl', 6, names)).toEqual({ start: 3, end: 6, query: 'cl' });
    expect(mentionQueryAt('@', 1, names)?.query).toBe('');
    expect(mentionQueryAt('a@b.com', 7, names)).toBeNull();
    expect(mentionQueryAt('你好 @小', 5, names)?.query).toBe('小');
  });
  it('keeps spaced names open only while they still prefix a name', () => {
    expect(mentionQueryAt('@claude c', 9, names)?.query).toBe('claude c');
    expect(mentionQueryAt('@claude please', 14, names)).toBeNull();
    expect(mentionQueryAt('@cl\nx', 5, names)).toBeNull();
  });
  it('ranks prefix matches first, agents before people', () => {
    expect(mentionCandidates(people, '').map((p) => p.displayName)).toEqual(['Claude Code', 'Codex', 'Robin', '小李']);
    expect(mentionCandidates(people, 'co').map((p) => p.displayName)).toEqual(['Codex', 'Claude Code']);
  });
  it('replaces the query with "@Name " and places the caret after it', () => {
    const text = 'please @cl do this';
    const lookup = mentionQueryAt(text, 10, names)!;
    expect(insertMentionText(text, lookup, 'Claude Code')).toEqual({
      text: 'please @Claude Code do this',
      caret: 20,
    });
  });
});
