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
    invalid: 'Give it a name (no @) and say what it does.', failed: 'Could not create it. Try again.', mine: 'Working on this computer',
    noBinding: 'Created, but it could not be bound to this computer: {error}.',
  },
  zh: {
    title: '创建你的数字员工', lead: '它在这台电脑上，用你选的客户端（Codex、Claude Code 等）在该客户端自己的工作区里干活，由你负责。每个客户端可以有自己的数字员工。',
    waiting: '等待 Link：在 Link 托盘菜单选择「配置本地 Agent」并选好项目文件夹，Link 报上文件夹后这里就能创建。',
    name: '名字', namePh: '例如：官网开发', duty: '它做什么', dutyPh: '例如：维护公司官网的页面和样式，上线前做检查。',
    folder: '客户端和工作区', create: '创建', creating: '创建中…',
    created: '@{name} 已就绪。在指挥室 @ 它就能交办工作。', goRoom: '打开指挥室', another: '再创建一个',
    taken: '公司里已经有同名的数字员工，换一个名字。', tooMany: '你的数字员工已经达到上限。',
    invalid: '请填写名字（不能带 @）和它做什么。', failed: '没有创建成功，请重试。', mine: '在这台电脑上工作',
    noBinding: '已创建，但没能绑定到这台电脑：{error}。',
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
  const [created, setCreated] = useState<string | null>(null);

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
    if (!name.trim() || name.includes('@') || !duty.trim()) { setError(t('invalid')); return; }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ employee?: { name: string }; bound?: boolean; error?: string }>(`/api/v1/workers/${encodeURIComponent(workerId)}/employees`, {
        method: 'POST', body: JSON.stringify({ name: name.trim(), duty: duty.trim(), projectId }),
      });
      if (res.status === 201 && res.body.employee) {
        setCreated(res.body.employee.name);
        if (res.body.bound === false) setError(t('noBinding').replace('{error}', res.body.error ?? ''));
        setName(''); setDuty('');
        await load();
      } else {
        const code = res.body.error;
        setError(code === 'name_taken' ? t('taken') : code === 'too_many_employees' ? t('tooMany') : code === 'invalid_input' ? t('invalid') : t('failed'));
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
            <input value={name} maxLength={40} placeholder={t('namePh')} onChange={(event) => setName(event.target.value)} /></label>
          <label className="field"><span>{t('duty')}</span>
            <textarea rows={3} value={duty} maxLength={2000} placeholder={t('dutyPh')} onChange={(event) => setDuty(event.target.value)} /></label>
          {projects.length > 1 ? (
            <label className="field"><span>{t('folder')}</span>
              <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                {projects.map((project) => <option key={project.id} value={project.id}>{clientAndFolder(project)}</option>)}
              </select></label>
          ) : <p className="helper">{t('folder')}：{clientAndFolder(projects[0]!)}</p>}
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
