/**
 * A tab left open keeps running the app it loaded, however many versions were deployed since: its owner then sees
 * screens that were already fixed. This asks the server which app it serves now, and when that differs the tab
 * reloads at a moment nothing is lost: while it is in the background, or when the person moves to another page.
 */
const CHECK_MS = 5 * 60_000;

/** The entry script a page names: the built file's name changes with every build. */
export function entryOf(html: string): string | null {
  return /<script[^>]+src="([^"]*\/assets\/index-[^"]+\.js)"/.exec(html)?.[1] ?? null;
}

export function watchForNewVersion(win: Window = window, every = CHECK_MS): void {
  const mine = entryOf(win.document.documentElement.outerHTML);
  if (!mine) return; // the dev server, or a test page: nothing was built
  let stale = false;
  const reloadIfIdle = () => { if (stale && win.document.visibilityState === 'hidden') win.location.reload(); };
  const check = async () => {
    if (stale) return;
    try {
      const response = await win.fetch('/', { cache: 'no-store' });
      if (!response.ok) return;
      const now = entryOf(await response.text());
      if (now && now !== mine) { stale = true; reloadIfIdle(); }
    } catch { /* offline: asked again later */ }
  };
  win.setInterval(() => { void check(); }, every);
  win.document.addEventListener('visibilitychange', () => { if (win.document.visibilityState === 'visible') void check(); else reloadIfIdle(); });
  // Moving to another page of the app: nothing typed is carried over anyway, so the new app loads there.
  win.addEventListener('hashchange', () => { if (stale) win.location.reload(); else void check(); });
}
