import type { RoomTask } from './room.js';

/** A step waits on another that failed or was cancelled: it does not start by itself, whoever asked decides. */
export const WAITING_BLOCKED_STEP = '前置未完成';
/** A run ended while something it does outside the room may or may not have happened: nobody does it again unasked. */
export const WAITING_VERIFY = '待核实';

/** Who can move a blocked task on. `userId` is that person, when it is one particular person. */
export type Resolver = 'requester' | 'computer_owner' | 'company_owner' | 'system';
export const RESOLVER_TEXT: Record<Resolver, string> = {
  requester: '发起人', computer_owner: '员工电脑的负责人', company_owner: '企业负责人', system: '系统自动处理',
};

/** Why a task is not moving, who can change that, and when it is looked at next. Kept on the task. */
export interface TaskBlock {
  reason: string;
  who: Resolver;
  userId: string | null;
  since: string;
  nextCheckAt: string;
}

/** What the employee says about work in hand, for the others in the group. */
export interface TaskProgress { text: string; next: string | null; at: string }

/**
 * Something a task does outside the room that must not happen twice (a post, a mail, a deployment, a deletion).
 * started: the employee said it is about to do it. unknown: the run was lost while it may have been done.
 */
export interface ExternalAction { what: string; state: 'started' | 'unknown' | 'confirmed'; at: string }

/** One task as the people and employees of a group see it on the board. */
export interface BoardEntry {
  id: string;
  code: string;
  title: string;
  employeeId: string;
  employee: string;
  status: RoomTask['status'];
  state: string;
  /** A conversation the employee is in, not a task with a number. */
  conversation: boolean;
  progress: string | null;
  updatedAt: string | null;
  blocked: (TaskBlock & { whoText: string }) | null;
  next: string;
  /** The task it waits for, the task it may overlap with, and what it said it is changing. */
  after: string | null;
  relatedTo: string | null;
  objects: string[];
  external: ExternalAction | null;
  result: { messageId: string | null; excerpt: string; links: string[]; documents: { id: string; name: string }[] } | null;
}

const OUTWARD = /(发布|发帖|发文|群发|发送|寄出|发(一封|封)?(邮件|信)|上线|部署|删除|下单|付款|转账|投放|\b(publish|deploy|release|send|delete|post)\b)/iu;
/** Writing about it, or only a draft of it, is not doing it. */
const NOT_OUTWARD = /(草稿|不要(发布|发送|部署|上线|删除)|(总结|分析|整理|检查|审查|查看|查一下|调研|设计)[^，。；]{0,20}$)/u;

/** Whether work, by its words, does something outside the room that should not be repeated blindly. */
export function soundsOutward(title: string): boolean {
  return OUTWARD.test(title) && !NOT_OUTWARD.test(title);
}

const WRITES = /(改|修复|修正|写|更新|删|新建|创建|添加|加上|提交|合并|发布|上传|替换|重构|实现|\b(fix|edit|write|update|delete|create|add|merge|publish|implement|refactor)\b)/iu;

/** Whether work, by its words, changes something (and is not only reading it). */
export const soundsLikeWriting = (title: string): boolean => WRITES.test(title);

/** The particular things a task names: web pages, files and pull requests. Not whole products or repositories. */
export function objectsIn(text: string): string[] {
  const found = new Set<string>();
  const rest = text.replace(/https?:\/\/[^\s，。；、）)」"'<>]+/giu, (url) => {
    if (/^https?:\/\/[^/]+\/[^/]/u.test(url)) found.add(url.replace(/[.,;:!?]+$/u, ''));
    return ' ';
  });
  for (const match of rest.matchAll(/(?<![\w@.-])(?:[\w.-]+[\\/])*[\w-][\w.-]*\.[a-z][a-z0-9]{0,5}(?![\w-])/giu)) {
    // A domain name written without its scheme is not a file.
    if (!/\.(com|cn|net|org|io|ai|co|nz|app|dev)$/iu.test(match[0])) found.add(match[0]);
  }
  for (const match of rest.matchAll(/\b(?:PR|pull request)\s*#?\s*(\d+)/giu)) found.add(`pr #${match[1]}`);
  return [...found].slice(0, 10);
}

/**
 * A circle in "each waits for the one before it", as the ids on it in order, or null. `before` names what each waits
 * for; a circle of one (a task waiting for itself) counts.
 */
export function findCycle(ids: Iterable<string>, before: (id: string) => string | null | undefined): string[] | null {
  const clear = new Set<string>();
  for (const start of ids) {
    const path: string[] = [];
    let at: string | null | undefined = start;
    while (at && !clear.has(at)) {
      const seen = path.indexOf(at);
      if (seen >= 0) return path.slice(seen);
      path.push(at);
      at = before(at);
    }
    for (const id of path) clear.add(id);
  }
  return null;
}

/** Web addresses in a report: where its result is. */
export function linksIn(text: string): string[] {
  return [...new Set([...text.matchAll(/https?:\/\/[^\s，。；、）)\]」"'<>]+/giu)].map((match) => match[0].replace(/[.,;:!?]+$/u, '')))].slice(0, 5);
}

/** Said with work given to an employee: what the others are doing is one call away, and shared things are claimed first. */
export const COOPERATE_HINT = '（和群里其他员工配合：开工前用 room_board 看谁在做什么、做到哪了，已经有人在做的不要重做。要改动别人也可能改的东西（文件、页面、PR）之前，用 room_claim 认领；没认领到就不要改，先看原任务。'
  + '做到一个阶段用 room_progress 更新进度和下一步。对外发布、发送、部署、删除之前，用 room_external 登记 started，确认生效后再登记 confirmed。没有这些工具时照常做。）';
