import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import type { Lang } from '../i18n';

/**
 * A group's timeline beside its conversation: its milestones (deadlines Super Agent reminds the group about), its
 * tasks from when each was handed over to when it was done, and the schedules that run in the group. Everything comes
 * from /room/rooms/:id/timeline and /schedules/room/:id; the server decides who may change what.
 */
interface Milestone { id: string; title: string; due: string; doneAt: string | null; createdBy: string }
interface TimelineTask { id: string; code: string; title: string; status: string; state: string; employee: string | null; startedAt: string | null; completedAt: string | null }
interface Timeline { milestones: Milestone[]; tasks: TimelineTask[]; canEdit: boolean }
interface GroupSchedule { id: string; title: string; ruleText: string; ruleTextEn: string; rule?: { timezone?: string }; status: string; employeeName: string | null; group?: boolean; next: string[] }
interface GroupSchedules { schedules: GroupSchedule[]; canManage: boolean; employees: Array<{ id: string; name: string }> }
interface GroupWorkflow { id: string; sopId: string; title: string; completion: string; roomId: string | null }

const COPY = {
  en: {
    milestones: 'Milestones', addMilestone: 'Add', title: 'What is due', due: 'Due date', none: 'No milestones yet.',
    done: 'Done', reopen: 'Reopen', remove: 'Remove', overdue: 'overdue', today: 'due today', tasks: 'Work in this group', noTasks: 'No tasks here yet.',
    started: 'handed over {at}', finished: 'done {at}', schedules: 'Scheduled work', noSchedules: 'Nothing runs on a schedule in this group.',
    workflows: 'Workflows', noWorkflows: 'No published workflow for this group.', companyWide: 'company-wide', groupOwn: 'this group',
    wholeGroup: 'The whole group (Super Agent divides it)', newSchedule: 'Add a schedule', scheduleTitle: 'Name', scheduleWork: 'What to do each time', employee: 'Digital employee', when: 'When',
    daily: 'Every day', weekly: 'Every week on', time: 'at', create: 'Add', next: 'next {at}', failed: 'Could not save. Try again.',
    days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  },
  zh: {
    milestones: '里程碑', addMilestone: '添加', title: '要完成什么', due: '截止日期', none: '还没有里程碑。',
    done: '完成', reopen: '重新打开', remove: '删除', overdue: '已过期', today: '今天到期', tasks: '群里的工作', noTasks: '这个群还没有任务。',
    started: '{at} 交办', finished: '{at} 完成', schedules: '定时任务', noSchedules: '这个群还没有定时运行的工作。',
    workflows: '流程', noWorkflows: '这个群还没有已发布的流程。', companyWide: '全公司', groupOwn: '本群',
    wholeGroup: '整个群（到点由 Super Agent 分工）', newSchedule: '新建定时任务', scheduleTitle: '名称', scheduleWork: '每次要做的事', employee: '数字员工', when: '时间',
    daily: '每天', weekly: '每周', time: '时间', create: '添加', next: '下次 {at}', failed: '没有保存成功，请重试。',
    days: ['周一', '周二', '周三', '周四', '周五', '周六', '周日'],
  },
} as const;

function copyFor(lang: Lang) { return COPY[lang === 'en' ? 'en' : 'zh']; }

