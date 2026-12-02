import { useEffect, useState } from 'react';
import { api } from '../api';
import { useLang, useT, type Dict, type Lang } from '../i18n';
import { agentLabel, type LinkDevice } from './link-devices';

/** A task update Super Agent did not take from the computer. status 0: Link could not reach Super Agent. */
export interface RejectedUpdate { call: 'progress' | 'report'; status: number; code: string }

/** What Link reported about one run or one error of its own (server: workers/run-events.ts). */
/** The room task a run was for, as people know it: its number in its group, and the group (null: the company room). */
export interface RunTask { code: string; roomId: string; room: string | null }

export type RunEventView = { id: number; receivedAt: number; linkVersion: string | null; task?: RunTask | null } & ({
  kind: 'run';
  runId: string;
  projectId: string | null;
  agent: string | null;
  startedAt: number | null;
  endedAt: number | null;
  outcome: 'result' | 'failure' | 'auth' | 'cancelled' | 'refused';
  reason: string | null;
  exitCode: number | null;
  stoppedAfterAnswer?: boolean;
  reported: boolean | null;
  rejected: RejectedUpdate[];
} | {
  kind: 'error';
  at: number;
  runId: string | null;
  status: number;
  code: string | null;
  reason: string;
});

const TEXT = {
  en: {
    version: 'Link {version}', versionUnknown: 'Link version not reported (before 0.1.19)', lastSeen: 'last heard {time}',
    runs: 'Recent runs ({count})', noRuns: 'No runs reported yet. Link 0.1.19 and later report each run here.',
    refusedWarning: '{count} of the recent runs had their result turned down by Super Agent: those tasks did not get the computer’s answer.',
    result: 'Result', failure: 'Failed', auth: 'Needs sign-in', cancelled: 'Cancelled', refused: 'Not started: Super Agent no longer had this run',
    error: 'Link error', report: 'result', progress: 'update', notAccepted: '{call} not accepted: HTTP {status} {code}',
    unreachable: '{call} could not reach Super Agent', exit: 'exit code {code}', send: 'send {n}', stopped: 'stopped by Link after its answer',
    seconds: '{n} s', minutes: '{n} min',
  },
  zh: {
    version: 'Link {version}', versionUnknown: '没有报告 Link 版本（0.1.19 之前的版本）', lastSeen: '最近联系 {time}',
    runs: '最近运行（{count}）', noRuns: '还没有运行记录。Link 0.1.19 及以后的版本会在这里报告每次运行。',
    refusedWarning: '最近有 {count} 次运行的结果没有被 Super Agent 接收：对应任务没有收到电脑上的结果。',
    result: '有结果', failure: '失败', auth: '需要登录', cancelled: '已取消', refused: '没有开始：Super Agent 已不认这次派发',
    error: 'Link 出错', report: '结果', progress: '进度', notAccepted: '{call}没有被接收：HTTP {status} {code}',
    unreachable: '{call}没能送到 Super Agent', exit: '退出码 {code}', send: '第 {n} 次派发', stopped: '回答后由 Link 结束',
    seconds: '{n} 秒', minutes: '{n} 分钟',
  },
} satisfies Dict<string>;

/** Super Agent did not take what this run had for its task (its result, or its first word). */
export function refusedRun(event: RunEventView): boolean {
  return event.kind === 'run' && (event.reported === false || event.rejected.some((item) => item.status === 404 || item.status === 409));
}

/**
 * A run as people know its task: "官网改版 · T-3 · 第 7 次派发" from the task's number in its group (the company room's
 * tasks without a group name). Without the task (older server, deleted task) the number in the run id: "task_296~r7"
 * → "T-296 · 第 7 次派发"; anything else as it is.
 */
export function runLabel(runId: string, t: (key: keyof typeof TEXT.en, vars?: Record<string, string | number>) => string, task?: RunTask | null): string {
  const match = /^task_(\d+)(?:~r(\d+))?$/.exec(runId);
  if (!match && !task) return runId;
  const code = task ? (task.room ? `${task.room} · ${task.code}` : task.code) : `T-${match![1]}`;
  const send = /~r(\d+)$/.exec(runId)?.[1];
  return send ? `${code} · ${t('send', { n: send })}` : code;
}

