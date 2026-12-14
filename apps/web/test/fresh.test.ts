import { expect, it, vi } from 'vitest';
import { entryOf, watchForNewVersion } from '../src/fresh';

const page = (name: string) => `<html><head><script type="module" crossorigin src="/assets/index-${name}.js"></script></head></html>`;

it('reads the built entry script from a page', () => {
  expect(entryOf(page('Abc123'))).toBe('/assets/index-Abc123.js');
  expect(entryOf('<script type="module" src="/src/main.tsx"></script>')).toBeNull();
});

it('a tab running an older build reloads once it is in the background, and not while it is in use', async () => {
  const listeners: Record<string, () => void> = {};
  let served = page('old');
  const reload = vi.fn();
  const doc = { documentElement: { outerHTML: page('old') }, visibilityState: 'visible', addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; } };
  const win = {
    document: doc, location: { reload }, setInterval: () => 0,
    addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; },
    fetch: async () => ({ ok: true, text: async () => served }),
  } as unknown as Window;
  watchForNewVersion(win);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  listeners.visibilitychange!();
  await settle();
  expect(reload).not.toHaveBeenCalled(); // same build

  served = page('new');
  listeners.visibilitychange!();
  await settle();
  expect(reload).not.toHaveBeenCalled(); // new build, but the person is looking at the tab

  doc.visibilityState = 'hidden';
  listeners.visibilitychange!();
  expect(reload).toHaveBeenCalledTimes(1);
  // Going to another page of the app also loads the new build.
  doc.visibilityState = 'visible';
  listeners.hashchange!();
  expect(reload).toHaveBeenCalledTimes(2);
});
