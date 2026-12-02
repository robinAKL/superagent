import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../api';
import { useLang, useT, type Dict } from '../i18n';
import './EmployeesPage.css';
import { PLAN_TEXT, planErrorKey, TeamPlanPreview, TeamSizePlanner, type TeamPlanView } from './TeamSizePlanner';
import { translate } from '../i18n';
import { EmployeeWall } from './EmployeeWall';
import { LINK_INSTALLER_URL } from './link-devices';
import { EmployeeManage, type RegistryEmployee } from './EmployeeManage';
import { EmployeeFeedback } from './EmployeeFeedback';

/**
 * Digital employees = the organization draft (PRD §3.3 step 3 and §3.4). Step 2 of the main line:
 * knowledge analysis → review roles here → one "Confirm organization" → publish SOPs in Super Agent.
 * Edits on this page apply directly; the only confirmation is the one that creates the team.
 */
const ROOT = '/api/v1/knowledge';

interface Evidence { sourceId: string; version: string; locator: string; quote: string }
interface Role {
  id: string; key: string; name: string; duty: string; prompt: string; promptEdited: boolean; origin: 'manual' | 'inferred';
  evidence: Evidence[]; privateSource: boolean; tools: string[]; sops: string[]; employeeId: string | null;
}
interface ToolDraft { id: string; key: string; name: string; description: string; evidence: Evidence[]; toolId: string | null; match: 'existing' | 'placeholder'; matchName: string | null }
interface SopDraft { id: string; key: string; name: string; description: string; evidence: Evidence[] }
interface Organization {
  employees: Role[]; tools: ToolDraft[]; sops: SopDraft[];
  confirmation: { confirmedAt: string; revision: number; employees: number; tools: number } | null;
  changedSinceConfirmation: boolean; missing: number;
  blocked: 'analysis_running' | 'analysis_stale' | 'no_employees' | null;
  canConfirm: boolean;
  teamPlan?: TeamPlanView | null;
}

