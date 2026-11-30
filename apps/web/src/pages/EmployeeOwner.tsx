import { useEffect, useState } from 'react';
import { api } from '../api';
import type { Lang } from '../i18n';

/** A member of the company as the directory lists them (/api/v1/tenancy/members). */
interface Member { userId: string; displayName?: string | null; email?: string | null; roles: string[] }

const COPY = {
  en: {
    choose: 'Choose a member', save: 'Hand over', saving: 'Saving…',
    help: 'The owner sees this employee in the Command room, assigns it work and can bind it to their own computer. Its unfinished tasks go to the new owner.',
    done: 'Handed over.', moved: 'Handed over, with {n} unfinished task(s).', failed: 'Could not change the owner. Try again.',
    notMember: 'The owner must be a member of the company.', noRole: '(no role yet)',
  },
  zh: {
    choose: '选择成员', save: '交给 TA', saving: '保存中…',
    help: '负责人能在指挥室看到并 @ 这名员工、给它派活，也能把它绑到自己的电脑上。它还没完成的任务会一起转给新负责人。',
    done: '已更换负责人。', moved: '已更换负责人，{n} 个未完成的任务一起转了过去。', failed: '没有改成，请重试。',
    notMember: '负责人必须是公司里的成员。', noRole: '（还没有角色）',
  },
} as const;

export function memberLabel(member: Member): string {
  return member.displayName || member.email || member.userId;
}

/** The owner (负责人) of a digital employee, and for managers the choice of another member. */
export function EmployeeOwner({ employeeId, owner, ownerLabel, lang, onChanged }: {
  employeeId: string; owner: string | null; ownerLabel: string; lang: Lang; onChanged: () => void;
}) {
  const t = COPY[lang === 'en' ? 'en' : 'zh'];
  const [members, setMembers] = useState<Member[] | null>(null);
  const [choice, setChoice] = useState(owner ?? '');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => { setChoice(owner ?? ''); }, [owner]);
  useEffect(() => {
    let stop = false;
    void api<{ members?: Member[] }>('/api/v1/tenancy/members').then(
      (r) => { if (!stop) setMembers(r.status === 200 && Array.isArray(r.body.members) ? r.body.members : []); },
      () => { if (!stop) setMembers([]); },
    );
    return () => { stop = true; };
  }, []);

  async function save() {
    if (!choice || choice === owner) return;
    setBusy(true); setMessage(null);
    try {
      const r = await api<{ movedTasks?: number; error?: string }>(`/api/v1/knowledge/organization/employees/${encodeURIComponent(employeeId)}/owner`, {
        method: 'PUT', body: JSON.stringify({ ownerUserId: choice }),
      });
      if (r.status >= 400) { setMessage(r.body.error === 'not_a_member' ? t.notMember : t.failed); return; }
      setMessage(r.body.movedTasks ? t.moved.replace('{n}', String(r.body.movedTasks)) : t.done);
      onChanged();
    } catch { setMessage(t.failed); } finally { setBusy(false); }
  }

  // Until the member list is in (and where it cannot be read), the owner is named as before.
  if (members === null || members.length === 0) return <span data-employee-owner>{ownerLabel}</span>;
  const current = members.find((member) => member.userId === owner);
  return <div className="stack" data-employee-owner>
    <div className="row" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <select value={choice} onChange={(event) => setChoice(event.target.value)} disabled={busy} aria-label={t.choose}>
        {!current ? <option value={owner ?? ''}>{owner ? ownerLabel : t.choose}</option> : null}
        {members.map((member) => <option key={member.userId} value={member.userId}>
          {memberLabel(member)}{member.roles.length ? '' : ` ${t.noRole}`}
        </option>)}
      </select>
      <button type="button" className="btn small" disabled={busy || !choice || choice === owner} onClick={() => void save()}>{busy ? t.saving : t.save}</button>
    </div>
    <p className="helper">{t.help}</p>
    {message ? <p role="status">{message}</p> : null}
  </div>;
}
