import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import type { Lang } from '../i18n';
import { Icon } from '../components/Icon';

/**
 * Groups in the command room: one conversation per project or line of work, each with its own digital employees,
 * people and Super Agent. Every company has the company room (room-1); owners and the people who answer for a
 * digital employee start more. The list and every rule come from /api/v1/room/rooms.
 */
export const DEFAULT_ROOM_ID = 'room-1';
const CURRENT_KEY = 'superagent.room.current';

export interface RoomGroup {
  id: string;
  name: string;
  purpose: string;
  isDefault: boolean;
  allEmployees: boolean;
  employees: Array<{ id: string; name: string; status: string; ownerUserId: string }>;
  memberUserIds: string[];
  createdByUserId: string;
  createdAt: string;
  archivedAt: string | null;
  canManage: boolean;
}

interface Member { userId: string; displayName?: string | null; email?: string | null; roles: string[] }
interface Assignable { id: string; name: string; duty: string; status: string; ownerUserId: string }

const COPY = {
  en: {
    groups: 'Groups', company: 'Company room', newGroup: 'New group', settings: 'Group settings', switchTo: 'Switch group',
    createTitle: 'New group', editTitle: 'Group settings', name: 'Name', namePh: 'e.g. Website redesign',
    purpose: 'What this group is for', purposePh: 'The project or line of work. Super Agent reads this to explain the work to employees.',
    employees: 'Digital employees in this group', noEmployees: 'You have no digital employees you can add yet.',
    notYours: 'added by someone else', people: 'People in this group', peopleHelp: 'Whoever answers for one of the group’s employees is in it as well.',
    create: 'Create group', save: 'Save', saving: 'Saving…', close: 'Close', archive: 'Archive group',
    archiveConfirm: 'Archive this group? It leaves everyone’s list and takes no new messages. Its history and tasks are kept.',
    allEmployees: 'Every digital employee and everyone in the company is in the company room.',
    failed: 'Could not save. Try again.', invalid: 'Give the group a name (at most 40 characters).',
    forbidden: 'You can only add digital employees you are responsible for.', you: '(you)',
  },
  zh: {
    groups: '群', company: '公司总群', newGroup: '新建群', settings: '群设置', switchTo: '切换群',
    createTitle: '新建群', editTitle: '群设置', name: '群名称', namePh: '例如：官网改版',
    purpose: '这个群负责什么', purposePh: '项目或事务的说明。Super Agent 会据此向员工解释需求。',
    employees: '群里的数字员工', noEmployees: '你还没有可以拉进群的数字员工。',
    notYours: '由其他人加入', people: '群里的人', peopleHelp: '负责群里某位数字员工的人，也自动在群里。',
    create: '建群', save: '保存', saving: '保存中…', close: '关闭', archive: '归档这个群',
    archiveConfirm: '归档这个群？它会从所有人的列表里移除，不再接收新消息；历史消息和任务会保留。',
    allEmployees: '公司总群包含公司里所有数字员工和所有人。',
    failed: '没有保存成功，请重试。', invalid: '请填写群名称（最多 40 个字）。',
    forbidden: '你只能把自己负责的数字员工拉进群。', you: '（我）',
  },
} as const;

export function groupCopy(lang: Lang) {
  return COPY[lang === 'en' ? 'en' : 'zh'];
}

/** The group this browser last had open, if it is still in the list; otherwise the company room. */
export function chooseRoom(rooms: readonly Pick<RoomGroup, 'id'>[], wanted: string | null): string {
  if (wanted && rooms.some((room) => room.id === wanted)) return wanted;
  return rooms[0]?.id ?? DEFAULT_ROOM_ID;
}

export function rememberedRoom(): string | null {
  try { return localStorage.getItem(CURRENT_KEY); } catch { return null; }
}

export function rememberRoom(roomId: string): void {
  try { localStorage.setItem(CURRENT_KEY, roomId); } catch { /* private mode */ }
}

/** The display name of a group: the company room by its translated name. */
export function roomLabel(room: Pick<RoomGroup, 'name' | 'isDefault'> | null, lang: Lang): string {
  if (!room) return groupCopy(lang).company;
  return room.isDefault ? groupCopy(lang).company : room.name;
}

