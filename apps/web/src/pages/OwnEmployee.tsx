import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useT, type Dict } from '../i18n';
import { WorkspaceFolders } from './WorkspaceFolders';
import { agentLabel } from './link-devices';

/**
 * A digital employee is born on a computer: whoever installed Link there and signed in creates one (a name and what it
 * does), answers for it, and it works in one of the project folders chosen in Link. Then anyone in its groups can
 * @mention it. The server checks that the computer is this person's and that the folder is one Link reported.
 */
const TEXT = {
  en: {
    title: 'Create your digital employee', lead: 'It works on this computer with the client you pick (Codex, Claude Code, …), in that client\u2019s own workspace, and you are responsible for it. Each client can have its own employee.',
    waiting: 'Waiting for Link: in the Link tray, choose Set up local agent and pick a project folder. This form opens once Link reports the folder.',
    name: 'Name', namePh: 'e.g. Web developer', duty: 'What it does', dutyPh: 'e.g. Maintains the company website: pages, styles, release checks.',
    folder: 'Client and workspace', create: 'Create', creating: 'Creating…',
    created: '@{name} is ready. Mention it in the Command room to hand it work.', goRoom: 'Open the Command room', another: 'Create another',
    taken: 'There is already a digital employee with this name. Choose another.', tooMany: 'You already have the most digital employees allowed.',
    invalid: 'Give it a name (no @) and say what it does.', needName: 'Give it a name (no @).', needDuty: 'Say what it does — one line is enough.', failed: 'Could not create it. Try again.', mine: 'Working on this computer',
    noBinding: 'Created, but it could not be bound to this computer: {error}.',
    takeOver: 'Take over an offline employee (optional)',
    takeOverHelp: 'These employees went offline when their computer was removed. The new one joins their groups and takes their schedules, unfinished tasks, mailboxes and saved logins. Their past chats stay as they were.',
    offlineFrom: 'offline since {computer} was removed',
    usedClient: '@{name} worked with {client}; it is chosen below.', missingClient: '@{name} worked with {client}, which is not set up on this computer yet: open the Link tray → “Local clients and work folders”, install and sign in to {client}, then come back.',
    tookOver: 'It took over: {names}.', notRetired: 'That employee is no longer waiting to be taken over. Refresh and choose again.', forbidden: 'You can only take over the employees you answer for.',
  },
  zh: {
    title: '创建你的数字员工', lead: '它在这台电脑上，用你选的客户端（Codex、Claude Code 等）在该客户端自己的工作区里干活，由你负责。每个客户端可以有自己的数字员工。',
    waiting: '等待 Link：在 Link 托盘菜单选择「配置本地 Agent」并选好项目文件夹，Link 报上文件夹后这里就能创建。',
    name: '名字', namePh: '例如：官网开发', duty: '它做什么', dutyPh: '例如：维护公司官网的页面和样式，上线前做检查。',
    folder: '客户端和工作区', create: '创建', creating: '创建中…',
    created: '@{name} 已就绪。在指挥室 @ 它就能交办工作。', goRoom: '打开指挥室', another: '再创建一个',
    taken: '公司里已经有同名的数字员工，换一个名字。', tooMany: '你的数字员工已经达到上限。',
    invalid: '请填写名字（不能带 @）和它做什么。', needName: '请填写名字（不能带 @）。', needDuty: '请写一句它做什么。', failed: '没有创建成功，请重试。', mine: '在这台电脑上工作',
    noBinding: '已创建，但没能绑定到这台电脑：{error}。',
    takeOver: '接手已下线的员工（可选）',
    takeOverHelp: '这些员工因为所在的电脑被移除而下线。勾选后，新员工会进入它们的群，接过它们的日程、没做完的任务、邮箱和保存的登录。它们以前的聊天记录原样保留。',
    offlineFrom: '「{computer}」移除后下线',
    usedClient: '@{name} 原来用 {client}，下面已经替你选好。', missingClient: '@{name} 原来用 {client}，但这台电脑上还没连好 {client}：在 Link 托盘打开「本地客户端和工作文件夹…」，安装并登录 {client}，再回来创建。',
    tookOver: '已接手：{names}。', notRetired: '这名员工已经被接手了，请刷新后重新选择。', forbidden: '只能接手由你负责的员工。',
  },
} satisfies Dict<string>;

interface Device {
  id: string;
  name: string;
  revokedAt: number | null;
  capabilities?: {
    projects?: Array<{ id: string; name: string; directory?: string; agent?: string }>; roomAssignments?: Array<{ employeeId: string; projectId: string }>;
    workspaceRoot?: string; groupFolders?: Array<{ roomId: string; directory: string }>;
  };
}

