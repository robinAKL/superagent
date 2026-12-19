// Composer @-mention helpers for the group chat, ported from Agent Room
// (agent-room apps/web/src/lib/mentions.ts): which query the caret is in,
// who the picker offers, and what gets inserted.

export interface MentionLookup {
  /** Index of the "@". */
  start: number;
  /** Caret position; the query runs from start + 1 to here. */
  end: number;
  /** Lower-cased text typed after the "@". */
  query: string;
}

/**
 * The @-query the caret is in, or null. The "@" must start a token (line
 * start, whitespace or an opening bracket) so an email never opens the
 * picker. A query with spaces stays open only while it still starts a name.
 */
export function mentionQueryAt(value: string, caret: number, names: readonly string[] = []): MentionLookup | null {
  const before = value.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && !/[\s([{（【]/.test(before[at - 1]!)) return null;
  const raw = before.slice(at + 1);
  if (/[\n\r]/.test(raw)) return null;
  const query = raw.toLowerCase();
  if (/\s/.test(raw) && !names.some((name) => name.toLowerCase().startsWith(query))) return null;
  return { start: at, end: caret, query };
}

/** Names that start with the query first, then names that contain it; agents before people. */
export function mentionCandidates<T extends { displayName: string; kind?: string }>(
  people: readonly T[],
  query: string,
  limit = 8,
): T[] {
  const q = query.toLowerCase();
  const seen = new Set<string>();
  const hits: { person: T; rank: number; index: number }[] = [];
  people.forEach((person, index) => {
    const lower = person.displayName.trim().toLowerCase();
    if (!lower || seen.has(lower) || !lower.includes(q)) return;
    seen.add(lower);
    hits.push({ person, rank: (lower.startsWith(q) ? 0 : 2) + (person.kind === 'agent' ? 0 : 1), index });
  });
  return hits
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .slice(0, limit)
    .map((h) => h.person);
}

/** Replace the active query with "@Name " and say where the caret goes. */
export function insertMentionText(text: string, lookup: MentionLookup, name: string): { text: string; caret: number } {
  const before = text.slice(0, lookup.start);
  const after = text.slice(lookup.end).replace(/^\s*/, '');
  const mention = `@${name} `;
  return { text: `${before}${mention}${after}`, caret: before.length + mention.length };
}
