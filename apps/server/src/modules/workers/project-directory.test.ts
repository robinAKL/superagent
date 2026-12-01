/** The folder a Link project works in is chosen on the computer: Link reports its full path, the server only keeps it. */
import { describe, expect, it } from 'vitest';
import { cleanCapabilities } from './registry.js';

describe('Link project folder path', () => {
  it('keeps the full path Link reports next to the folder name', () => {
    const { projects } = cleanCapabilities({ projects: [
      { id: 'p1', name: '销售获客', agent: 'codex', directory: 'C:\\Users\\pc-hp-01\\销售获客' },
    ] });
    expect(projects).toEqual([{ id: 'p1', name: '销售获客', agent: 'codex', directory: 'C:\\Users\\pc-hp-01\\销售获客' }]);
  });

  it('accepts a project from an older Link that sends only the folder name', () => {
    expect(cleanCapabilities({ projects: [{ id: 'p1', name: 'repo', agent: 'claude-code' }] }).projects)
      .toEqual([{ id: 'p1', name: 'repo', agent: 'claude-code' }]);
  });

  it('drops a path that is not a plain line of text or is too long, and keeps the project', () => {
    const { projects } = cleanCapabilities({ projects: [
      { id: 'a', name: 'a', agent: 'codex', directory: 'C:\\x\nInjected line' },
      { id: 'b', name: 'b', agent: 'codex', directory: 'C:\\' + 'x'.repeat(600) },
      { id: 'c', name: 'c', agent: 'codex', directory: 42 },
      { id: 'd', name: 'd', agent: 'codex', directory: '   ' },
    ] });
    expect(projects).toEqual(['a', 'b', 'c', 'd'].map((id) => ({ id, name: id, agent: 'codex' })));
  });
});
