import { useCallback, useEffect, useState } from 'react';
import { LINK_AGENT_LABELS, isLinkAgent, type LinkAgent } from '@superagent/shared';
import { api } from '../api';

/** Always the newest Link for Windows: the server redirects to the link-latest release, which the release workflow keeps current. */
export const LINK_INSTALLER_URL = '/download/link';
/** Linux tarball (same link-latest release). Prefer install.sh for Ubuntu/Debian; this is the packaged binary archive. */
export const LINK_LINUX_URL = '/download/link/linux';
/** Display label for the published installer (kept in sync with the link-latest release title). */
export const LINK_VERSION_LABEL = 'v0.1.58';

export interface LinkProject {
  id: string;
  name: string;
  agent: LinkAgent;
  /** Full folder path on the computer (Link 0.1.21+). Chosen in Link's tray; the web only shows it. */
  directory?: string;
}

/** Where a project works: the full path when Link reports it, otherwise the folder name older Links send. */
export function projectFolder(project: Pick<LinkProject, 'name' | 'directory'>): string {
  return project.directory ?? project.name;
}

export interface LinkBinding {
  employeeId: string;
  projectId: string;
}

export interface LinkDevice {
  id: string;
  name: string;
  kind: string;
  status: 'registered' | 'live' | 'waiting_auth' | 'offline' | 'revoked';
  lastHeartbeatAt?: number | null;
  /** Why the computer waits for a person to sign in (status waiting_auth). */
  waitingAuthReason?: string | null;
  capabilities: {
    agents?: string[];
    allowEmployees?: string[];
    allowProjects?: string[];
    projects?: LinkProject[];
    roomAssignments?: LinkBinding[];
    /** Per bound employee: authorisation mode and remembered tool rules (see PermissionMode.tsx). */
    /** By client: the models it offers its account on this computer (Link asks the client). */
    models?: Record<string, { id: string; label?: string; isDefault?: boolean }[]>;
    permissions?: Record<string, { mode: 'strict' | 'standard' | 'full'; rules?: Record<string, 'allow' | 'ask' | 'deny'>; askEmail?: boolean; seen?: string[]; model?: string }>;
    /** MCP servers Claude Code has on the computer, as `claude mcp list` reports them. */
    mcpServers?: { name: string; status: 'connected' | 'needs_auth' | 'failed' | 'unknown'; tools?: string[] }[];
    /** Local clients (agent CLIs) Link found here, from Link 0.1.8. */
    clients?: { agent: LinkAgent; state: 'missing' | 'signed-out' | 'ready'; connected: boolean }[];
    /** How the employees' browser runs there: a window to watch (default) or the background only. */
    browser?: 'visible' | 'background';
    /** The Link release on the computer, from Link 0.1.19. */
    linkVersion?: string;
    /** Where Link keeps the groups' folders, and the one it made for each group (group tasks run there). */
    workspaceRoot?: string;
    groupFolders?: Array<{ roomId: string; directory: string }>;
  };
}

export type ClientUsers = Partial<Record<LinkAgent, { employee: string; folder: string }[]>>;

/** Which bound employee uses which client on this computer, and in which folder. */
export function clientUsers(worker: LinkDevice, employees: readonly { id: string; name: string }[]): ClientUsers {
  const { projects = [], roomAssignments = [] } = worker.capabilities;
  const users: ClientUsers = {};
  for (const binding of roomAssignments) {
    const project = projects.find(item => item.id === binding.projectId);
    if (!project) continue;
    const employee = employees.find(item => item.id === binding.employeeId)?.name ?? binding.employeeId;
    (users[project.agent] ??= []).push({ employee, folder: projectFolder(project) });
  }
  return users;
}