export const TEXT = {
  en: {
    title: 'Digital employees',
    subtitle: 'Employees suggested from your company knowledge: who does what, with which tools, in which workflows. Publish them one by one, or all at once.',
    wallSubtitle: 'Make duties, owners and tools clear, then hand work to the right employee.',
    howTitle: 'Where digital employees come from', howBody: 'Each person creates their own: install Link on their computer, sign in, choose a project folder, then create the employee on the Connect page. They are responsible for it, and it can be @mentioned in the groups it is in. Knowledge analysis no longer creates employees.',
    howDownload: 'Download Link', howConnect: 'My computers',
    runWorkflow: 'Run a workflow', resizeTeam: 'Change team size (now {n})', teamUpdated: 'Team updated to {n} employees.',
    backToWall: 'All employees',
    loading: 'Loading the organization draft…',
    loadFailed: 'Could not load the organization draft.',
    retry: 'Try again',
    noAccess: 'Only an owner or administrator can review and confirm the organization.',
    blockedRunning: 'Analysis is still running. The draft will be ready to confirm when it finishes.',
    blockedStale: 'Materials changed while they were being analyzed. Run the analysis again before confirming.',
    emptyTitle: 'No digital employees yet',
    emptyBody: 'Add one now: give it a name and its responsibilities, then publish. Or add materials in Company knowledge and let Super Agent suggest employees.',
    noSuggestTitle: 'No suggested employees yet',
    noSuggestBody: 'Add and check materials in Company knowledge, then run an analysis. Suggested employees, tools and workflows appear here with their sources.',
    goKnowledge: 'Go to Company knowledge',
    rolesTitle: 'Suggested employees ({n})',
    toolsTitle: 'Tools ({n})',
    sopsTitle: 'Workflows ({n})',
    originInferred: 'From analysis',
    originManual: 'Added by hand · no source',
    privateSource: 'From your MCP source',
    confirmedRole: 'Published',
    duty: 'Responsibilities',
    prompt: 'System prompt',
    promptDefault: 'Starting prompt — edit it to fit these responsibilities.',
    usesTools: 'Tools', joinsSops: 'Workflows', none: 'None yet',
    evidence: 'Sources ({n})',
    edit: 'Edit', save: 'Save', cancel: 'Cancel', remove: 'Delete', merge: 'Merge into…',
    mergeInto: 'Merge “{name}” into', mergeChoose: 'Choose an employee…', mergeConfirm: 'Merge',
    mergeHint: 'The kept employee takes over its tools and workflows.',
    removeConfirm: 'Delete “{name}”?', removeImpact: 'It is removed from: {list}. Future analyses will not add it back.', removeNoImpact: 'Future analyses will not add it back.',
    removeTool: 'Delete “{name}”? Employees that use it: {list}.',
    toolExisting: 'Reusable: {name}', toolPlaceholder: 'Missing · placeholder will be created', toolCreated: 'Placeholder created', toolReused: 'Reusing existing tool',
    usedBy: 'Used by: {list}', joinedBy: 'Employees: {list}', nobody: 'no employee yet',
    addEmployee: 'Add a digital employee', roleName: 'Employee name', dutyHint: 'What it is responsible for, the standard it works to, and when it should come to you.',
    publishBtn: 'Publish', publishing: 'Publishing…', publishOne: 'Publish this employee',
    published: '“{name}” is published. Next, bind it to a computer under Linked computers.',
    confirmBtn: 'Publish all', applyBtn: 'Publish all changes', confirming: 'Publishing…',
    summaryNew: 'Creates {e} employees (not connected, no tools or accounts granted) and {t} tool placeholders.',
    summaryChanged: 'You changed the draft since it was confirmed. Applying updates the same team — nothing is duplicated.',
    summaryDone: 'Team created: {e} employees and {t} tools. Next, review and publish the workflows.',
    summaryMissing: 'This server restarted and {n} employees need to be restored. Confirm again to restore them under the same IDs.',
    nextFlow: 'Next: publish workflows',
    openTools: 'Open employee tools',
    confirmedAt: 'Confirmed {date} · revision {n}',
    draft: 'Draft',
    unsaved: 'Changes not yet applied',
    saved: 'Saved.', merged: 'Merged.', removed: 'Deleted.',
    confirmed: 'Organization confirmed. {e} new employees, {t} new tool placeholders.',
    chipsMore: '+{n} more', chipsLess: 'Show less',
    confirmedRetired: 'Organization confirmed. {e} new, {r} removed, {t} new tool placeholders.',
    busyKept: 'Not removed yet because they still have work in progress: {names}. Reassign or finish that work, then confirm again.',
    planPending: 'A plan for {n} employees is waiting below. Publishing all now uses the current {m} — adopt the plan first if you want {n}.',
    error_analysis_running: 'Analysis is still running.',
    error_analysis_stale: 'Materials changed during analysis. Run it again first.',
    error_no_employees: 'There are no suggested employees yet.',
    error_invalid_input: 'Fill in the name and responsibilities.',
    error_not_found: 'That draft item no longer exists. Refresh and try again.',
    error_forbidden: 'You need owner or administrator access.',
    error_generic: 'The request did not complete. Try again.',
    sep: ', ',
  },
  zh: {
    title: '数字员工',
    subtitle: '根据企业知识推荐的员工：谁负责什么、用哪些工具、参与哪些流程。可以逐个发布，也可以一次全部发布。',
    wallSubtitle: '明确职责、负责人和可用工具，再把工作交给合适的员工。',
    howTitle: '数字员工从哪里来', howBody: '每个人自己创建：在自己电脑上安装 Link 并登录，选好项目文件夹，然后在「连接电脑」页创建数字员工。谁创建谁负责，它在所在的群里可以被 @。知识库分析不再生成数字员工。',
    howDownload: '下载 Link', howConnect: '我的电脑',
    runWorkflow: '运行流程', resizeTeam: '调整团队人数（当前 {n} 人）', teamUpdated: '正式团队现有 {n} 名员工。',
    backToWall: '全部员工',
    loading: '正在加载组织草案…',
    loadFailed: '组织草案加载失败。',
    retry: '重试',
    noAccess: '只有企业负责人或管理员可以审阅和确认组织。',
    blockedRunning: '分析仍在进行，完成后即可确认组织。',
    blockedStale: '资料在分析期间发生了变化，请重新分析后再确认。',
    emptyTitle: '还没有数字员工',
    emptyBody: '直接新增一个：写好名称和岗位职责就能发布。也可以先在企业知识里添加资料，让 Super Agent 推荐员工。',
    noSuggestTitle: '还没有推荐的员工',
    noSuggestBody: '先在企业知识里添加并核对资料，然后开始分析。推荐的员工、工具和流程会带着原文依据出现在这里。',
    goKnowledge: '去企业知识',
    rolesTitle: '推荐的员工（{n}）',
    toolsTitle: '工具（{n}）',
    sopsTitle: '流程（{n}）',
    originInferred: '分析推荐',
    originManual: '人工创建 · 无知识依据',
    privateSource: '来自你的 MCP 来源',
    confirmedRole: '已发布',
    duty: '岗位职责',
    prompt: '系统提示词',
    promptDefault: '初始提示词，可按岗位职责修改。',
    usesTools: '工具', joinsSops: '流程', none: '暂无',
    evidence: '依据（{n}）',
    edit: '编辑', save: '保存', cancel: '取消', remove: '删除', merge: '合并到…',
    mergeInto: '把「{name}」合并到', mergeChoose: '选择员工…', mergeConfirm: '合并',
    mergeHint: '保留的员工会接手它的工具和流程。',
    removeConfirm: '删除「{name}」？', removeImpact: '会从这些地方移除：{list}。之后重新分析也不会再加回。', removeNoImpact: '之后重新分析也不会再加回。',
    removeTool: '删除「{name}」？正在使用它的员工：{list}。',
    toolExisting: '可复用：{name}', toolPlaceholder: '缺失 · 确认后建占位', toolCreated: '已建占位', toolReused: '复用已有工具',
    usedBy: '使用员工：{list}', joinedBy: '参与员工：{list}', nobody: '暂无员工',
    addEmployee: '新增数字员工', roleName: '员工名称', dutyHint: '写清楚它负责什么、按什么标准做、什么情况要找你。',
    publishBtn: '发布', publishing: '正在发布…', publishOne: '发布这个员工',
    published: '已发布「{name}」。下一步：在「已连接的电脑」里把它绑到一台电脑上。',
    confirmBtn: '全部发布', applyBtn: '发布全部修改', confirming: '正在发布…',
    summaryNew: '将创建 {e} 名数字员工（未连接，不授予工具或账号）和 {t} 个工具占位。',
    summaryChanged: '确认之后草案有改动。应用修改会更新同一套团队，不会重复创建。',
    summaryDone: '团队已建立：{e} 名数字员工、{t} 个工具。下一步审阅并发布流程。',
    summaryMissing: '服务重启后有 {n} 名员工需要恢复，再确认一次即按原 ID 恢复。',
    nextFlow: '下一步：发布流程',
    openTools: '查看员工工具',
    confirmedAt: '{date} 已确认 · 第 {n} 版',
    draft: '草案',
    unsaved: '有未应用的修改',
    saved: '已保存。', merged: '已合并。', removed: '已删除。',
    confirmed: '组织已确认。新建 {e} 名员工、{t} 个工具占位。',
    chipsMore: '另有 {n} 项', chipsLess: '收起',
    confirmedRetired: '组织已确认。新建 {e} 名、移除 {r} 名员工，新建 {t} 个工具占位。',
    busyKept: '以下员工还有进行中的工作，暂未移除：{names}。请先改派或完成这些工作，再确认一次。',
    planPending: '下方有一个 {n} 名员工的人数方案还没采用。现在全部发布会按当前 {m} 名员工；想要 {n} 名请先「采用这个方案」。',
    error_analysis_running: '分析仍在进行。',
    error_analysis_stale: '资料在分析期间有变化，请先重新分析。',
    error_no_employees: '还没有推荐的员工。',
    error_invalid_input: '请填写员工名称和岗位职责。',
    error_not_found: '该草案项已不存在，请刷新后重试。',
    error_forbidden: '需要企业负责人或管理员权限。',
    error_generic: '请求未完成，请重试。',
    sep: '、',
  },
} satisfies Dict<string>;
type Key = keyof typeof TEXT.en;
type T = (key: Key, vars?: Record<string, string | number>) => string;