function when(ms: number | null, lang: Lang): string {
  if (!ms) return '';
  return new Date(ms).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-GB', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** The last runs Link reported from one computer, refreshed every 30 s while the page is open. */
export function useRunEvents(deviceId: string): RunEventView[] | null {
  const [events, setEvents] = useState<RunEventView[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      if (document.hidden) return;
      try {
        const response = await api<{ events: RunEventView[] }>(`/api/v1/workers/${encodeURIComponent(deviceId)}/run-events`, { signal: controller.signal });
        if (!controller.signal.aborted && response.status === 200 && Array.isArray(response.body.events)) setEvents(response.body.events);
      } catch { /* kept as it was; the next refresh tries again */ }
    };
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [deviceId]);
  return events;
}

export function LinkRunLog({ device }: { device: LinkDevice }) {
  return <LinkRunLogView device={device} events={useRunEvents(device.id)} />;
}

/** A computer's state line and its recent runs, refused results first in the eye. Exported for tests. */
export function LinkRunLogView({ device, events }: { device: LinkDevice; events: RunEventView[] | null }) {
  const t = useT(TEXT);
  const [lang] = useLang();
  const version = device.capabilities.linkVersion;
  const refused = (events ?? []).filter(refusedRun).length;
  return (
    <div className="link-device-runlog" data-runlog={device.id}>
      <p className="helper link-device-meta">
        <span data-link-version={version ?? ''}>{version ? t('version', { version }) : t('versionUnknown')}</span>
        {device.lastHeartbeatAt ? <span> · {t('lastSeen', { time: when(device.lastHeartbeatAt, lang) })}</span> : null}
        {device.status === 'waiting_auth' && device.waitingAuthReason ? <span className="warn-inline"> · {device.waitingAuthReason}</span> : null}
      </p>
      {refused ? <p className="warn" role="status" data-refused-runs={refused}>{t('refusedWarning', { count: refused })}</p> : null}
      {events === null ? null : (
        <details className="link-device-runs" open={refused > 0}>
          <summary>{t('runs', { count: events.length })}</summary>
          {events.length === 0 ? <p className="helper">{t('noRuns')}</p> : (
            <ol>
              {events.map((event) => <RunLine key={event.id} event={event} t={t} lang={lang} />)}
            </ol>
          )}
        </details>
      )}
    </div>
  );
}

function RunLine({ event, t, lang }: { event: RunEventView; t: (key: keyof typeof TEXT.en, vars?: Record<string, string | number>) => string; lang: Lang }) {
  if (event.kind === 'error') {
    return (
      <li className="is-error" data-run-event="error">
        <span className="link-run-time">{when(event.at || event.receivedAt, lang)}</span>
        <strong>{t('error')}</strong>
        {event.runId ? <span>{runLabel(event.runId, t, event.task)}</span> : null}
        <span>{event.status ? `HTTP ${event.status}${event.code ? ` ${event.code}` : ''}` : null}</span>
        <small>{event.reason}</small>
      </li>
    );
  }
  const isRefused = refusedRun(event);
  const seconds = event.startedAt && event.endedAt ? Math.max(0, Math.round((event.endedAt - event.startedAt) / 1000)) : null;
  const facts = [
    event.agent ? agentLabel(event.agent) : null,
    seconds === null ? null : seconds < 120 ? t('seconds', { n: seconds }) : t('minutes', { n: Math.round(seconds / 60) }),
    event.exitCode === null ? null : t('exit', { code: event.exitCode }),
    event.stoppedAfterAnswer ? t('stopped') : null,
  ].filter(Boolean).join(' · ');
  return (
    <li className={isRefused ? 'is-refused' : event.outcome === 'failure' || event.outcome === 'auth' ? 'is-failed' : undefined} data-run-event={event.outcome} data-refused={isRefused ? 'yes' : undefined}>
      <span className="link-run-time">{when(event.endedAt ?? event.receivedAt, lang)}</span>
      <strong>{t(event.outcome)}</strong>
      <span>{runLabel(event.runId, t, event.task)}</span>
      {facts ? <span>{facts}</span> : null}
      {event.reason ? <small>{event.reason}</small> : null}
      {event.rejected.map((item, i) => (
        <small key={i} className="link-run-rejected">
          {item.status ? t('notAccepted', { call: t(item.call), status: item.status, code: item.code }) : t('unreachable', { call: t(item.call) })}
        </small>
      ))}
    </li>
  );
}
