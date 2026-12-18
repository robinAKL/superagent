import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { MeView } from '../company';
import { useLang, useT, type Dict } from '../i18n';
import { IncomingNotice } from './direct-unread';
import { LinkRunLog } from './LinkRunLog';
import { LocalClients } from './LocalClients';
import { LinkLinuxInstall } from './LinkLinuxInstall';
import { agentLabel, clientUsers, lastSeenText, LINK_INSTALLER_URL, LINK_LINUX_URL, LINK_VERSION_LABEL, projectFolder, removeComputer, type LinkDevice } from './link-devices';
import { EmployeeRename } from './EmployeeRename';
import { ClientSwitch } from './ClientSwitch';
import { ModelChoice } from './ModelChoice';
import { OwnEmployeeForm } from './OwnEmployee';
import { PermissionMode, ToolRules, type PermissionModeName } from './PermissionMode';
import { WorkerApprovals } from './WorkerApprovals';
import { WorkspaceFolders } from './WorkspaceFolders';

/**
 * My console (P4): everything about the computers I connected and the digital employees I am responsible for, in one
 * place. What each employee may do on my computer (up to the company's limit), the requests waiting for my yes or no,
 * the local clients, the run log, the groups' folders, and taking a computer off. The server decides every action.
 */
const TEXT = {
  en: {
    account: 'My account', name: 'Name', email: 'Email', company: 'Company', role: 'Role', noRole: 'No role yet — ask an administrator',
    linkSignedIn: 'Link on your computers is paired with this account. To use another account there, choose “Switch account” in the Link tray.',
    role_owner: 'Owner', role_admin: 'Admin', role_employee: 'Employee', role_reviewer: 'Reviewer',
    title: 'My console', lead: 'Your computers and the digital employees working on them. Everything here applies to your own computers only.',
    approvals: 'Waiting for your decision', limit: 'Company limit', limitHelp: 'The most a digital employee may do without asking, on any computer in the company.',
    computers: 'My computers', none: 'You have not connected a computer yet.', download: 'Download Link (Windows)', downloadCard: 'Download SuperAgent Link', downloadLead: 'Install Link on a computer, then pair it here so digital employees can work.', downloadWin: 'Windows (.exe)', downloadLinux: 'Linux (.tar.gz)', downloadLinuxHint: 'Or on Ubuntu/Debian: curl -fsSL {origin}/download/link/install.sh | bash', downloadVersion: 'Current installer {version}', connect: 'Connect a computer',
    employees: 'Digital employees on this computer', noEmployees: 'No digital employee works here yet.', newEmployee: 'Create a digital employee here',
    projectUnavailable: 'Project unavailable', remove: 'Remove this computer', failed: 'Could not save. Try again.',
    what: 'A computer with Link is where digital employees work: they use the local clients on it (Codex, Claude Code, …) in its work folders.',
    seen: 'Last heard {time}', neverSeen: 'Link on this computer has not connected yet.',
    offlineHint: 'Link on this computer is not running. Start the computer, or open the Link tray there and choose Restart Link. If you no longer use it, remove it below.',
    setupTitle: 'This computer cannot work yet', setupSteps: 'On this computer, open the Link tray → “Local clients and work folders” → install and sign in to a client → “Connect default workspace”. On Linux without a desktop run: superagent-link setup',
    details: 'Folders, clients and run log',
    retiredFrom: 'Offline (its computer {computer} was removed)', takenOverBy: 'Taken over by @{name}',
    st_registered: 'Online', st_live: 'Working', st_waiting_auth: 'Needs sign-in', st_offline: 'Offline', st_revoked: 'Disconnected',
    strict: 'Strict', standard: 'Standard', full: 'Allow all',
    mine: 'My digital employees', mineHelp: 'The digital employees you answer for. Their work comes to you.',
    mineNone: 'You do not have a digital employee yet. Connect a computer below, then choose “Create a digital employee here”.',
    done: 'Done', createFirst: '+ Create my first digital employee', create: '+ Create a digital employee', createAnother: '+ Create another digital employee', onComputer: 'On {name}', notOnComputer: 'Not on a computer yet', paused: 'Paused',
  },
  zh: {
    account: '我的账号', name: '用户名', email: '邮箱', company: '公司', role: '角色', noRole: '还没有角色，请找管理员分配',
    linkSignedIn: '你电脑上的 Link 绑定的就是这个账号。要在那台电脑上换账号，在 Link 托盘点「重新绑定（换账号）」。',
    role_owner: '所有者', role_admin: '管理员', role_employee: '员工', role_reviewer: '审核人',
    title: '我的控制台', lead: '你连接的电脑，以及在上面干活的数字员工。这里的设置只作用于你自己的电脑。',
    approvals: '等你决定的请求', limit: '公司权限上限', limitHelp: '公司里任何电脑上，数字员工不经询问最多能做到哪一步。',
    computers: '我的电脑', none: '你还没有连接电脑。', download: '下载 Link（Windows）', downloadCard: '下载 SuperAgent Link', downloadLead: '在电脑上安装 Link，再在这里配对，数字员工就能在那台电脑上干活。', downloadWin: 'Windows（.exe）', downloadLinux: 'Linux（.tar.gz）', downloadLinuxHint: 'Ubuntu/Debian 也可用：curl -fsSL {origin}/download/link/install.sh | bash', downloadVersion: '当前安装包 {version}', connect: '连接电脑',
    employees: '在这台电脑上的数字员工', noEmployees: '这台电脑上还没有数字员工。', newEmployee: '在这台电脑上创建数字员工',
    projectUnavailable: '项目不可用', remove: '移除这台电脑', failed: '没有保存成功，请重试。',
    what: '装了 Link 的电脑就是数字员工的工位：员工用这台电脑上的本地客户端（Codex、Claude Code 等）在它的工作文件夹里干活。',
    seen: '最近联系：{time}', neverSeen: '这台电脑上的 Link 还没连上过。',
    offlineHint: '这台电脑上的 Link 没在运行。开机，或在那台电脑的 Link 托盘点「重新启动 Link」。如果不再用这台电脑，可以在下面移除它。',
    setupTitle: '这台电脑还不能干活', setupSteps: '在这台电脑上打开 Link 托盘 →「本地客户端和工作文件夹」→ 安装并登录一个客户端 →「连接默认工作区」。没有桌面的 Linux 运行：superagent-link setup',
    details: '工作文件夹、本地客户端和运行记录',
    retiredFrom: '已下线（所在电脑「{computer}」已移除）', takenOverBy: '已由 @{name} 接手',
    st_registered: '在线', st_live: '工作中', st_waiting_auth: '需要登录', st_offline: '离线', st_revoked: '已断开',
    strict: '严格', standard: '标准', full: '全部放行',
    mine: '我负责的数字员工', mineHelp: '由你负责的数字员工，它们的工作向你汇报。',
    mineNone: '你还没有数字员工。在下面连接电脑后，点「在这台电脑上创建数字员工」。',
    done: '完成', createFirst: '＋ 创建我的第一个数字员工', create: '＋ 创建数字员工', createAnother: '＋ 再创建一个数字员工', onComputer: '在 {name} 上', notOnComputer: '还没放到电脑上', paused: '已暂停',
  },
} satisfies Dict<string>;