class RequestError extends Error { constructor(public code: string) { super(code); } }

async function call<R>(path: string, init?: RequestInit): Promise<R> {
  const { status, body } = await api<R & { error?: string }>(`${ROOT}${path}`, init);
  if (status >= 400) throw new RequestError((body as { error?: string }).error ?? 'generic');
  return body;
}

function Sources({ evidence, t }: { evidence: Evidence[]; t: T }) {
  if (!evidence.length) return null;
  return <details className="org-sources">
    <summary>{t('evidence', { n: evidence.length })}</summary>
    <ul>{evidence.map((e, i) => <li key={i}><code>{e.locator}</code><q>{e.quote}</q></li>)}</ul>
  </details>;
}

/** Compact chips; long lists show the first few and a "+N more" toggle so a role card stays scannable. */
function ChipList({ items, t, limit = 6 }: { items: { key: string; label: string; tone?: string }[]; t: T; limit?: number }) {
  const [open, setOpen] = useState(false);
  const shown = open ? items : items.slice(0, limit);
  return <span className="org-chips">
    {shown.map(item => <span key={item.key} className={`org-chip ${item.tone ?? ''}`} title={item.label}>{item.label}</span>)}
    {items.length > limit ? <button type="button" className="org-chip-more" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      {open ? t('chipsLess') : t('chipsMore', { n: items.length - limit })}</button> : null}
  </span>;
}