const POLL_MS = 5_000;

/** An employee whose computer was removed and that no one has taken over yet. */
export interface RetiredEmployee { id: string; name: string; duty?: string; ownerUserId?: string; retired?: { from: string; client?: string; takenOverBy?: string } }

/** The offline employees this person may take over: their own, or anyone's for an owner or admin. */
export function takeOverChoices(roster: { viewer?: { userId: string; owner?: boolean }; employees?: RetiredEmployee[] } | null): RetiredEmployee[] {
  const viewer = roster?.viewer;
  if (!viewer) return [];
  return (roster.employees ?? []).filter((employee) => employee.retired && !employee.retired.takenOverBy
    && (viewer.owner || employee.ownerUserId === viewer.userId));
}

/** "Codex · C:\\Users\\me\\SuperAgent\\workspaces\\codex": which client does the work, and where. */
export function clientAndFolder(project: { name: string; directory?: string; agent?: string }): string {
  const folder = project.directory ?? project.name;
  return project.agent ? agentLabel(project.agent) + ' · ' + folder : folder;
}

export function OwnEmployeeForm({ workerId }: { workerId: string }) {
  const t = useT(TEXT);
  const [device, setDevice] = useState<Device | null>(null);
  const [name, setName] = useState('');
  const [duty, setDuty] = useState('');
  const [projectId, setProjectId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Which field is missing after a click on Create: marked where it is, not only in a line above the button.
  const [missing, setMissing] = useState<{ name: boolean; duty: boolean }>({ name: false, duty: false });
  const [created, setCreated] = useState<string | null>(null);
  const [retired, setRetired] = useState<RetiredEmployee[]>([]);
  const [takeOver, setTakeOver] = useState<string[]>([]);
  const [tookOver, setTookOver] = useState<string[]>([]);
  const loadRetired = useCallback(async () => {
    const res = await api<{ viewer?: { userId: string; owner?: boolean }; employees?: RetiredEmployee[] }>('/api/v1/room/roster').catch(() => null);
    setRetired(res && res.status === 200 ? takeOverChoices(res.body) : []);
  }, []);
  useEffect(() => { void loadRetired(); }, [loadRetired]);

  const load = useCallback(async () => {
    const res = await api<{ workers?: Device[] }>('/api/v1/workers').catch(() => null);
    const found = res?.body.workers?.find((item) => item.id === workerId) ?? null;
    setDevice(found);
    return found;
  }, [workerId]);

  // Link reports the project folder in its heartbeat once it is set up: keep looking until it does.
  useEffect(() => {
    let stop = false;
    let timer: number | undefined;
    const tick = async () => {
      const found = await load();
      if (!stop && !(found?.capabilities?.projects?.length)) timer = window.setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => { stop = true; window.clearTimeout(timer); };
  }, [load]);

  const projects = device?.capabilities?.projects ?? [];
  useEffect(() => { if (!projectId && projects[0]) setProjectId(projects[0].id); }, [projectId, projects]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const lacks = { name: !name.trim() || name.includes('@'), duty: !duty.trim() };
    setMissing(lacks);
    if (lacks.name || lacks.duty) {
      setError(null);
      document.querySelector<HTMLElement>(`[data-own-employee="${workerId}"] [data-field="${lacks.name ? 'name' : 'duty'}"]`)?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ employee?: { name: string }; bound?: boolean; error?: string }>(`/api/v1/workers/${encodeURIComponent(workerId)}/employees`, {
        method: 'POST', body: JSON.stringify({ name: name.trim(), duty: duty.trim(), projectId, ...(takeOver.length ? { takeOver } : {}) }),
      });
      if (res.status === 201 && res.body.employee) {
        setCreated(res.body.employee.name);
        setTookOver(retired.filter((employee) => takeOver.includes(employee.id)).map((employee) => '@' + employee.name));
        setTakeOver([]);
        void loadRetired();
        if (res.body.bound === false) setError(t('noBinding').replace('{error}', res.body.error ?? ''));
        setName(''); setDuty('');
        await load();
      } else {
        const code = res.body.error;
        setError(code === 'name_taken' ? t('taken') : code === 'too_many_employees' ? t('tooMany') : code === 'invalid_input' ? t('invalid')
          : code === 'not_retired' ? t('notRetired') : code === 'forbidden' ? t('forbidden') : t('failed'));
        if (code === 'not_retired') void loadRetired();
      }
    } catch {
      setError(t('failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel setup-card own-employee" aria-labelledby={`own-employee-${workerId}`} data-own-employee={workerId}>
      <h2 id={`own-employee-${workerId}`} className="h2">{t('title')}</h2>
      <p className="helper">{t('lead')}{device ? ` (${device.name})` : ''}</p>
      {device?.capabilities ? <WorkspaceFolders capabilities={device.capabilities} /> : null}
      {created ? (
        <div className="own-employee-done" role="status">
          <p>{t('created').replace('{name}', created)}</p>
          {tookOver.length ? <p className="helper" data-own-employee-took-over>{t('tookOver').replace('{names}', tookOver.join('、'))}</p> : null}
          <div className="setup-actions">
            <a className="btn primary" href="#room">{t('goRoom')}</a>
            <button type="button" className="btn" onClick={() => setCreated(null)}>{t('another')}</button>
          </div>
        </div>
      ) : projects.length === 0 ? (
        <p className="helper" aria-live="polite">{t('waiting')}</p>
      ) : (
        <form className="stack" onSubmit={(event) => void submit(event)}>
          <label className="field"><span>{t('name')}</span>
            <input data-field="name" value={name} maxLength={40} placeholder={t('namePh')} aria-invalid={missing.name || undefined}
              onChange={(event) => { setName(event.target.value); setMissing((m) => ({ ...m, name: false })); }} />
            {missing.name ? <small className="warn" role="alert">{t('needName')}</small> : null}</label>
          <label className="field"><span>{t('duty')}</span>
            <textarea data-field="duty" rows={3} value={duty} maxLength={2000} placeholder={t('dutyPh')} aria-invalid={missing.duty || undefined}
              onChange={(event) => { setDuty(event.target.value); setMissing((m) => ({ ...m, duty: false })); }} />
            {missing.duty ? <small className="warn" role="alert">{t('needDuty')}</small> : null}</label>
          {projects.length > 1 ? (
            <label className="field"><span>{t('folder')}</span>
              <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                {projects.map((project) => <option key={project.id} value={project.id}>{clientAndFolder(project)}</option>)}
              </select></label>
          ) : <p className="helper">{t('folder')}：{clientAndFolder(projects[0]!)}</p>}
          {retired.length ? (
            <fieldset className="field own-employee-take-over" data-own-employee-take-over>
              <legend>{t('takeOver')}</legend>
              <p className="helper">{t('takeOverHelp')}</p>
              {retired.map((employee) => (
                <label key={employee.id} className="check-row">
                  <input type="checkbox" checked={takeOver.includes(employee.id)} data-take-over={employee.id}
                    onChange={(event) => {
                      const on = event.target.checked;
                      setTakeOver((ids) => on ? [...ids, employee.id] : ids.filter((id) => id !== employee.id));
                      // Carrying on its work: its name and duty are the natural start, still editable.
                      if (on && !name.trim()) setName(employee.name);
                      if (on && !duty.trim() && employee.duty) setDuty(employee.duty);
                      // It carries on with the client it worked with, when that one is here.
                      const same = on && employee.retired?.client ? projects.find((project) => project.agent === employee.retired!.client) : null;
                      if (same) setProjectId(same.id);
                      if (on) setMissing({ name: false, duty: false });
                    }} />
                  <span>@{employee.name} <small className="helper">{t('offlineFrom').replace('{computer}', employee.retired?.from ?? '')}</small></span>
                </label>
              ))}
            </fieldset>
          ) : null}
          {retired.filter((employee) => takeOver.includes(employee.id) && employee.retired?.client).map((employee) => {
            const client = employee.retired!.client!;
            const here = projects.some((project) => project.agent === client);
            return <p key={employee.id} className={here ? 'helper' : 'warn'} data-take-over-client={client}>
              {t(here ? 'usedClient' : 'missingClient').replace('{name}', employee.name).split('{client}').join(agentLabel(client))}</p>;
          })}
          {error ? <p className="warn" role="alert">{error}</p> : null}
          <button className="btn primary" disabled={busy}>{busy ? t('creating') : t('create')}</button>
        </form>
      )}
      {created && error ? <p className="warn" role="alert">{error}</p> : null}
    </section>
  );
}

/** Every computer this person connected, each with the form to create a digital employee there. */
export function MyComputers() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  useEffect(() => {
    void api<{ workers?: Device[] }>('/api/v1/workers').then((res) => setDevices((res.body.workers ?? []).filter((item) => item.revokedAt === null)), () => setDevices([]));
  }, []);
  if (!devices?.length) return null;
  return <>{devices.map((device) => <OwnEmployeeForm key={device.id} workerId={device.id} />)}</>;
}