export function useLinkDevices() {
  const [devices, setDevices] = useState<LinkDevice[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await api<{ workers: LinkDevice[] }>('/api/v1/workers', { signal });
      if (response.status !== 200) throw new Error('workers_unavailable');
      if (signal?.aborted) return;
      setDevices(response.body.workers.filter(worker => worker.kind === 'link'));
      setUnavailable(false);
    } catch {
      if (!signal?.aborted) setUnavailable(true);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => { if (!document.hidden) void load(controller.signal); };
    void load(controller.signal);
    const timer = window.setInterval(refresh, 10_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [load]);

  return { devices, unavailable, load };
}

export function agentLabel(agent: string) {
  return isLinkAgent(agent) ? LINK_AGENT_LABELS[agent] : agent;
}

export function allowsBinding(device: LinkDevice, employeeId: string, projectId: string) {
  const { allowEmployees, allowProjects } = device.capabilities;
  return (!allowEmployees?.length || allowEmployees.includes(employeeId))
    && (!allowProjects?.length || allowProjects.includes(projectId));
}

export function getEmployeeLink(devices: LinkDevice[], employeeId: string) {
  const bindings = devices.filter(device => device.status !== 'revoked').flatMap(device =>
    (device.capabilities.roomAssignments ?? []).filter(binding => binding.employeeId === employeeId).map(binding => ({
      device, binding, project: device.capabilities.projects?.find(project => project.id === binding.projectId),
    })),
  );
  if (!bindings.length) return { status: 'unbound' } as const;
  if (bindings.length > 1) return { status: 'ambiguous' } as const;
  const { device, binding, project } = bindings[0]!;
  const status = !allowsBinding(device, employeeId, binding.projectId) ? 'restricted'
    : device.status === 'offline' ? 'offline'
    : device.status === 'waiting_auth' ? 'waitingAuth'
    : !project ? 'missingProject'
    : device.status === 'live' ? 'busy' : 'ready';
  return { status, device, project } as const;
}

const REMOVE_TEXT = {
  en: {
    ask: 'Remove “{name}”?\n\nIt is disconnected and leaves this list.',
    employees: '\n\nThe digital employees working on it ({names}) go offline: their chats and tasks are kept, and they take no new work. When you create a new employee you can choose to have it take them over.',
    none: '\n\nNo digital employee works on it.',
  },
  zh: {
    ask: '移除「{name}」？\n\n这台电脑会断开，并从列表里消失。',
    employees: '\n\n在它上面工作的数字员工（{names}）会标记为「已下线」：聊天和任务记录都保留，只是不再接新活。以后新建数字员工时，可以选择让新员工接手它们。',
    none: '\n\n这台电脑上没有数字员工。',
  },
} as const;

/** The question asked before a computer is removed: what happens to it and to the employees on it. */
export function removeQuestion(device: Pick<LinkDevice, 'name' | 'capabilities'>, names: ReadonlyMap<string, string>, lang: 'en' | 'zh'): string {
  const text = REMOVE_TEXT[lang];
  const bound = [...new Set((device.capabilities.roomAssignments ?? []).map(binding => binding.employeeId))];
  const list = bound.map(id => '@' + (names.get(id) ?? id)).join(lang === 'zh' ? '、' : ', ');
  return text.ask.replace('{name}', device.name) + (bound.length ? text.employees.replace('{names}', list) : text.none);
}

/** Asks, then removes the computer. True once it is removed; false when the person said no or it failed. */
export async function removeComputer(device: Pick<LinkDevice, 'id' | 'name' | 'capabilities'>, names: ReadonlyMap<string, string>, lang: 'en' | 'zh'): Promise<boolean | null> {
  if (!window.confirm(removeQuestion(device, names, lang))) return null;
  const res = await api(`/api/v1/workers/${encodeURIComponent(device.id)}/remove`, { method: 'POST', body: '{}' }).catch(() => null);
  return !!res && res.status === 200;
}

/** "2 minutes ago" / "13 Dec 10:20": when Link on the computer was last heard from. */
export function lastSeenText(at: number | null | undefined, lang: 'en' | 'zh', now = Date.now()): string | null {
  if (!at) return null;
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return lang === 'zh' ? '刚刚' : 'just now';
  if (minutes < 60) return lang === 'zh' ? `${minutes} 分钟前` : `${minutes} min ago`;
  if (minutes < 24 * 60) return lang === 'zh' ? `${Math.round(minutes / 60)} 小时前` : `${Math.round(minutes / 60)} h ago`;
  return new Date(at).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-GB', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