export function RoleCard({ role, org, busy, t, onSave, onMerge, onRemove, onPublish }: {
  role: Role; org: Organization; busy: boolean; t: T;
  onSave: (role: Role, patch: { name: string; duty: string; prompt: string; tools: string[]; sops: string[] }) => Promise<boolean>;
  onMerge: (role: Role, into: string) => void; onRemove: (role: Role) => void; onPublish?: (role: Role) => void;
}) {
  const [mode, setMode] = useState<'view' | 'edit' | 'merge' | 'remove'>('view');
  const [name, setName] = useState(role.name), [duty, setDuty] = useState(role.duty), [prompt, setPrompt] = useState(role.prompt);
  const [tools, setTools] = useState(role.tools), [sops, setSops] = useState(role.sops);
  const [into, setInto] = useState('');
  const toolName = (key: string) => org.tools.find(x => x.key === key)?.name ?? key;
  const sopName = (key: string) => org.sops.find(x => x.key === key)?.name ?? key;
  const others = org.employees.filter(e => e.id !== role.id);
  const impact = [...role.tools.map(toolName), ...role.sops.map(sopName)];
  function reset() { setName(role.name); setDuty(role.duty); setPrompt(role.prompt); setTools(role.tools); setSops(role.sops); setMode('view'); }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (await onSave(role, { name: name.trim(), duty: duty.trim(), prompt: prompt.trim(), tools, sops })) setMode('view');
  }
  const toggle = (list: string[], key: string, on: boolean) => on ? [...list, key] : list.filter(k => k !== key);

  return <article className="org-role" aria-labelledby={`role-${role.id}`}>
    <header className="org-role-head">
      <h3 id={`role-${role.id}`}>{role.name}</h3>
      <div className="org-badges">
        {role.employeeId ? <span className="org-badge is-green">{t('confirmedRole')}</span> : null}
        <span className="org-badge">{t(role.origin === 'manual' ? 'originManual' : 'originInferred')}</span>
        {role.privateSource ? <span className="org-badge is-gold">{t('privateSource')}</span> : null}
      </div>
    </header>
    {mode === 'edit' ? <form className="org-edit" onSubmit={submit}>
      <label className="field"><span>{t('roleName')}</span><input required maxLength={160} value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="field"><span>{t('duty')}</span><textarea required rows={3} maxLength={4000} value={duty} onChange={e => setDuty(e.target.value)} /></label>
      <label className="field"><span>{t('prompt')}</span><textarea rows={5} maxLength={8000} value={prompt} onChange={e => setPrompt(e.target.value)} /></label>
      {org.tools.length ? <fieldset className="org-picks"><legend>{t('usesTools')}</legend>
        {org.tools.map(x => <label key={x.key}><input type="checkbox" checked={tools.includes(x.key)} onChange={e => setTools(toggle(tools, x.key, e.target.checked))} />{x.name}</label>)}
      </fieldset> : null}
      {org.sops.length ? <fieldset className="org-picks"><legend>{t('joinsSops')}</legend>
        {org.sops.map(x => <label key={x.key}><input type="checkbox" checked={sops.includes(x.key)} onChange={e => setSops(toggle(sops, x.key, e.target.checked))} />{x.name}</label>)}
      </fieldset> : null}
      <div className="org-row">
        <button className="btn primary" disabled={busy || !name.trim() || !duty.trim()}>{t('save')}</button>
        <button className="btn" type="button" onClick={reset}>{t('cancel')}</button>
      </div>
    </form> : <>
      <p className="org-duty">{role.duty}</p>
      <dl className="org-links">
        <dt>{t('usesTools')}</dt>
        <dd>{role.tools.length ? <ChipList t={t} items={role.tools.map(k => {
          const tool = org.tools.find(x => x.key === k);
          return { key: k, label: toolName(k), tone: tool?.match === 'existing' ? 'is-ready' : 'is-missing' };
        })} /> : <span className="helper">{t('none')}</span>}</dd>
        <dt>{t('joinsSops')}</dt>
        <dd>{role.sops.length ? <ChipList t={t} items={role.sops.map(k => ({ key: k, label: sopName(k) }))} /> : <span className="helper">{t('none')}</span>}</dd>
      </dl>
      <details className="org-prompt"><summary>{t('prompt')}</summary>
        {!role.promptEdited ? <p className="helper">{t('promptDefault')}</p> : null}
        <pre>{role.prompt}</pre>
      </details>
      <Sources evidence={role.evidence} t={t} />
      {mode === 'merge' ? <div className="org-inline" role="group" aria-label={t('mergeInto', { name: role.name })}>
        <label className="field"><span>{t('mergeInto', { name: role.name })}</span>
          <select value={into} onChange={e => setInto(e.target.value)}>
            <option value="" disabled>{t('mergeChoose')}</option>
            {others.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </label>
        <p className="helper">{t('mergeHint')}</p>
        <div className="org-row">
          <button className="btn primary" type="button" disabled={busy || !into} onClick={() => onMerge(role, into)}>{t('mergeConfirm')}</button>
          <button className="btn" type="button" onClick={() => setMode('view')}>{t('cancel')}</button>
        </div>
      </div> : null}
      {mode === 'remove' ? <div className="org-inline is-danger" role="alertdialog" aria-label={t('removeConfirm', { name: role.name })}>
        <strong>{t('removeConfirm', { name: role.name })}</strong>
        <p className="helper">{impact.length ? t('removeImpact', { list: impact.join(t('sep')) }) : t('removeNoImpact')}</p>
        <div className="org-row">
          <button className="btn danger" type="button" disabled={busy} onClick={() => onRemove(role)}>{t('remove')}</button>
          <button className="btn" type="button" onClick={() => setMode('view')}>{t('cancel')}</button>
        </div>
      </div> : null}
      {org.canConfirm && mode === 'view' ? <div className="org-row org-role-actions">
        {!role.employeeId && onPublish ? <button className="btn primary" type="button" disabled={busy || !!org.blocked} onClick={() => onPublish(role)}>{t('publishOne')}</button> : null}
        <button className="btn" type="button" disabled={busy} onClick={() => setMode('edit')}>{t('edit')}</button>
        {others.length ? <button className="btn" type="button" disabled={busy} onClick={() => setMode('merge')}>{t('merge')}</button> : null}
        <button className="btn org-quiet" type="button" disabled={busy} onClick={() => setMode('remove')}>{t('remove')}</button>
      </div> : null}
    </>}
  </article>;
}

