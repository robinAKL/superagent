import { useState } from 'react';
import { api } from '../api';
import { useT, type Dict } from '../i18n';
import { agentLabel, projectFolder, type LinkDevice } from './link-devices';

const TEXT = {
  en: {
    label: 'Client', change: 'Switch', saving: 'Switching…', failed: 'Could not switch the client. Try again.',
    done: 'Switched. Its open work goes to the new client.',
    only: 'Only {client} is set up on this computer. To use another client (e.g. Codex), open the Link tray → “Local clients and work folders”, install and sign in to it; then switch here.',
  },
  zh: {
    label: '客户端', change: '切换', saving: '正在切换…', failed: '没能切换客户端，请重试。',
    done: '已切换。没做完的工作会交给新的客户端。',
    only: '这台电脑上只连好了 {client}。要换成别的客户端（比如 Codex）：在 Link 托盘打开「本地客户端和工作文件夹…」，安装并登录它，然后回到这里切换。',
  },
} satisfies Dict<string>;

/** Which client (and folder) a digital employee works with on this computer, and switching it to another one there. */
export function ClientSwitch({ device, employeeId, onChanged }: { device: LinkDevice; employeeId: string; onChanged: () => void }) {
  const t = useT(TEXT);
  const projects = device.capabilities.projects ?? [];
  const current = (device.capabilities.roomAssignments ?? []).find((binding) => binding.employeeId === employeeId)?.projectId ?? '';
  const [chosen, setChosen] = useState(current);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  if (projects.length <= 1) {
    const only = projects[0];
    return only ? <p className="helper" data-client-only={employeeId}>{t('only').replace('{client}', agentLabel(only.agent))}</p> : null;
  }
  async function save() {
    setBusy(true);
    setNote(null);
    const res = await api(`/api/v1/workers/${encodeURIComponent(device.id)}/employees/${encodeURIComponent(employeeId)}/client`, {
      method: 'POST', body: JSON.stringify({ projectId: chosen }),
    }).catch(() => null);
    setBusy(false);
    const ok = !!res && res.status === 200;
    setNote({ text: t(ok ? 'done' : 'failed'), error: !ok });
    if (ok) onChanged();
  }
  return (
    <div className="client-switch" data-client-switch={employeeId}>
      <label className="field"><span>{t('label')}</span>
        <select value={chosen || current} onChange={(event) => setChosen(event.target.value)} disabled={busy}>
          {projects.map((project) => <option key={project.id} value={project.id}>{agentLabel(project.agent)} · {projectFolder(project)}</option>)}
        </select>
      </label>
      <button type="button" className="btn" disabled={busy || !chosen || chosen === current} onClick={() => void save()}>{busy ? t('saving') : t('change')}</button>
      {note ? <p className={note.error ? 'warn' : 'helper'} role={note.error ? 'alert' : 'status'}>{note.text}</p> : null}
    </div>
  );
}