type Device = LinkDevice & { createdBy?: string; revokedAt?: number | null };
interface Roster { viewer?: { userId: string }; employees?: Array<{ id: string; name: string; duty: string; status?: string; ownerUserId?: string; retired?: { from: string; takenOverBy?: string } }> }
interface Policy { policy: { maxMode: PermissionModeName }; canSet: boolean }

export function ConsolePage() {
  const t = useT(TEXT);
  const [lang] = useLang();
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [roster, setRoster] = useState<Roster | null>(null);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [me, setMe] = useState<MeView | null>(null);
  // The computer whose "create a digital employee" form is open.
  const [creating, setCreating] = useState<string | null>(null);
  useEffect(() => {
    void api<MeView>('/api/v1/tenancy/me').then((r) => { if (r.status === 200) setMe(r.body); }, () => undefined);
  }, []);

  const load = useCallback(async () => {
    const [workers, people, cap] = await Promise.all([
      api<{ workers?: Device[] }>('/api/v1/workers').catch(() => null),
      api<Roster>('/api/v1/room/roster').catch(() => null),
      api<Policy>('/api/v1/workers/policy').catch(() => null),
    ]);
    setRoster(people?.body ?? {});
    const me = people?.body.viewer?.userId;
    // A manager's list has every computer: the console is only about the ones this person connected.
    setDevices((workers?.body.workers ?? []).filter((device) => device.kind === 'link' && device.revokedAt === null && (!device.createdBy || device.createdBy === me)));
    if (cap && cap.status === 200) setPolicy(cap.body);
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function setLimit(maxMode: PermissionModeName) {
    const res = await api<Policy>('/api/v1/workers/policy', { method: 'PUT', body: JSON.stringify({ maxMode }) }).catch(() => null);
    if (!res || res.status !== 200) { setError(t('failed')); return; }
    setError(null);
    await load();
  }

  async function remove(device: Device) {
    const done = await removeComputer(device, names, lang);
    if (done === null) return;
    setError(done ? null : t('failed'));
    await load();
  }

  const maxMode = policy?.policy.maxMode ?? 'full';
  const employees = roster?.employees ?? [];
  const names = new Map(employees.map((employee) => [employee.id, employee.name]));
  const retiredText = (employee: Roster['employees'] extends Array<infer E> | undefined ? E : never) => !employee.retired ? null
    : employee.retired.takenOverBy ? t('takenOverBy').replace('{name}', names.get(employee.retired.takenOverBy) ?? '…')
      : t('retiredFrom').replace('{computer}', employee.retired.from);
  // An owner's roster has every employee: here only the ones this person answers for.
  const mine = employees.filter((employee) => employee.ownerUserId === roster?.viewer?.userId);
  return (
    <div className="console-page">
      <header className="page-head">
        <div>
          <h1>{t('title')}</h1>
          <p>{t('lead')}</p>
        </div>
      </header>
      {error ? <p className="warn" role="alert">{error}</p> : null}

      <section className="panel console-section console-link-download" aria-labelledby="console-link-download" data-console-link-download>
        <h2 id="console-link-download" className="h2">{t('downloadCard')}</h2>
        <p className="helper">{t('downloadLead')}</p>
        <p className="helper" data-link-version>{t('downloadVersion').replace('{version}', LINK_VERSION_LABEL)}</p>
        <div className="setup-actions console-link-download-actions">
          <a className="btn primary" href={LINK_INSTALLER_URL} data-link-download="windows">{t('downloadWin')}</a>
          <a className="btn" href={LINK_LINUX_URL} data-link-download="linux">{t('downloadLinux')}</a>
        </div>
        <p className="helper" data-link-linux-hint>{t('downloadLinuxHint').replace('{origin}', typeof window === 'undefined' ? 'https://superagent4u.com' : window.location.origin)}</p>
        <LinkLinuxInstall open />
      </section>

      {/* Someone wrote to one of my digital employees: it flashes here until I open the chat. */}
      <IncomingNotice lang={lang} />

      {me ? <AccountCard me={me} t={t} /> : null}

      <section className="panel console-section" aria-labelledby="console-mine" data-console-mine>
        <h2 id="console-mine" className="h2">{t('mine')}</h2>
        <p className="helper">{t('mineHelp')}</p>
        {roster === null ? <p className="helper">…</p> : mine.length === 0 ? (
          <div className="console-mine-empty">
            <p className="helper">{t('mineNone')}</p>
            {devices && devices.length > 0 ? (
              <button type="button" className="btn primary" data-console-create-first onClick={() => {
                const first = devices[0]!.id;
                setCreating(first);
                window.setTimeout(() => document.querySelector(`[data-console-create="${first}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
              }}>{t('createFirst')}</button>
            ) : <a className="btn primary" href={LINK_INSTALLER_URL}>{t('download')}</a>}
          </div>
        ) : (
          <ul className="console-mine-list">
            {mine.map((employee) => {
              const on = (devices ?? []).filter((device) => (device.capabilities.roomAssignments ?? []).some((binding) => binding.employeeId === employee.id));
              return (
                <li key={employee.id} data-console-mine-employee={employee.id} className={employee.retired ? 'is-retired' : undefined}>
                  <strong>@{employee.name}</strong>
                  {employee.duty ? <span className="helper"> · {employee.duty}</span> : null}
                  {employee.retired ? <> <span className="tag is-muted" data-console-retired={employee.id}>{retiredText(employee)}</span></>
                    : <span className="helper"> · {employee.status === 'paused' ? t('paused') : on.length ? on.map((device) => t('onComputer').replace('{name}', device.name)).join('、') : t('notOnComputer')}</span>}
                  {' '}<EmployeeRename employeeId={employee.id} name={employee.name} lang={lang} onRenamed={() => void load()} />
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="panel console-section" aria-labelledby="console-limit">
        <h2 id="console-limit" className="h2">{t('limit')}</h2>
        <p className="helper">{t('limitHelp')}</p>
        <div className="chip-row" role="group" aria-label={t('limit')} data-company-limit={maxMode}>
          {(['strict', 'standard', 'full'] as const).map((mode) => (
            <button key={mode} type="button" className="chip" aria-pressed={maxMode === mode} disabled={!policy?.canSet}
              onClick={() => { if (mode !== maxMode) void setLimit(mode); }}>{t(mode)}</button>
          ))}
        </div>
      </section>

      <section className="console-section" aria-labelledby="console-approvals">
        <h2 id="console-approvals" className="h2">{t('approvals')}</h2>
        <WorkerApprovals />
      </section>

      <section className="console-section" aria-labelledby="console-computers">
        <h2 id="console-computers" className="h2">{t('computers')}</h2>
        <p className="helper">{t('what')}</p>
        {devices === null ? <p className="helper">…</p> : devices.length === 0 ? (
          <div className="panel state-empty">
            <p>{t('none')}</p>
            <div className="setup-actions">
              <a className="btn primary" href={LINK_INSTALLER_URL}>{t('download')}</a>
              <a className="btn" href="#connect">{t('connect')}</a>
            </div>
            <LinkLinuxInstall />
          </div>
        ) : devices.map((device) => {
          const { projects = [], roomAssignments = [] } = device.capabilities;
          const bound = [...new Set(roomAssignments.map((binding) => binding.employeeId))];
          const seen = lastSeenText(device.lastHeartbeatAt, lang);
          return (
            <article key={device.id} className="panel console-device" data-console-device={device.id}>
              <div className="link-device-head">
                <h3>{device.name}</h3>
                <span className={`link-device-status is-${device.status}`}>{t(`st_${device.status}` as 'st_offline')}</span>
              </div>
              <p className="helper" data-console-seen>{seen ? t('seen').replace('{time}', seen) : t('neverSeen')}</p>
              {device.status === 'offline' ? <p className="helper">{t('offlineHint')}</p> : null}
              {projects.length === 0 && device.status !== 'offline' ? (
                <div className="console-device-next" data-console-setup={device.id}>
                  <strong>{t('setupTitle')}</strong>
                  <p className="helper">{t('setupSteps')}</p>
                </div>
              ) : null}
              <h4>{t('employees')}</h4>
              {bound.length === 0 ? <p className="helper">{t('noEmployees')}</p> : bound.map((employeeId) => (
                <div key={employeeId} className="console-employee" data-console-employee={employeeId}>
                  <strong>@{names.get(employeeId) ?? employeeId}</strong>
                  {names.has(employeeId) && mine.some((employee) => employee.id === employeeId)
                    ? <> <EmployeeRename employeeId={employeeId} name={names.get(employeeId)!} lang={lang} onRenamed={() => void load()} /></> : null}
                  {roomAssignments.filter((binding) => binding.employeeId === employeeId).map(({ projectId }) => {
                    const project = projects.find((item) => item.id === projectId);
                    return <small key={projectId} className="helper">
                      {project ? <>{agentLabel(project.agent)} · <span className="link-folder-path">{projectFolder(project)}</span></> : t('projectUnavailable')}
                    </small>;
                  })}
                  <ClientSwitch device={device} employeeId={employeeId} onChanged={() => void load()} />
                  <ModelChoice device={device} employeeId={employeeId} onChanged={() => void load()} />
                  <PermissionMode device={device} employeeId={employeeId} maxMode={maxMode} onChanged={() => void load()} />
                  <ToolRules device={device} employeeId={employeeId} onChanged={() => void load()} />
                </div>
              ))}
              <div className="console-new-employee" data-console-create={device.id}>
                {creating === device.id ? (
                  <div className="panel console-new-employee-form">
                    <h4>{t('newEmployee')}</h4>
                    <OwnEmployeeForm workerId={device.id} />
                    <button type="button" className="btn" onClick={() => { setCreating(null); void load(); }}>{t('done')}</button>
                  </div>
                ) : (
                  <button type="button" className={bound.length === 0 ? 'btn primary' : 'btn'} onClick={() => setCreating(device.id)}>
                    {bound.length === 0 ? t('create') : t('createAnother')}
                  </button>
                )}
              </div>
              <details className="console-device-details">
                <summary>{t('details')}</summary>
                <WorkspaceFolders capabilities={device.capabilities} />
                <LocalClients device={device} users={clientUsers(device, employees)} onChanged={() => void load()} />
                <LinkRunLog device={device} />
              </details>
              <div className="setup-actions">
                <button type="button" className="btn setup-danger-btn" data-console-remove={device.id} onClick={() => void remove(device)}>{t('remove')}</button>
              </div>
            </article>
          );
        })}
      </section>
    </div>
  );
}

/** Who is signed in: the same account every Link this person paired works for. */
function AccountCard({ me, t }: { me: MeView; t: (key: keyof typeof TEXT.en) => string }) {
  const membership = me.memberships.find((m) => m.tenantId === me.current) ?? me.memberships[0];
  const roles = membership?.roles ?? [];
  return (
    <section className="panel console-section console-account" aria-labelledby="console-account" data-console-account="">
      <h2 id="console-account" className="h2">{t('account')}</h2>
      <dl className="console-account-facts">
        <div><dt>{t('name')}</dt><dd>{me.identity.name}</dd></div>
        <div><dt>{t('email')}</dt><dd>{me.identity.email ?? '—'}</dd></div>
        <div><dt>{t('company')}</dt><dd>{membership?.name ?? '—'}</dd></div>
        <div><dt>{t('role')}</dt><dd>{roles.length ? roles.map((role) => t(`role_${role}` as 'role_owner')).join('、') : t('noRole')}</dd></div>
      </dl>
      <p className="helper">{t('linkSignedIn')}</p>
    </section>
  );
}