/** "新增数字员工": a name and its responsibilities, published at once — no draft to review. */
export function AddEmployeeForm({ busy, t, onPublish }: { busy: boolean; t: T; onPublish: (name: string, duty: string) => Promise<boolean> }) {
  const [name, setName] = useState(''), [duty, setDuty] = useState('');
  return <form className="org-edit" onSubmit={event => {
    event.preventDefault();
    void onPublish(name.trim(), duty.trim()).then(ok => { if (ok) { setName(''); setDuty(''); } });
  }}>
    <label className="field"><span>{t('roleName')}</span><input required maxLength={160} value={name} onChange={e => setName(e.target.value)} /></label>
    <label className="field"><span>{t('duty')}</span><textarea required rows={3} maxLength={4000} value={duty} placeholder={t('dutyHint')} onChange={e => setDuty(e.target.value)} /></label>
    <div className="org-row"><button className="btn primary" disabled={busy || !name.trim() || !duty.trim()}>{busy ? t('publishing') : t('publishBtn')}</button></div>
  </form>;
}

/** #employees = card wall once the team exists; #employees?view=draft = the organization draft review. */
function employeesRoute() {
  const params = new URLSearchParams(typeof window === 'undefined' ? '' : window.location.hash.split('?')[1]);
  return { draft: params.get('view') === 'draft', role: params.get('role') ?? '', add: params.has('add'), manage: params.get('manage') ?? '' };
}