function when(iso: string | null, lang: Lang): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString(lang === 'en' ? 'en-NZ' : 'zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function today(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function RoomTimeline({ roomId, lang }: { roomId: string; lang: Lang }) {
  const t = copyFor(lang);
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [schedules, setSchedules] = useState<GroupSchedules | null>(null);
  const [workflows, setWorkflows] = useState<GroupWorkflow[] | null>(null);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const room = encodeURIComponent(roomId);

  const load = useCallback(async () => {
    const [line, plan, flows] = await Promise.all([
      api<Timeline>(`/api/v1/room/rooms/${room}/timeline`).catch(() => null),
      api<GroupSchedules>(`/api/v1/schedules/room/${room}`).catch(() => null),
      api<{ workflows: GroupWorkflow[] }>(`/api/v1/room/rooms/${room}/workflows`).catch(() => null),
    ]);
    setWorkflows(flows && flows.status < 300 ? flows.body.workflows : []);
    setTimeline(line && line.status < 300 ? line.body : { milestones: [], tasks: [], canEdit: false });
    setSchedules(plan && plan.status < 300 ? plan.body : { schedules: [], canManage: false, employees: [] });
  }, [room]);
  useEffect(() => { void load(); }, [load]);

  async function act(run: () => Promise<{ status: number }>) {
    setBusy(true);
    setError(null);
    try {
      const res = await run();
      if (res.status >= 300) setError(t.failed);
      await load();
    } catch { setError(t.failed); } finally { setBusy(false); }
  }

  function addMilestone(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || !due) return;
    void act(() => api(`/api/v1/room/rooms/${room}/milestones`, { method: 'POST', body: JSON.stringify({ title: title.trim(), due }) })).then(() => { setTitle(''); setDue(''); });
  }

  const day = today();
  return (
    <div className="room-timeline" data-timeline={roomId}>
      {error ? <p className="warn" role="alert">{error}</p> : null}
      <section className="room-tl-section" aria-labelledby={`tl-ms-${roomId}`}>
        <h3 id={`tl-ms-${roomId}`}>{t.milestones}</h3>
        {timeline === null ? <p className="helper">…</p> : timeline.milestones.length === 0 ? <p className="room-kb-empty">{t.none}</p> : (
          <ol className="room-tl-milestones">
            {timeline.milestones.map((item) => {
              const late = !item.doneAt && item.due < day;
              return (
                <li key={item.id} className={item.doneAt ? 'is-done' : late ? 'is-late' : ''} data-milestone={item.id}>
                  <span className="room-tl-date">{item.due}</span>
                  <span className="room-tl-title">{item.title}{late ? <small> · {t.overdue}</small> : item.due === day && !item.doneAt ? <small> · {t.today}</small> : null}</span>
                  {timeline.canEdit ? (
                    <span className="room-tl-actions">
                      <button type="button" className="exec-link" disabled={busy}
                        onClick={() => void act(() => api(`/api/v1/room/rooms/${room}/milestones/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: JSON.stringify({ done: !item.doneAt }) }))}>
                        {item.doneAt ? t.reopen : t.done}
                      </button>
                      <button type="button" className="exec-link" disabled={busy}
                        onClick={() => void act(() => api(`/api/v1/room/rooms/${room}/milestones/${encodeURIComponent(item.id)}`, { method: 'DELETE' }))}>{t.remove}</button>
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
        {timeline?.canEdit ? (
          <form className="room-tl-add" onSubmit={addMilestone}>
            <label className="sr-only" htmlFor={`tl-title-${roomId}`}>{t.title}</label>
            <input id={`tl-title-${roomId}`} value={title} maxLength={80} placeholder={t.title} onChange={(event) => setTitle(event.target.value)} />
            <label className="sr-only" htmlFor={`tl-due-${roomId}`}>{t.due}</label>
            <input id={`tl-due-${roomId}`} type="date" value={due} onChange={(event) => setDue(event.target.value)} />
            <button className="btn" disabled={busy || !title.trim() || !due}>{t.addMilestone}</button>
          </form>
        ) : null}
      </section>

      <section className="room-tl-section" aria-labelledby={`tl-sch-${roomId}`}>
        <h3 id={`tl-sch-${roomId}`}>{t.schedules}</h3>
        {schedules === null ? <p className="helper">…</p> : schedules.schedules.length === 0 ? <p className="room-kb-empty">{t.noSchedules}</p> : (
          <ul className="room-kb-list">
            {schedules.schedules.map((item) => (
              <li key={item.id} data-schedule={item.id}>
                <span className="room-kb-title">{item.title}</span>
                <small>{lang === 'en' ? item.ruleTextEn : item.ruleText}{otherZone(item.rule?.timezone)}{item.group ? ` · ${t.wholeGroup}` : item.employeeName ? ` · @${item.employeeName}` : ''}{item.next[0] ? ` · ${t.next.replace('{at}', when(item.next[0], lang))}` : ''}</small>
              </li>
            ))}
          </ul>
        )}
        {schedules?.canManage && schedules.employees.length ? <NewSchedule roomId={roomId} employees={schedules.employees} lang={lang} onSaved={() => void load()} /> : null}
      </section>

      <section className="room-tl-section" aria-labelledby={`tl-flow-${roomId}`}>
        <h3 id={`tl-flow-${roomId}`}>{t.workflows}</h3>
        {workflows === null ? <p className="helper">…</p> : workflows.length === 0 ? <p className="room-kb-empty">{t.noWorkflows}</p> : (
          <ul className="room-kb-list">
            {workflows.map((flow) => (
              <li key={flow.id} data-workflow={flow.sopId}>
                <span className="room-kb-title">{flow.title}</span>
                <small>{flow.roomId ? t.groupOwn : t.companyWide}{flow.completion ? ` · ${flow.completion}` : ''}</small>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="room-tl-section" aria-labelledby={`tl-tasks-${roomId}`}>
        <h3 id={`tl-tasks-${roomId}`}>{t.tasks}</h3>
        {timeline === null ? <p className="helper">…</p> : timeline.tasks.length === 0 ? <p className="room-kb-empty">{t.noTasks}</p> : (
          <ol className="room-tl-tasks">
            {[...timeline.tasks].reverse().map((task) => (
              <li key={task.id} data-status={task.status}>
                <span className="room-tl-title">{task.code} {task.title}</span>
                <small>
                  {task.employee ? `@${task.employee} · ` : ''}{task.state}
                  {task.startedAt ? ` · ${t.started.replace('{at}', when(task.startedAt, lang))}` : ''}
                  {task.completedAt ? ` · ${t.finished.replace('{at}', when(task.completedAt, lang))}` : ''}
                </small>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

/** " (Asia/Shanghai)" after a time that is not in the reader's own zone: 08:00 there is not 08:00 here. */
function otherZone(zone: string | undefined): string {
  let mine = '';
  try { mine = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* unknown: say the zone */ }
  return zone && zone !== mine ? ` (${zone})` : '';
}

function NewSchedule({ roomId, employees, lang, onSaved }: { roomId: string; employees: Array<{ id: string; name: string }>; lang: Lang; onSaved: () => void }) {
  const t = copyFor(lang);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [work, setWork] = useState('');
  const [employeeId, setEmployeeId] = useState(employees[0]?.id ?? '');
  const [freq, setFreq] = useState<'daily' | 'weekly'>('weekly');
  const [weekday, setWeekday] = useState(1);
  const [time, setTime] = useState('09:00');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    setError(null);
    const rule = { freq, time, ...(freq === 'weekly' ? { weekdays: [weekday] } : {}), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    const res = await api<{ error?: string; message?: string }>('/api/v1/schedules', {
      method: 'POST', body: JSON.stringify({ roomId, title: title.trim(), work: work.trim(), employeeId, rule }),
    }).catch(() => null);
    setBusy(false);
    if (!res || res.status >= 300) { setError(res?.body.message ?? t.failed); return; }
    setTitle(''); setWork(''); setOpen(false);
    onSaved();
  }

  if (!open) return <button type="button" className="btn room-tl-new" onClick={() => setOpen(true)}>{t.newSchedule}</button>;
  return (
    <form className="stack room-tl-schedule" onSubmit={(event) => void submit(event)}>
      <label className="field"><span>{t.scheduleTitle}</span><input value={title} maxLength={120} onChange={(event) => setTitle(event.target.value)} /></label>
      <label className="field"><span>{t.scheduleWork}</span><textarea rows={2} value={work} maxLength={4000} onChange={(event) => setWork(event.target.value)} /></label>
      <label className="field"><span>{t.employee}</span>
        <select value={employeeId} onChange={(event) => setEmployeeId(event.target.value)}>
          {employees.map((employee) => <option key={employee.id} value={employee.id}>@{employee.name}</option>)}
          {employees.length > 1 ? <option value="group">{t.wholeGroup}</option> : null}
        </select></label>
      <fieldset className="room-tl-when">
        <legend>{t.when}</legend>
        <select aria-label={t.when} value={freq} onChange={(event) => setFreq(event.target.value as 'daily' | 'weekly')}>
          <option value="daily">{t.daily}</option>
          <option value="weekly">{t.weekly}</option>
        </select>
        {freq === 'weekly' ? (
          <select aria-label={t.weekly} value={weekday} onChange={(event) => setWeekday(Number(event.target.value))}>
            {t.days.map((name, index) => <option key={name} value={index + 1}>{name}</option>)}
          </select>
        ) : null}
        <input aria-label={t.time} type="time" value={time} onChange={(event) => setTime(event.target.value)} />
      </fieldset>
      {error ? <p className="warn" role="alert">{error}</p> : null}
      <button className="btn primary" disabled={busy || !title.trim() || !employeeId}>{t.create}</button>
    </form>
  );
}
