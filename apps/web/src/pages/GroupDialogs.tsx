import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { groups, type Group, type Seat } from './groupClient';
import { Avatar, type Words } from './GroupThread';
import './groupDialogs.css';

type DialogProps = { t: Words; close: () => void };
type Employee = { id: string; name: string; duty?: string; status: 'active' | 'offline' | 'paused' | 'unconnected' };

function Dialog({ title, t, close, submit, children, label, disabled }: DialogProps & {
  title: string; label: string; disabled: boolean; children: ReactNode; submit: (data: FormData) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || disabled) return;
    setBusy(true);
    fail('');
    try {
      await submit(new FormData(e.currentTarget));
      close();
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog className="gw-dialog" ref={ref} aria-labelledby="gw-dialog-title"
      onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
      <form onSubmit={save}>
        <h2 id="gw-dialog-title">{title}</h2>
        {children}
        {error && <p role="alert">{error}</p>}
        <footer>
          <button className="btn quiet" type="button" disabled={busy} onClick={close}>{t('取消', 'Cancel')}</button>
          <button className="btn primary" disabled={busy || disabled}>{busy ? t('正在保存…', 'Saving…') : label}</button>
        </footer>
      </form>
    </dialog>
  );
}

type PickerProps = DialogProps & (
  | { create: (group: Group) => void; displayName?: string }
  | { groupId: string; seats: Seat[]; added: () => void }
);

export function EmployeePicker(props: PickerProps) {
  const { t, close } = props;
  const [employees, setEmployees] = useState<Employee[]>();
  const [error, fail] = useState('');
  const [attempt, retry] = useState(0);
  const [query, search] = useState('');
  const [ids, choose] = useState<string[]>([]);
  const adding = 'groupId' in props;
  useEffect(() => {
    let alive = true;
    fail('');
    void groups<{ employees: Employee[] }>('employees').then(r => {
      if (alive) setEmployees(r.employees);
    }).catch(e => { if (alive) fail(String(e)); });
    return () => { alive = false; };
  }, [attempt]);
  const existing = new Set(adding ? props.seats.map(s => s.employeeId) : []);
  const available = employees?.filter(e => !existing.has(e.id));
  const matching = available?.filter(e => [e.name, e.duty].some(s => s?.toLowerCase().includes(query.trim().toLowerCase())));
  const status = {
    active: t('在线', 'Online'), offline: t('离线', 'Offline'),
    paused: t('已暂停', 'Paused'), unconnected: t('未连接', 'Not connected'),
  };
  async function submit(data: FormData) {
    if ('groupId' in props) {
      await groups(props.groupId + '/seats', { employeeId: ids[0] });
      props.added();
    } else {
      const { group } = await groups<{ group: Group }>('', {
        employeeIds: ids, topic: data.get('topic'), displayName: props.displayName,
      });
      props.create(group);
    }
  }
  const prompt = t('搜索数字员工', 'Search digital employees');
  return (
    <Dialog t={t} close={close} title={adding ? t('添加数字员工', 'Add a digital employee') : t('新建群聊', 'New group')}
      label={adding ? t('添加', 'Add') : t('创建群聊', 'Create group') + (ids.length ? ` (${ids.length})` : '')}
      disabled={!ids.length} submit={submit}>
      <input type="search" placeholder={prompt} aria-label={prompt} value={query} onChange={e => search(e.target.value)} />
      <div className="gw-choices" role="group" aria-label={t('数字员工', 'Digital employees')}>
        {error ? <p role="alert">{error} <button type="button" className="btn" onClick={() => retry(attempt + 1)}>{t('重试', 'Retry')}</button></p>
          : !employees ? <p>{t('正在加载…', 'Loading…')}</p>
          : !available?.length ? <p>{t('暂无可添加的数字员工', 'No digital employees available')}</p>
          : !matching?.length ? <p>{t('没有匹配的数字员工', 'No matching employees')}</p>
          : matching.map(e => (
            <label key={e.id}>
              <Avatar name={e.name} />
              <span><strong>{e.name}</strong>{e.duty && <small>{e.duty}</small>}</span>
              <small data-status={e.status}>{status[e.status]}</small>
              <input type={adding ? 'radio' : 'checkbox'} name="employee" value={e.id} checked={ids.includes(e.id)}
                onChange={() => choose(adding ? [e.id] : ids.includes(e.id) ? ids.filter(id => id !== e.id) : [...ids, e.id])} />
            </label>
          ))}
      </div>
      {!adding && <label className="gw-field">{t('群名称（选填）', 'Group name (optional)')}
        <input name="topic" maxLength={120} placeholder={t('留空将使用成员名字', 'Leave blank to use member names')} />
      </label>}
    </Dialog>
  );
}

export function GroupSettings({ t, close, group, modes, saved }: DialogProps & {
  group: Group; modes: Record<string, string>; saved: (updated: Group) => void;
}) {
  const [name, rename] = useState(group.name);
  const initial = useRef(group).current;
  return (
    <Dialog t={t} close={close} title={t('群设置', 'Group settings')} label={t('保存', 'Save')} disabled={!name.trim()}
      submit={async data => {
        // A rename must not undo another manager's mode change while this dialog was open.
        const patch: Record<string, string> = {};
        for (const key of ['name', 'purpose', 'mode'] as const) {
          const value = data.get(key);
          if (typeof value === 'string' && value !== initial[key]) patch[key] = value;
        }
        const result = await groups<{ group: Group }>(group.id, patch, 'PATCH');
        saved(result.group);
      }}>
      <label className="gw-field">{t('群名称', 'Group name')}
        <input name="name" required maxLength={120} value={name} onChange={e => rename(e.target.value)} />
      </label>
      <label className="gw-field">{t('群简介', 'Description')}
        <textarea name="purpose" maxLength={4000} rows={3} defaultValue={initial.purpose} />
      </label>
      <label className="gw-field">{t('协作方式', 'Mode')}
        <select name="mode" defaultValue={initial.mode}>
          {Object.entries(modes).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </label>
    </Dialog>
  );
}