export function EmployeesPage() {
  const t = useT(TEXT) as T;
  const [lang] = useLang();
  const [route, setRoute] = useState(employeesRoute);
  useEffect(() => {
    const update = () => setRoute(employeesRoute());
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  const [team, setTeam] = useState<RegistryEmployee[]>([]);
  const [org, setOrg] = useState<Organization | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removingTool, setRemovingTool] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const planT = (key: keyof typeof PLAN_TEXT.en) => translate(PLAN_TEXT, lang, key);

  const describe = useCallback((caught: unknown) => {
    const code = caught instanceof RequestError ? caught.code : 'generic';
    const key = `error_${code}` as Key;
    return key in TEXT.en ? t(key) : t('error_generic');
  }, [t]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [organization, registry] = await Promise.all([
        call<Organization>('/organization'),
        api<RegistryEmployee[]>('/api/v1/employees/').then(r => r.status === 200 && Array.isArray(r.body) ? r.body : []).catch(() => []),
      ]);
      setOrg(organization); setTeam(registry); setLoadError(null);
    }
    catch (caught) { setLoadError(caught instanceof RequestError && caught.code === 'forbidden' ? t('noAccess') : t('loadFailed')); }
    finally { setLoading(false); }
  }, [t]);
  useEffect(() => { void load(); }, [load]);

  async function run(work: () => Promise<unknown>, done: string): Promise<boolean> {
    setBusy(true); setError(null); setNotice(null);
    try { await work(); setNotice(done); await load(); return true; }
    catch (caught) { setError(describe(caught)); return false; }
    finally { setBusy(false); }
  }
  const post = (path: string, body: unknown = {}) => call(path, { method: 'POST', body: JSON.stringify(body) });

  const saveRole = (role: Role, p: { name: string; duty: string; prompt: string; tools: string[]; sops: string[] }) =>
    run(() => post(`/recommendations/${encodeURIComponent(role.id)}/lock`, { name: p.name, description: p.duty, prompt: p.prompt === role.prompt && !role.promptEdited ? '' : p.prompt, assignment: { tools: p.tools, sops: p.sops } }), t('saved'));
  const mergeRole = (role: Role, into: string) => void run(() => post(`/recommendations/${encodeURIComponent(role.id)}/merge`, { into }), t('merged'));
  const removeRole = (role: Role) => void run(() => post(`/recommendations/${encodeURIComponent(role.id)}/delete`), t('removed'));
  const removeTool = (tool: ToolDraft) => void run(() => post(`/recommendations/${encodeURIComponent(tool.id)}/delete`), t('removed')).then(() => setRemovingTool(null));
  async function addEmployee(name: string, duty: string) {
    const ok = await run(() => post('/organization/employees', { name, description: duty }), t('published', { name }));
    if (ok) window.location.hash = 'employees';
    return ok;
  }
  const publishRole = (role: Role) => void run(() => post(`/organization/roles/${encodeURIComponent(role.id)}/publish`), t('published', { name: role.name }));
  async function planTeam(count: number) {
    setBusy(true); setPlanning(true); setError(null); setNotice(null);
    try {
      const result = await post('/organization/resize', { count }) as { employees: unknown[]; busyEmployees: string[] };
      const done = t('teamUpdated', { n: result.employees.length });
      setNotice(result.busyEmployees.length ? `${done} ${t('busyKept', { names: result.busyEmployees.join(t('sep')) })}` : done);
      window.location.hash = 'employees';
      await load();
    } catch (caught) {
      const key = planErrorKey(caught instanceof RequestError ? caught.code : 'generic');
      setError(key ? planT(key) : describe(caught));
    } finally { setBusy(false); setPlanning(false); }
  }
  const adoptPlan = (planId: string) => void (async () => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const result = await post('/organization/plan/adopt', { planId }) as { createdEmployees?: number; createdTools?: number; retiredEmployees?: number; busyEmployees?: string[] };
      if (result.createdEmployees != null) {
        const done = result.retiredEmployees
          ? t('confirmedRetired', { e: result.createdEmployees, r: result.retiredEmployees, t: result.createdTools ?? 0 })
          : t('confirmed', { e: result.createdEmployees, t: result.createdTools ?? 0 });
        setNotice(result.busyEmployees?.length ? `${done} ${t('busyKept', { names: result.busyEmployees.join(t('sep')) })}` : done);
      } else setNotice(planT('afterAdopt'));
      await load();
    } catch (caught) { setError(describe(caught)); }
    finally { setBusy(false); }
  })();
  const discardPlan = () => void run(() => post('/organization/plan/discard'), '');
  async function confirm() {
    setBusy(true); setError(null); setNotice(null);
    try {
      const result = await post('/organization/confirm') as { createdEmployees: number; createdTools: number; retiredEmployees?: number; busyEmployees?: string[] };
      const done = result.retiredEmployees
        ? t('confirmedRetired', { e: result.createdEmployees, r: result.retiredEmployees, t: result.createdTools })
        : t('confirmed', { e: result.createdEmployees, t: result.createdTools });
      setNotice(result.busyEmployees?.length ? `${done} ${t('busyKept', { names: result.busyEmployees.join(t('sep')) })}` : done);
      await load();
    } catch (caught) { setError(describe(caught)); }
    finally { setBusy(false); }
  }

  const usersOf = useMemo(() => (key: string, field: 'tools' | 'sops') => org?.employees.filter(e => e[field].includes(key)).map(e => e.name) ?? [], [org]);
  const newTools = org?.tools.filter(x => x.match === 'placeholder' && !x.toolId).length ?? 0;
  const newEmployees = org?.employees.filter(e => !e.employeeId).length ?? 0;
  const confirmedState = org?.confirmation && !org.changedSinceConfirmation && !org.missing;
  // The wall follows a confirmed organization; a draft waiting to be confirmed is shown first. Employees added by hand
  // with no draft to review are on the wall too (otherwise the page would say "no draft" and hide them).
  // Employees come from people creating them on Link, not from an analysis draft: the page is the team as it is.
  // The old draft review is reachable only by its own URL (#employees?draft), for existing drafts.
  const wall = !route.draft;
  useEffect(() => {
    if (!route.draft || !route.role || !org) return;
    document.getElementById(`role-${route.role}`)?.scrollIntoView({ block: 'start' });
  }, [route.draft, route.role, org]);

  if (wall) return <div className="org-page">
    <header className="page-head org-head">
      <div>
        <h1>{t('title')}</h1>
        <p>{t('wallSubtitle')}</p>
      </div>
      <div className="page-head-actions"><a className="btn" href="#room?workflows=1">{t('runWorkflow')}</a></div>
    </header>
    {loadError ? <div className="org-alert" role="alert">{loadError}</div> : null}
    {error ? <div className="org-alert" role="alert">{error}</div> : null}
    {notice ? <div className="org-notice" role="status">{notice}</div> : null}
    <div className="panel org-how">
      <h2>{t('howTitle')}</h2>
      <p className="helper">{t('howBody')}</p>
      <div className="org-row">
        <a className="btn" href={LINK_INSTALLER_URL}>{t('howDownload')}</a>
        <a className="btn" href="#connect">{t('howConnect')}</a>
      </div>
    </div>
    {route.add && org?.canConfirm ? <section className="panel org-add-panel" aria-labelledby="org-add-title">
      <h2 id="org-add-title">{t('addEmployee')}</h2>
      <AddEmployeeForm busy={busy} t={t} onPublish={addEmployee} />
    </section> : null}
    <EmployeeWall employees={team} hasDraft={false}
      onManage={employee => { window.location.hash = `employees?manage=${encodeURIComponent(employee.id)}`; }} />
    <EmployeeFeedback employees={team} />
    {team.find(employee => employee.id === route.manage) ?
      <EmployeeManage employee={team.find(employee => employee.id === route.manage)!} lang={lang}
        onClose={() => { window.location.hash = 'employees'; }} onChanged={() => void load()} /> : null}
  </div>;

  return <div className="org-page">
    <header className="page-head org-head">
      <div>
        <h1>{t('title')}</h1>
        <p>{t('subtitle')}</p>
        {team.length ? <a className="org-back" href="#employees">← {t('backToWall')}</a> : null}
      </div>
      {org ? <span className={`org-badge ${confirmedState ? 'is-green' : org.confirmation ? 'is-gold' : ''}`}>
        {org.confirmation ? (org.changedSinceConfirmation ? t('unsaved') : t('confirmedAt', { date: new Date(org.confirmation.confirmedAt).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }), n: org.confirmation.revision })) : t('draft')}
      </span> : null}
    </header>

    {error ? <div className="org-alert" role="alert">{error}</div> : null}
    {notice ? <div className="org-notice" role="status">{notice}</div> : null}
    {loading && !org ? <div className="panel org-empty" role="status">{t('loading')}</div> : null}
    {loadError && !org ? <div className="panel org-empty"><p>{loadError}</p><button className="btn" onClick={() => void load()}>{t('retry')}</button></div> : null}

    {org && org.blocked === 'no_employees' ? <section className="panel org-empty">
      {/* With nobody on the team, adding one is the first step; with a team, this view is only about suggestions. */}
      <h2>{t(team.length ? 'noSuggestTitle' : 'emptyTitle')}</h2>
      <p className="helper">{t(team.length ? 'noSuggestBody' : 'emptyBody')}</p>
      {org.canConfirm && !team.length ? <AddEmployeeForm busy={busy} t={t} onPublish={addEmployee} /> : null}
      <a className="btn" href="#knowledge">{t('goKnowledge')}</a>
    </section> : null}

    {org && org.blocked !== 'no_employees' ? <>
      {org.blocked ? <div className="org-alert is-warning" role="status">
        <span>{t(org.blocked === 'analysis_running' ? 'blockedRunning' : 'blockedStale')}</span>
        <a className="btn" href="#knowledge">{t('goKnowledge')}</a>
      </div> : null}
      {!org.canConfirm ? <p className="helper">{t('noAccess')}</p> : null}
      {org.canConfirm ? <div className="panel team-size-panel">
        <TeamSizePlanner key={org.employees.length} current={org.employees.length} busy={busy} planning={planning} onPlan={count => void planTeam(count)} />
        {org.teamPlan ? <TeamPlanPreview plan={org.teamPlan} roles={org.employees} tools={org.tools} sops={org.sops} busy={busy} fallback={org.teamPlan.method === 'merge'}
          onAdopt={() => adoptPlan(org.teamPlan!.id)} onDiscard={discardPlan} /> : null}
      </div> : null}

      <div className="org-layout">
        <section className="org-roles" aria-labelledby="org-roles-title">
          <h2 id="org-roles-title">{t('rolesTitle', { n: org.employees.length })}</h2>
          {org.employees.map(role => <RoleCard key={`${role.id}:${role.name}:${role.duty}:${role.prompt}:${role.tools.join()}:${role.sops.join()}`}
            role={role} org={org} busy={busy} t={t} onSave={saveRole} onMerge={mergeRole} onRemove={removeRole} onPublish={publishRole} />)}
          {org.canConfirm ? <details className="org-add" open={route.add || undefined}>
            <summary>{t('addEmployee')}</summary>
            <AddEmployeeForm busy={busy} t={t} onPublish={addEmployee} />
          </details> : null}
        </section>

        <aside className="org-side">
          <section aria-labelledby="org-tools-title">
            <h2 id="org-tools-title">{t('toolsTitle', { n: org.tools.length })}</h2>
            {org.tools.length ? <ul className="org-list">{org.tools.map(tool => {
              const users = usersOf(tool.key, 'tools');
              const created = !!org.confirmation && !!tool.toolId;
              return <li key={tool.id}>
                <div className="org-list-head">
                  <strong>{tool.name}</strong>
                  <span className={`org-badge ${tool.match === 'existing' ? 'is-green' : created ? 'is-gold' : 'is-warning'}`}>
                    {tool.match === 'existing' ? (tool.matchName ? t('toolExisting', { name: tool.matchName }) : t('toolReused')) : created ? t('toolCreated') : t('toolPlaceholder')}
                  </span>
                </div>
                <p className="helper">{tool.description}</p>
                <p className="helper">{t('usedBy', { list: users.length ? users.join(t('sep')) : t('nobody') })}</p>
                <Sources evidence={tool.evidence} t={t} />
                {org.canConfirm ? (removingTool === tool.id ? <div className="org-inline is-danger">
                  <p className="helper">{t('removeTool', { name: tool.name, list: users.length ? users.join(t('sep')) : t('nobody') })}</p>
                  <div className="org-row">
                    <button className="btn danger" type="button" disabled={busy} onClick={() => removeTool(tool)}>{t('remove')}</button>
                    <button className="btn" type="button" onClick={() => setRemovingTool(null)}>{t('cancel')}</button>
                  </div>
                </div> : <button className="btn org-quiet org-small" type="button" disabled={busy} onClick={() => setRemovingTool(tool.id)}>{t('remove')}</button>) : null}
              </li>;
            })}</ul> : <p className="helper">{t('none')}</p>}
          </section>
          <section aria-labelledby="org-sops-title">
            <h2 id="org-sops-title">{t('sopsTitle', { n: org.sops.length })}</h2>
            {org.sops.length ? <ul className="org-list">{org.sops.map(sop => {
              const users = usersOf(sop.key, 'sops');
              return <li key={sop.id}>
                <strong>{sop.name}</strong>
                <p className="helper">{sop.description}</p>
                <p className="helper">{t('joinedBy', { list: users.length ? users.join(t('sep')) : t('nobody') })}</p>
                <Sources evidence={sop.evidence} t={t} />
              </li>;
            })}</ul> : <p className="helper">{t('none')}</p>}
          </section>
        </aside>
      </div>

      {org.canConfirm ? <footer className="org-bar">
        <p>{org.missing ? t('summaryMissing', { n: org.missing })
          : confirmedState ? t('summaryDone', { e: org.confirmation!.employees, t: org.confirmation!.tools })
          : org.confirmation ? t('summaryChanged')
          : t('summaryNew', { e: newEmployees, t: newTools })}</p>
        {org.teamPlan && org.teamPlan.target !== org.employees.length ? <p className="org-plan-pending" role="note">{t('planPending', { n: org.teamPlan.target, m: org.employees.length })}</p> : null}
        {confirmedState ? <div className="org-row">
          <a className="btn" href="#tools">{t('openTools')}</a>
          <a className="btn primary" href="#brain?org=1">{t('nextFlow')}</a>
        </div> : <button className="btn primary" type="button" disabled={busy || !!org.blocked} onClick={() => void confirm()}>
          {busy ? t('confirming') : org.confirmation ? t('applyBtn') : t('confirmBtn')}
        </button>}
      </footer> : null}
    </> : null}
  </div>;
}