/** The group picker on the room's title row: the open group, the others, and starting a new one. */
export function RoomSwitcher({ rooms, current, canCreate, lang, onSelect, onCreate, onSettings }: {
  rooms: RoomGroup[]; current: string; canCreate: boolean; lang: Lang;
  onSelect: (roomId: string) => void; onCreate: () => void; onSettings: () => void;
}) {
  const t = groupCopy(lang);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  const room = rooms.find((item) => item.id === current) ?? null;
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (box.current && !box.current.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  return (
    <div className="room-groups" ref={box} data-room={current}>
      <button type="button" className="room-group-current" aria-haspopup="listbox" aria-expanded={open} aria-label={t.switchTo}
        onClick={() => setOpen((value) => !value)} onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false); }}>
        <span className="room-group-hash" aria-hidden="true">#</span>
        <span className="room-group-name">{roomLabel(room, lang)}</span>
        <span className="room-group-caret" aria-hidden="true">▾</span>
      </button>
      {room?.canManage && !room.isDefault ? (
        <button type="button" className="btn room-group-settings" onClick={onSettings} title={t.settings} aria-label={t.settings}>
          <Icon name="settings" size={14} />
        </button>
      ) : null}
      {open ? (
        <div className="room-group-menu">
          <ul role="listbox" aria-label={t.groups}>
            {rooms.map((item) => (
              <li key={item.id} role="option" aria-selected={item.id === current}>
                <button type="button" onClick={() => { setOpen(false); onSelect(item.id); }} data-room-option={item.id}>
                  <span className="room-group-hash" aria-hidden="true">#</span>
                  <span className="room-group-option-name">{roomLabel(item, lang)}</span>
                  {item.purpose ? <small>{item.purpose}</small> : null}
                </button>
              </li>
            ))}
          </ul>
          {canCreate ? (
            <button type="button" className="room-group-new" onClick={() => { setOpen(false); onCreate(); }}>
              <span aria-hidden="true">+</span> {t.newGroup}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function memberName(member: Member): string {
  return member.displayName || member.email || member.userId;
}

/**
 * Start a group, or change one: its name, what it is for, its digital employees and its people. Someone who is not
 * an owner lists only the employees they answer for; the others already in the group stay (the server keeps them).
 */
export function RoomGroupSheet({ room, viewerId, lang, onClose, onSaved, onArchived }: {
  room: RoomGroup | null; viewerId: string | null; lang: Lang;
  onClose: () => void; onSaved: (room: RoomGroup) => void; onArchived: (roomId: string) => void;
}) {
  const t = groupCopy(lang);
  const [name, setName] = useState(room?.name ?? '');
  const [purpose, setPurpose] = useState(room?.purpose ?? '');
  const [picked, setPicked] = useState<Set<string>>(() => new Set(room?.employees.map((employee) => employee.id) ?? []));
  const [people, setPeople] = useState<Set<string>>(() => new Set(room?.memberUserIds ?? []));
  const [assignable, setAssignable] = useState<Assignable[] | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    void api<{ employees?: Assignable[] }>('/api/v1/room/roster').then(({ body }) => { if (!stop) setAssignable(body.employees ?? []); }, () => { if (!stop) setAssignable([]); });
    void api<{ members?: Member[] }>('/api/v1/tenancy/members').then(({ body }) => { if (!stop) setMembers(body.members ?? []); }, () => { if (!stop) setMembers([]); });
    return () => { stop = true; };
  }, []);

  const mine = new Set((assignable ?? []).map((employee) => employee.id));
  // Employees already in the group that this person cannot change: shown, kept, not editable.
  const others = (room?.employees ?? []).filter((employee) => !mine.has(employee.id));

  const toggle = (set: Set<string>, id: string, update: (next: Set<string>) => void) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id); else next.add(id);
    update(next);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || name.trim().length > 40) { setError(t.invalid); return; }
    setBusy(true);
    setError(null);
    const payload = {
      name: name.trim(),
      purpose: purpose.trim(),
      employeeIds: [...picked].filter((id) => mine.has(id) || others.some((employee) => employee.id === id)),
      memberUserIds: [...people],
    };
    try {
      const res = await api<{ room?: RoomGroup; error?: string }>(room ? `/api/v1/room/rooms/${encodeURIComponent(room.id)}` : '/api/v1/room/rooms', {
        method: room ? 'PATCH' : 'POST', body: JSON.stringify(payload),
      });
      if (res.body.room && res.status < 300) onSaved(res.body.room);
      else setError(res.body.error === 'forbidden' ? t.forbidden : res.body.error === 'invalid_room' ? t.invalid : t.failed);
    } catch {
      setError(t.failed);
    } finally {
      setBusy(false);
    }
  }

  async function archive() {
    if (!room || !window.confirm(t.archiveConfirm)) return;
    setBusy(true);
    const res = await api<{ room?: RoomGroup; error?: string }>(`/api/v1/room/rooms/${encodeURIComponent(room.id)}/archive`, { method: 'POST', body: '{}' })
      .catch(() => ({ status: 0, body: {} as { room?: RoomGroup } }));
    setBusy(false);
    if (res.status < 300 && res.body.room) onArchived(room.id);
    else setError(t.failed);
  }

  return (
    <div className="room-sheet-backdrop" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <aside className="room-sheet room-group-sheet" role="dialog" aria-modal="true" aria-label={room ? t.editTitle : t.createTitle}
        onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
        <button type="button" className="btn room-sheet-close" onClick={onClose} aria-label={t.close}>×</button>
        <h2>{room ? t.editTitle : t.createTitle}</h2>
        <form className="stack" onSubmit={(event) => void submit(event)}>
          <label className="field"><span>{t.name}</span>
            <input value={name} maxLength={40} placeholder={t.namePh} autoFocus onChange={(event) => setName(event.target.value)} /></label>
          <label className="field"><span>{t.purpose}</span>
            <textarea rows={3} value={purpose} maxLength={500} placeholder={t.purposePh} onChange={(event) => setPurpose(event.target.value)} /></label>
          <fieldset className="room-group-pick">
            <legend>{t.employees}</legend>
            {assignable === null ? <p className="helper">…</p> : assignable.length === 0 && others.length === 0 ? <p className="helper">{t.noEmployees}</p> : null}
            {(assignable ?? []).map((employee) => (
              <label key={employee.id} className="room-group-check">
                <input type="checkbox" checked={picked.has(employee.id)} onChange={() => toggle(picked, employee.id, setPicked)} />
                <span>@{employee.name}</span>{employee.duty ? <small>{employee.duty}</small> : null}
              </label>
            ))}
            {others.map((employee) => (
              <label key={employee.id} className="room-group-check is-locked">
                <input type="checkbox" checked disabled />
                <span>@{employee.name}</span><small>{t.notYours}</small>
              </label>
            ))}
          </fieldset>
          <fieldset className="room-group-pick">
            <legend>{t.people}</legend>
            <p className="helper">{t.peopleHelp}</p>
            {members === null ? <p className="helper">…</p> : members.map((member) => {
              const self = member.userId === viewerId || member.userId === room?.createdByUserId;
              return (
                <label key={member.userId} className={`room-group-check${self ? ' is-locked' : ''}`}>
                  <input type="checkbox" checked={self || people.has(member.userId)} disabled={self}
                    onChange={() => toggle(people, member.userId, setPeople)} />
                  <span>{memberName(member)}{member.userId === viewerId ? ` ${t.you}` : ''}</span>
                </label>
              );
            })}
          </fieldset>
          {error ? <p className="warn" role="alert">{error}</p> : null}
          <div className="room-group-actions">
            <button className="btn primary" disabled={busy}>{busy ? t.saving : room ? t.save : t.create}</button>
            {room && !room.isDefault ? <button type="button" className="btn" disabled={busy} onClick={() => void archive()}>{t.archive}</button> : null}
          </div>
        </form>
      </aside>
    </div>
  );
}
