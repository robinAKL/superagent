// v2 group workspace — all reads and mutations use the authenticated company API.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useLang } from '../i18n';
import { groups, action, roomData, type Group, type Room, type Seat, type Task, type Args } from './groupClient';
import { Avatar, Thread, Ticket, type Run, type Words } from './GroupThread';
import { GroupDocs } from './GroupDocs';
import './groupWorkspace.css';
import { EmployeePicker, GroupSettings } from './GroupDialogs';

/** Member list badge: 「群主」only when seat.userId matches group.createdBy; other managers are「主持人」. */
function seatBadge(person: Seat, group: Group, t: Words): string {
  if (person.kind === 'agent') return person.adapter === 'employee' ? t('数字员工', 'Digital employee') : person.adapter ?? 'agent';
  if (group.createdBy && person.userId && person.userId === group.createdBy) return t('群主', 'Owner');
  if (person.role === 'manager') return t('主持人', 'Host');
  return t('成员', 'Member');
}

/** Agent Room WorkPanel lane order: active work first, then backlog, then closed. */
const LANE_ORDER = ['in_progress', 'awaiting_review', 'blocked', 'todo', 'rejected', 'done', 'cancelled'] as const;

/** Kanban board matching Agent Room: state lanes with expandable cards (replaces timeline). */
function TaskKanban({
  tasks,
  status,
  me,
  run,
  t,
}: {
  tasks: Task[];
  status: Record<string, string>;
  me?: Seat;
  run: Run;
  t: Words;
}) {
  const [showAllDone, setShowAllDone] = useState(false);
  return (
    <div className="gw-kanban" aria-label={t('任务看板', 'Task board')}>
      {LANE_ORDER.map((state) => {
        const lane = tasks.filter((a) => a.state === state);
        if (!lane.length) return null;
        if (state === 'done') {
          const visible = showAllDone ? lane : lane.slice(-3).reverse();
          return (
            <section key={state} className="gw-lane" data-state={state}>
              <header className="gw-lane-head">
                {status[state] ?? state} · {lane.length}
              </header>
              <div className="gw-lane-done">
                {visible.map((a) => (
                  <details key={a.id} className="gw-done-row">
                    <summary title={a.title}>
                      <span aria-hidden>✓</span>
                      <small>{a.id}</small>
                      <b>{a.title}</b>
                    </summary>
                    <Ticket task={a} me={me} run={run} t={t} />
                  </details>
                ))}
                {lane.length > 3 && (
                  <button type="button" className="gw-lane-more" onClick={() => setShowAllDone((s) => !s)}>
                    {showAllDone ? t('收起', 'Show fewer') : t(`显示全部 ${lane.length} →`, `Show all ${lane.length} →`)}
                  </button>
                )}
              </div>
            </section>
          );
        }
        return (
          <section key={state} className="gw-lane" data-state={state}>
            <header className="gw-lane-head">
              {status[state] ?? state} · {lane.length}
            </header>
            <ul className="gw-lane-cards">
              {lane.map((a) => (
                <li key={a.id}>
                  <details className="gw-card" data-state={a.state}>
                    <summary title={a.title}>
                      <div className="gw-card-meta">
                        <small>{a.id}</small>
                        {a.owner && <em>@{a.owner}</em>}
                      </div>
                      <b>{a.title}</b>
                      <span>
                        {a.verifier
                          ? `${t('验收', 'Review')} ${a.verifier}`
                          : status[a.state] ?? a.state}
                      </span>
                    </summary>
                    <Ticket task={a} me={me} run={run} t={t} />
                  </details>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

const queryGroup = () => new URLSearchParams(location.hash.split('?')[1]).get('group') || '';
const selectGroup = (id: string) => {
  location.hash = 'room?group=' + encodeURIComponent(id);
};
/** Palette (T-12): gold is the default, chosen by Robin. `?palette=gold|base` in the page URL still shows the comparison switch. */
type Palette = 'base' | 'gold';
const previewPalette = (): Palette | null => {
  const p = new URLSearchParams(location.search).get('palette');
  return p === 'gold' || p === 'base' ? p : null;
};
export function GroupWorkspace({ displayName }: { displayName?: string }) {
  const [lang] = useLang();
  const t: Words = (zh, en) => (lang === 'zh' ? zh : en);
  const [list, setList] = useState<Group[]>();
  const [selected, select] = useState(queryGroup);
  const [filter, search] = useState('');
  const [creating, create] = useState(false);
  const [error, fail] = useState('');
  const [preview] = useState(previewPalette);
  const [palette, paint] = useState<Palette>(preview ?? 'gold');
  const load = useCallback(async () => {
    const { groups: g } = await groups<{ groups: Group[] }>('');
    setList([...g].reverse());
    fail('');
  }, []);
  useEffect(() => {
    const change = () => {
      select(queryGroup());
      create(false);
    };
    const refresh = () => void load().catch((e) => fail(e.message));
    change();
    refresh();
    const timer = setInterval(refresh, 15000);
    window.addEventListener('hashchange', change);
    return () => {
      clearInterval(timer);
      window.removeEventListener('hashchange', change);
    };
  }, [load]);
  const active = list?.find((g) => g.id === selected) ?? list?.[0];
  useEffect(() => {
    if (!selected && active) select(active.id);
  }, [active, selected]);
  const modes: Record<string, string> = {
    open: t('自由协作', 'Open'),
    sequential: t('依次发言', 'Sequential'),
    deliver: t('交付模式', 'Delivery'),
  };
  return (
    <div className="gw" data-palette={palette}>
      <aside className="gw-list">
        <div className="gw-row">
          <h2>{t('我的群聊', 'My groups')}</h2>
          <button className="btn quiet" onClick={() => create(!creating)}>
            {creating ? t('取消', 'Cancel') : t('＋ 新建', '＋ New')}
          </button>
        </div>
        {preview && (
          <div className="gw-palette" role="group" aria-label={t('配色预览', 'Palette preview')}>
            {(['base', 'gold'] as const).map((p) => (
              <button key={p} type="button" aria-pressed={palette === p} onClick={() => paint(p)}>
                {p === 'base' ? t('原色', 'Original') : t('金色', 'Gold')}
              </button>
            ))}
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        <input
          type="search"
          aria-label={t('搜索群聊', 'Search groups')}
          placeholder={t('搜索群聊', 'Search groups')}
          value={filter}
          onChange={(e) => search(e.target.value)}
        />
        <div className="gw-groups">
          {list
            ?.filter((g) => g.name.toLowerCase().includes(filter.trim().toLowerCase()))
            .map((g) => (
              <a href={'#room?group=' + g.id} key={g.id} aria-current={g.id === active?.id ? 'page' : undefined}>
                <span aria-hidden>#</span>
                <div>
                  {g.name}
                  <small>{modes[g.mode]}</small>
                </div>
              </a>
            ))}
          {list?.length && !list.some((g) => g.name.toLowerCase().includes(filter.trim().toLowerCase())) ? (
            <small>{t('没有匹配的群', 'No groups found')}</small>
          ) : null}
        </div>
      </aside>
      {creating && (
        <EmployeePicker t={t} close={() => create(false)} displayName={displayName} create={group => {
          setList(current => [group, ...(current ?? []).filter(g => g.id !== group.id)]);
          search('');
          select(group.id);
          selectGroup(group.id);
        }} />
      )}
      {active ? (
        <Conversation key={active.id} id={active.id} t={t} modes={modes}
          updated={group => setList(current => current?.map(g => g.id === group.id ? group : g))} />
      ) : (
        <div className="gw-empty">
          {list ? (
            <>
              <h2>{t('创建第一个协作群', 'Start your first group')}</h2>
              <button className="btn primary" onClick={() => create(true)}>
                {t('新建群聊', 'New group')}
              </button>
            </>
          ) : error ? (
            <button className="btn" onClick={() => void load().catch((e) => fail(e.message))}>
              {t('重试', 'Retry')}
            </button>
          ) : (
            t('正在加载群聊…', 'Loading groups…')
          )}
        </div>
      )}
    </div>
  );
}

function Conversation({ id, t, modes, updated }: {
  id: string; t: Words; modes: Record<string, string>; updated: (group: Group) => void;
}) {
  const [dialog, setDialog] = useState<'settings' | 'employees' | null>(null);
  const [room, setRoom] = useState<Room>();
  const [seatId, choose] = useState('');
  const [tab, show] = useState('chat');
  const [panel, open] = useState('');
  const [text, write] = useState('');
  const [reply, quote] = useState<number>();
  const [error, fail] = useState('');
  const [offline, notice] = useState('');
  const [busy, setBusy] = useState(false);
  const [memberType, kind] = useState('agent');
  type Device = { id: string; name: string; kind: string; createdBy: string; revokedAt: number | null };
  const [devices, setDevices] = useState<Device[]>([]);
  useEffect(() => {
    if (panel !== 'seats') return;
    let alive = true;
    void Promise.all([
      api<{ workers: Device[] }>('/api/v1/workers'),
      api<{ viewer: { userId: string } }>('/api/v1/room/roster'),
    ])
      .then(([workers, roster]) => {
        if (!alive) return;
        const user = roster.body.viewer?.userId;
        setDevices(
          (workers.body.workers ?? []).filter(
            (d) => user && d.createdBy === user && d.kind === 'link' && d.revokedAt === null,
          ),
        );
      })
      .catch(() => {
        if (alive) setDevices([]);
      });
    return () => {
      alive = false;
    };
  }, [panel]);
  const cached = useRef<Room>();
  const version = useRef(0);
  const stream = useRef<HTMLDivElement>(null);
  const draft = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const refresh = useCallback(async () => {
    const n = ++version.current;
    try {
      const next = await roomData(id, seatId, cached.current);
      if (n === version.current) {
        cached.current = next;
        setRoom(next);
        notice('');
      }
    } catch (e) {
      if (n === version.current) {
        notice(String(e));
        if (String(e).includes('forbidden')) {
          setRoom(undefined);
          cached.current = undefined;
        }
      }
    }
  }, [id, seatId]);
  useEffect(() => {
    let alive = true,
      timer: number;
    async function tick() {
      if (!cached.current || !document.hidden) await refresh();
      if (alive) timer = window.setTimeout(tick, 4000);
    }
    void tick();
    return () => {
      alive = false;
      version.current++;
      clearTimeout(timer);
    };
  }, [refresh]);
  useEffect(() => {
    const el = stream.current;
    if (el && follow.current && tab === 'chat') el.scrollTop = el.scrollHeight;
  }, [room, tab]);
  if (!room)
    return (
      <div className="gw-empty">
        {offline || t('正在加载消息…', 'Loading messages…')}
        {offline && (
          <button className="btn" onClick={() => void refresh()}>
            {t('重试', 'Retry')}
          </button>
        )}
      </div>
    );
  const live = room;
  const { seats, messages, discussions, tasks } = live;
  const mine = seats.filter((s) => live.mySeatIds.includes(s.id));
  const me = mine.find((s) => s.id === seatId) ?? mine.find((s) => s.kind === 'human') ?? mine[0];
  const name = (key: string) => seats.find((s) => s.id === key)?.displayName ?? t('系统', 'System');
  const manage = Boolean(live.canManage);
  const canChangeMode = live.canModerate || manage;
  function groupSaved(group: Group) {
    version.current++;
    cached.current = { ...(cached.current ?? live), group };
    setRoom(cached.current);
    updated(group);
    void refresh();
  }
  async function changeMode(mode: string) {
    if (busy || !canChangeMode || mode === live.group.mode) return;
    setBusy(true);
    fail('');
    try {
      const result = await groups<{ group: Group }>(id, { mode }, 'PATCH');
      groupSaved(result.group);
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy(false);
    }
  }
  const run: Run = async (op, args, done) => {
    if (busy) return;
    setBusy(true);
    fail('');
    try {
      if (op === 'seats') await groups(id + '/seats', args);
      else await action(id, op, { ...args, seatId: me?.id });
      done?.();
      open('');
      follow.current = true;
      await refresh();
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy(false);
    }
  };
  async function removeSeat(seatId: string, label: string) {
    if (busy || !manage) return;
    if (!window.confirm(t(`确定移除「${label}」？`, `Remove “${label}”?`))) return;
    setBusy(true);
    fail('');
    try {
      await groups(id + '/seats/' + seatId, undefined, 'DELETE');
      follow.current = true;
      await refresh();
    } catch (e) {
      fail(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function deleteGroup() {
    if (busy || !manage) return;
    const groupName = live.group.name;
    if (
      !window.confirm(
        t(`确定删除群聊「${groupName}」？此操作不可恢复。`, `Delete group “${groupName}”? This cannot be undone.`),
      )
    ) {
      return;
    }
    const typed = window.prompt(
      t(`请再次输入群名「${groupName}」以确认删除`, `Type the group name “${groupName}” to confirm`),
      '',
    );
    if (typed !== groupName) {
      if (typed !== null) fail(t('群名不匹配，已取消删除。', 'Name did not match; delete cancelled.'));
      return;
    }
    setBusy(true);
    fail('');
    try {
      await groups(id, undefined, 'DELETE');
      location.hash = 'room';
    } catch (e) {
      fail(String(e));
      setBusy(false);
    }
  }
  const tabs: Record<string, string> = {
    chat: t('消息', 'Chat'),
    discuss: t('讨论', 'Discussions') + ' ' + discussions.length,
    task: t('任务看板', 'Task board') + ' ' + tasks.length,
    docs: t('文档', 'Docs'),
    members: t('成员', 'Members') + ' ' + seats.length,
  };
  const options = seats.map((s) => (
    <option key={s.id} value={s.displayName}>
      {s.displayName}
    </option>
  ));
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget),
      args: Args = Object.fromEntries(data),
      clientMessageId = crypto.randomUUID();
    if (panel === 'seats') return run('seats', args, () => show('members'));
    if (panel === 'discuss')
      return run(
        'discuss',
        {
          ...args,
          action: 'start',
          participants: data.getAll('participants'),
          rounds: Number(args.rounds),
          clientMessageId,
        },
        () => show('discuss'),
      );
    if (panel === 'task')
      return run('send', { kind: 'assign', task: args, text: args.title, clientMessageId }, () =>
        show(window.matchMedia('(min-width: 1001px)').matches ? 'chat' : 'task'),
      );
    if (text.trim())
      run('send', { kind: 'chat', text: text.trim(), replyToSeq: reply, clientMessageId }, () => {
        write('');
        quote(undefined);
      });
  }
  const toggle = (s: string) => {
    fail('');
    open(panel === s ? '' : s);
  };
  const mention = (s: string) => {
    show('chat');
    open('');
    write((v) => v + '@' + s + ' ');
    requestAnimationFrame(() => draft.current?.focus());
  };
  const newMember = t('添加成员', 'Add member'),
    newTask = t('派工', 'Assign'),
    newTopic = t('发起讨论', 'Start discussion');
  const complete = tasks.filter((a) => a.state === 'done').length;
  const status: Record<string, string> = {
    in_progress: t('进行中', 'In progress'),
    awaiting_review: t('待验收', 'In review'),
    todo: t('待认领', 'To do'),
    blocked: t('受阻', 'Blocked'),
    rejected: t('已退回', 'Rejected'),
    done: t('已完成', 'Done'),
    cancelled: t('已取消', 'Cancelled'),
  };
  const boardTitle = t('任务看板', 'Task board');
  const goBoard = () => {
    show('task');
    open('');
  };
  return (
    <>
      {dialog === 'settings' && canChangeMode && (
        <GroupSettings t={t} group={live.group} modes={modes} close={() => setDialog(null)}
          saved={groupSaved} />
      )}
      {dialog === 'employees' && manage && (
        <EmployeePicker t={t} groupId={id} seats={seats} close={() => setDialog(null)}
          added={() => { open(''); show('members'); void refresh(); }} />
      )}
      <div className="gw-main">
        <button type="button" className="gw-compact" onClick={() => (tab === 'task' ? show('chat') : goBoard())}>
          <b>{tab === 'task' ? t('返回消息', 'Back to chat') : boardTitle}</b>
          <progress value={complete} max={tasks.length || 1} />
          <span>
            {complete}/{tasks.length} {t('已完成', 'done')} ›
          </span>
        </button>
        <header className="gw-row">
          <div className="gw-heading">
            <h1>{room.group.name}</h1>
            {canChangeMode && (
              <button className="gw-link" type="button" disabled={busy} onClick={() => setDialog('settings')}>
                {t('群设置', 'Group settings')}
              </button>
            )}
            {canChangeMode ? (
              <div className="gw-modes" role="group" aria-label={t('协作方式', 'Mode')}>
                {Object.entries(modes).map(([mode, label]) => (
                  <button key={mode} type="button" data-mode={mode} aria-pressed={room.group.mode === mode}
                    disabled={busy} onClick={() => void changeMode(mode)}>{label}</button>
                ))}
              </div>
            ) : <small>{modes[room.group.mode]}</small>}
          </div>
          {mine.length > 1 ? (
            <select
              disabled={busy}
              value={me?.id}
              aria-label={t('发言身份', 'Speak as')}
              onChange={(e) => {
                choose(e.target.value);
                open('');
                fail('');
                write('');
                quote(undefined);
              }}
            >
              {mine.map((s) => (
                <option value={s.id} key={s.id}>
                  {s.displayName}
                </option>
              ))}
            </select>
          ) : (
            <small>{me?.displayName ?? t('只读', 'Read only')}</small>
          )}
        </header>
        <div className="gw-row gw-nav">
          <nav>
            {Object.entries(tabs).map(([k, v]) => (
              <button
                key={k}
                data-tab={k}
                aria-pressed={tab === k}
                onClick={() => {
                  show(k);
                  open('');
                  fail('');
                  follow.current = true;
                }}
              >
                {v}
              </button>
            ))}
          </nav>
          <div>
            {me && (
              <>
                <button className="btn quiet" onClick={() => toggle('task')}>
                  {newTask}
                </button>
                <button className="btn" onClick={() => toggle('discuss')}>
                  {newTopic}
                </button>
              </>
            )}
          </div>
        </div>
        {(offline || error) && (
          <div role="alert">
            {error || offline}{' '}
            <button
              className="btn quiet"
              onClick={() => {
                fail('');
                void refresh();
              }}
            >
              {t('刷新', 'Refresh')}
            </button>
          </div>
        )}
        <div
          className="gw-scroll"
          ref={stream}
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          {tab === 'chat' &&
            messages.map((m) => {
              if (m.kind === 'system' && m.tags?.[0] === 'MODE_CHANGE') {
                const [, from, to] = m.tags;
                return <div key={m.id} className="gw-mode-event" role="status">
                  {t('协作方式已切换', 'Mode changed')} · {modes[from!] ?? from} → {modes[to!] ?? to}
                </div>;
              }
              const who = name(m.authorSeatId),
                topic = discussions.find((d) => d.sourceMessageSeq === m.seq);
              return (
                <article key={m.id} className="gw-post">
                  <Avatar name={who} />
                  <div>
                    <div className="gw-row">
                      <b>{who}</b>
                      <small>
                        {new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </small>
                      {me && (
                        <button
                          className="gw-link"
                          onClick={() => {
                            quote(m.seq);
                            open('');
                            requestAnimationFrame(() => draft.current?.focus());
                          }}
                        >
                          {t('回复', 'Reply')}
                        </button>
                      )}
                    </div>
                    {m.replyToSeq && <small>↳ {messages.find((x) => x.seq === m.replyToSeq)?.body.slice(0, 90)}</small>}
                    {topic ? <Thread topic={topic} t={t} me={me} run={run} /> : <p>{m.body}</p>}
                    {m.action === 'assign' && (
                      <button className="gw-link" onClick={() => show('task')}>
                        {t('查看任务', 'View task')}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          {tab === 'discuss' && discussions.map((d) => <Thread key={d.id} topic={d} t={t} me={me} run={run} />)}
          {tab === 'task' && (
            <>
              {room.group.mode === 'deliver' &&
                !room.group.planStartedAt &&
                (me?.role === 'manager' || me?.id === room.group.leadSeatId) && (
                  <button className="btn" onClick={() => run('task', { action: 'plan_start' })}>
                    {t('启动交付计划', 'Start plan')}
                  </button>
                )}
              {tasks.length > 0 && <TaskKanban tasks={tasks} status={status} me={me} run={run} t={t} />}
            </>
          )}
          {tab === 'docs' && (
            <GroupDocs
              key={id}
              groupId={id}
              seatId={me?.id}
              canWrite={Boolean(me && me.role !== 'guest')}
              canManage={manage}
              t={t}
              busy={busy}
              onBusy={setBusy}
              onError={fail}
            />
          )}
          {tab === 'members' && (
            <>
              {seats.map((s) => (
                <div key={s.id} className="gw-row gw-member">
                  <Avatar name={s.displayName} />
                  <strong>{s.displayName}</strong>
                  <small>{seatBadge(s, live.group, t)}</small>
                  {me && s.id !== me.id && (
                    <button className="btn quiet" disabled={busy} onClick={() => mention(s.displayName)}>
                      @{t('提及', 'Mention')}
                    </button>
                  )}
                  {manage && s.id !== me?.id && (
                    <button
                      className="btn quiet"
                      disabled={busy}
                      onClick={() => void removeSeat(s.id, s.displayName)}
                    >
                      {s.kind === 'agent' ? t('移除 Agent', 'Remove agent') : t('移除成员', 'Remove member')}
                    </button>
                  )}
                </div>
              ))}
              {manage && (
                <div className="gw-row">
                  <button className="btn primary" disabled={busy} onClick={() => setDialog('employees')}>
                    {t('添加数字员工', 'Add digital employee')}
                  </button>
                  <button className="btn quiet" disabled={busy} onClick={() => toggle('seats')}>
                    {newMember}
                  </button>
                  <button className="btn quiet" disabled={busy} onClick={() => void deleteGroup()}>
                    {t('删除群聊', 'Delete group')}
                  </button>
                </div>
              )}
            </>
          )}
          {((tab === 'chat' && !messages.length) ||
            (tab === 'task' && !tasks.length) ||
            (tab === 'discuss' && !discussions.length)) && (
            <p className="gw-empty">
              {tab === 'chat'
                ? t('和群成员打个招呼吧。', 'Send the first message.')
                : tab === 'task'
                  ? t('还没有任务。选择派工并指定验收人。', 'Assign a task and choose a reviewer.')
                  : t('尚无讨论。选择发起讨论，邀请成员。', 'Start a discussion with group members.')}
            </p>
          )}
        </div>
        {panel ? (
          <form key={panel} className="gw-form" onSubmit={submit}>
            <div className="gw-row">
              <b>{panel === 'task' ? newTask : panel === 'seats' ? newMember : newTopic}</b>
              <button type="button" className="btn quiet" onClick={() => toggle(panel)}>
                {t('取消', 'Cancel')}
              </button>
            </div>
            {panel === 'seats' ? (
              <>
                <select
                  name="kind"
                  aria-label={t('成员类型', 'Member type')}
                  value={memberType}
                  onChange={(e) => kind(e.target.value)}
                >
                  <option value="agent">Agent</option>
                  {room.canManage && <option value="human">{t('同事', 'Person')}</option>}
                </select>
                <input name="displayName" required placeholder={t('群内显示名', 'Display name')} />
                {memberType === 'human' ? (
                  <input required name="userId" placeholder={t('企业用户 ID', 'Company user ID')} />
                ) : (
                  <>
                    <label>
                      {t('客户端', 'Client')}
                      <select name="adapter">
                        <option value="codex">Codex</option>
                        <option value="claude-code">Claude Code</option>
                      </select>
                    </label>
                    <label>
                      {t('工作电脑', 'Computer')}
                      <select name="deviceId">
                        <option value="">{t('仅建席位，暂不连接', 'Seat only, no device')}</option>
                        {devices.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    {!devices.length && (
                      <a href="#console">{t('在控制台连接我的电脑', 'Connect my computer in the console')}</a>
                    )}
                  </>
                )}
              </>
            ) : panel === 'task' ? (
              <>
                <input name="title" required maxLength={200} placeholder={t('任务标题', 'Task title')} />
                <input name="dod" required placeholder={t('验收标准', 'Definition of done')} />
                <div className="gw-row">
                  <label>
                    {t('执行人', 'Owner')}
                    <select name="owner" required>
                      {options}
                    </select>
                  </label>
                  <label>
                    {t('验收人', 'Reviewer')}
                    <select name="verifier" required defaultValue={seats[1]?.displayName}>
                      {options}
                    </select>
                  </label>
                </div>
              </>
            ) : (
              <>
                <input name="question" required maxLength={4000} placeholder={t('要讨论的问题', 'Question')} />
                <div className="gw-row">
                  {seats.map((s, i) => (
                    <label key={s.id}>
                      <input type="checkbox" name="participants" value={s.displayName} defaultChecked={i < 6} />{' '}
                      {s.displayName}
                    </label>
                  ))}
                </div>
                <div className="gw-row">
                  <label>
                    {t('汇总人', 'Summarizer')}
                    <select name="summarizer">{options}</select>
                  </label>
                  <label>
                    {t('轮次', 'Rounds')}
                    <select name="rounds" defaultValue="2">
                      <option>1</option>
                      <option>2</option>
                      <option>3</option>
                    </select>
                  </label>
                </div>
              </>
            )}
            <button disabled={busy} className="btn primary">
              {panel === 'task' ? newTask : panel === 'seats' ? newMember : newTopic}
            </button>
          </form>
        ) : (
          tab === 'chat' &&
          me && (
            <form className="gw-compose" onSubmit={submit}>
              {reply && (
                <button className="gw-link" type="button" onClick={() => quote(undefined)}>
                  {t('取消回复', 'Cancel reply')} #{reply}
                </button>
              )}
              <textarea
                disabled={busy}
                ref={draft}
                value={text}
                onChange={(e) => write(e.target.value)}
                maxLength={32000}
                placeholder={t('输入消息，@ 提及群成员', 'Message the group or @mention a member')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    e.currentTarget.form?.requestSubmit();
                  }
                }}
              />
              <div className="gw-row">
                <select
                  aria-label={t('提及成员', 'Mention a member')}
                  value=""
                  onChange={(e) => mention(e.target.value)}
                >
                  <option value="">@ {t('提及', 'Mention')}</option>
                  {seats
                    .filter((s) => s.id !== me.id)
                    .map((s) => (
                      <option key={s.id}>{s.displayName}</option>
                    ))}
                </select>
                <button className="btn primary" disabled={busy || !text.trim()}>
                  {t('发送', 'Send')}
                </button>
              </div>
            </form>
          )
        )}
      </div>
      <aside className="gw-roster" aria-label={t('群成员', 'People')}>
        <div className="gw-row">
          <strong>
            {t('群成员', 'People')}　{seats.length}
          </strong>
          {manage && (
            <button type="button" className="gw-link" onClick={() => setDialog('employees')}>
              {t('＋ 添加', '＋ Add')}
            </button>
          )}
        </div>
        {seats.map((person) => (
          <button
            key={person.id}
            className="gw-person"
            onClick={() => (me && me.id !== person.id ? mention(person.displayName) : show('members'))}
          >
            <Avatar name={person.displayName} />
            <span>
              {person.displayName}
              <small>{seatBadge(person, live.group, t)}</small>
            </span>
          </button>
        ))}
      </aside>
      <aside className="gw-board" aria-label={boardTitle}>
        <div className="gw-row">
          <h2>{boardTitle}</h2>
          {me && (
            <button className="btn primary" onClick={() => toggle('task')}>
              {t('＋ 新建', '＋ New')}
            </button>
          )}
        </div>
        <button className="gw-total" onClick={goBoard}>
          <span>
            {complete} / {tasks.length} {t('已完成', 'completed')}
          </span>
          <span>{t('全部任务', 'All tasks')} ›</span>
        </button>
        <progress aria-label={boardTitle} value={complete} max={tasks.length || 1} />
        {!tasks.length && (
          <p>
            {t(
              '暂无任务。新建任务后，执行人和验收人会显示在这里。',
              'Create a task to see its owner and reviewer here.',
            )}
          </p>
        )}
        {tasks.length > 0 && <TaskKanban tasks={tasks} status={status} me={me} run={run} t={t} />}
      </aside>
    </>
  );
}
