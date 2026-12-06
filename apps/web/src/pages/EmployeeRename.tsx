import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import type { Lang } from '../i18n';

const COPY = {
  en: {
    rename: 'Rename', name: 'New name', save: 'Save', saving: 'Saving…', cancel: 'Cancel',
    taken: 'There is already a digital employee with this name. Choose another.',
    invalid: 'Give it a name of at most 40 characters, without @.',
    forbidden: 'Only its owner or a manager can rename it.', failed: 'Could not rename it. Try again.',
    help: 'People @mention it by the new name at once. Its tasks, computer and history stay with it.',
  },
  zh: {
    rename: '改名', name: '新名字', save: '保存', saving: '保存中…', cancel: '取消',
    taken: '公司里已经有同名的数字员工，换一个名字。',
    invalid: '请填写名字（最多 40 个字，不能带 @）。',
    forbidden: '只有它的负责人或管理员可以改名。', failed: '没有改成，请重试。',
    help: '改名后大家马上用新名字 @ 它。它的任务、绑定的电脑和历史记录都不变。',
  },
} as const;

/**
 * Gives a digital employee another name. The member who answers for it, or a manager, may do so; the server checks.
 * Only the name changes: tasks, the computer it is bound to and its history go by its id.
 */
export function EmployeeRename({ employeeId, name, lang, onRenamed }: {
  employeeId: string; name: string; lang: Lang; onRenamed: (name: string) => void;
}) {
  const t = COPY[lang === 'en' ? 'en' : 'zh'];
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (!open) setDraft(name); }, [name, open]);

  async function save(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    const next = draft.replace(/\s+/g, ' ').trim();
    if (!next || next.length > 40 || next.includes('@')) { setError(t.invalid); return; }
    if (next === name) { setOpen(false); return; }
    setBusy(true); setError(null);
    try {
      const res = await api<{ employee?: { name: string }; error?: string }>(`/api/v1/workers/employees/${encodeURIComponent(employeeId)}/name`, {
        method: 'PUT', body: JSON.stringify({ name: next }),
      });
      if (res.status === 200 && res.body.employee) { setOpen(false); onRenamed(res.body.employee.name); return; }
      const code = res.body.error;
      setError(code === 'name_taken' ? t.taken : code === 'invalid_input' ? t.invalid : code === 'forbidden' ? t.forbidden : t.failed);
    } catch { setError(t.failed); } finally { setBusy(false); }
  }

  if (!open) {
    return <button type="button" className="btn small" data-rename-employee={employeeId} onClick={() => { setError(null); setOpen(true); }}>{t.rename}</button>;
  }
  return <form className="employee-rename" data-rename-form={employeeId} onSubmit={(event) => void save(event)}>
    <label className="sr-only" htmlFor={`rename-${employeeId}`}>{t.name}</label>
    <input id={`rename-${employeeId}`} value={draft} maxLength={40} autoFocus disabled={busy} onChange={(event) => setDraft(event.target.value)} />
    <button className="btn small primary" disabled={busy || !draft.trim()}>{busy ? t.saving : t.save}</button>
    <button type="button" className="btn small" disabled={busy} onClick={() => setOpen(false)}>{t.cancel}</button>
    <p className="helper">{t.help}</p>
    {error ? <p className="warn" role="alert">{error}</p> : null}
  </form>;
}
