import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { LangProvider, type Lang } from '../i18n';
import { refusedLine } from './CommandRoomPage';
import { LinkRunLogView, refusedRun, type RunEventView } from './LinkRunLog';
import type { LinkDevice } from './link-devices';

const device: LinkDevice = {
  id: 'w1', name: 'Robin PC', kind: 'link', status: 'registered', lastHeartbeatAt: Date.UTC(2026, 11, 1, 8, 0, 0), waitingAuthReason: null,
  capabilities: { linkVersion: '0.1.19' },
};

const ok: RunEventView = {
  id: 1, receivedAt: 1, linkVersion: '0.1.19', kind: 'run', runId: 'task_295', projectId: 'p1', agent: 'codex',
  startedAt: 1_000, endedAt: 19_000, outcome: 'result', reason: null, exitCode: 0, reported: true, rejected: [],
};
const replaced: RunEventView = {
  ...ok, id: 2, runId: 'task_296~r7', reported: false, rejected: [{ call: 'report', status: 409, code: 'run_replaced' }],
};
const failed: RunEventView = { ...ok, id: 3, runId: 'task_297', outcome: 'failure', exitCode: 1, reason: 'Agent CLI did not return a completed result. stream error' };
const linkError: RunEventView = { id: 4, receivedAt: 5, linkVersion: '0.1.19', kind: 'error', at: 5, runId: 'task_297', status: 503, code: null, reason: 'Worker API returned HTTP 503' };

const render = (events: RunEventView[] | null, lang: Lang = 'zh', on: LinkDevice = device) =>
  renderToStaticMarkup(<LangProvider initial={lang}><LinkRunLogView device={on} events={events} /></LangProvider>);

describe('Linked computers: what Link reported about each run', () => {
  it('shows the Link release and the recent runs, with a turned-down result highlighted and opened', () => {
    const html = render([linkError, failed, replaced, ok]);
    expect(html).toContain('Link 0.1.19');
    expect(html).toContain('最近运行（4）');
    expect(html).toContain('<details class="link-device-runs" open="">');
    expect(html).toContain('data-refused-runs="1"');
    expect(html).toContain('最近有 1 次运行的结果没有被 Super Agent 接收');
    expect(html).toMatch(/<li class="is-refused"[^>]*data-refused="yes"/);
    expect(html).toContain('T-296 · 第 7 次派发');
    expect(html).toContain('结果没有被接收：HTTP 409 run_replaced');
    expect(html).toContain('退出码 1');
    expect(html).toContain('Link 出错');
    expect(html).toContain('HTTP 503');
  });

  it('names each run by its task number in its group, with the group', () => {
    const inGroup: RunEventView = { ...ok, id: 5, runId: 'task_460~r2', task: { code: 'T-1', roomId: 'room-3', room: '获客' } };
    const company: RunEventView = { ...ok, id: 6, runId: 'task_461', task: { code: 'T-12', roomId: 'room-1', room: null } };
    const html = render([inGroup, company]);
    expect(html).toContain('获客 · T-1 · 第 2 次派发');
    expect(html).toContain('T-12');
    expect(html).not.toContain('T-460');
    expect(html).not.toContain('T-461');
  });

  it('keeps the list closed when nothing was turned down, and says when the computer does not report its version', () => {
    const html = render([ok], 'en', { ...device, capabilities: {} });
    expect(html).toContain('Link version not reported (before 0.1.19)');
    expect(html).not.toContain('open=""');
    expect(html).not.toContain('data-refused-runs');
    expect(html).toContain('Recent runs (1)');
  });

  it('shows why a computer waits for sign-in', () => {
    const html = render([], 'zh', { ...device, status: 'waiting_auth', waitingAuthReason: 'codex requires sign-in.' });
    expect(html).toContain('codex requires sign-in.');
    expect(html).toContain('还没有运行记录');
  });

  it('counts a run as turned down when its last word was not taken or Super Agent answered 404/409', () => {
    expect(refusedRun(ok)).toBe(false);
    expect(refusedRun(replaced)).toBe(true);
    expect(refusedRun({ ...ok, outcome: 'refused', reported: false, rejected: [{ call: 'progress', status: 404, code: 'task_not_found' }] })).toBe(true);
    expect(refusedRun({ ...ok, rejected: [{ call: 'progress', status: 0, code: 'unreachable' }] })).toBe(false);
    expect(refusedRun(linkError)).toBe(false);
  });
});

describe('a room task whose result the computer had but Super Agent turned down', () => {
  it('says so on the task', () => {
    const watch = { rejected: { runId: 'task_296', call: 'report' as const, status: 409, code: 'run_replaced', at: '2026-12-01T00:00:00Z' } };
    expect(refusedLine({ watch })).toBe('电脑上的结果没有被接收（run_replaced）');
    expect(refusedLine({ watch }, 'en')).toBe('The result from the computer was not accepted (run_replaced).');
    expect(refusedLine({ watch: { rejected: { ...watch.rejected, call: 'progress' } } })).toBe('电脑上的进度没有被接收（run_replaced）');
    expect(refusedLine({ watch: null })).toBeNull();
    expect(refusedLine({})).toBeNull();
  });
});
