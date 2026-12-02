/**
 * Result boundaries for a command-room task (prototype qa-outcomes / qa-human-work).
 * A draft is not a sent message, a result is not raw tool JSON, and a failed check cannot be accepted.
 * Supplements and permission releases keep the same task. An async report never receives the SOP draft.
 */

export interface ResultEvidence {
  fields: { subject: string | null; body: string | null };
  /** A room report never sends the draft. Only an explicit outward action may set this. */
  sent: boolean;
}

export type ResultVerification = 'none' | 'verified' | 'failed';

export interface ResultHold {
  reason: string;
  responsible: string;
  /** The tool this task is waiting on. Releasing the hold checks this id, not a flag in the request. */
  toolId: string;
}

export function permissionHold(toolId: string): ResultHold {
  return { reason: '未授权的工具', responsible: '企业负责人', toolId };
}

/**
 * A report in which the employee says it did not get the work done ("T-320 未完成：…", "无法打开…", "请手动…",
 * "Access is denied"). Only the first line is read: that is where an employee says how it went, and a result that
 * quotes an error further down is still a result.
 */
const NOT_DONE = /(未完成|没有完成|没能完成|没有做成|没做成|未能(完成|打开|执行|找到|获取|访问|显示|操作)|无法(完成|打开|执行|访问|获取|找到|操作|显示|继续)|做不了|没办法(完成|打开|做)|执行失败|操作失败|请(你)?手动|需要你(手动|先)|拒绝访问|access is denied|permission denied|unable to|could not (complete|open|access|finish)|couldn't (complete|open|access|finish)|failed to)/iu;

/**
 * A line that opens with the verdict itself ("没有做成：Facebook 需要登录…"), the wording Link asks employees to use.
 * An employee may put a line of context before it (T-453: "已用员工浏览器重试，Facebook 仍显示登录页。" and then
 * "没有做成：…"), so the first few lines are read for it. Only a line that starts this way counts: an error quoted
 * inside a result does not.
 */
const VERDICT_NOT_DONE = /^\s*(?:[-*•]\s*)?(?:\*\*)?(?:未完成|没有完成|没能完成|没有做成|没做成|not done|did not complete)(?:\*\*)?\s*[：:]/iu;
const VERDICT_LINES = 5;

function verdictLine(body: string): string | undefined {
  return body.trim().split(/\r?\n/u).slice(0, VERDICT_LINES).find((line) => VERDICT_NOT_DONE.test(line));
}

export function reportSaysNotDone(body: string): boolean {
  const first = body.trim().split(/\r?\n/u)[0] ?? '';
  return NOT_DONE.test(first.slice(0, 160)) || verdictLine(body) !== undefined;
}

/** The sentence that says what is in the way: the verdict line when there is one, else the report's first sentence. */
export function reportReason(body: string): string {
  const line = verdictLine(body)?.trim() ?? body.trim().split(/\r?\n/u)[0] ?? '';
  const sentence = /^[\s\S]*?[。！？!?]/u.exec(line)?.[0] ?? line;
  return sentence.length > 120 ? `${sentence.slice(0, 119)}…` : sentence;
}

export function evidenceFromReport(body: string): ResultEvidence {
  return { fields: { subject: null, body }, sent: false };
}

/** Fields named by “必须核对…”. A contract without that phrase adds no field check. */
export function requiredContractFields(criteria: string): string[] {
  const named = criteria.match(/必须核对([^，。；]+)/);
  if (!named) return [];
  return (named[1] ?? '').split(/[、,，]|和/).map((part) => part.trim()).filter(Boolean);
}

/**
 * Checks evidence that is already stored. A blank body fails. So does a linked-run read-back mismatch,
 * or a report that omits a field the acceptance contract named. Nothing here writes a new body.
 */
export function verificationOf(
  evidence: ResultEvidence | null,
  check?: { contract?: string | null; readbackMismatch?: boolean },
): ResultVerification {
  if (!evidence) return 'none';
  const body = evidence.fields.body;
  if (typeof body !== 'string' || body.trim() === '') return 'failed';
  if (check?.readbackMismatch) return 'failed';
  const fields = check?.contract ? requiredContractFields(check.contract) : [];
  if (fields.some((field) => !body.includes(field))) return 'failed';
  return 'verified';
}

/** Unsent drafts say so. Anything else, including a sent result, has no draft boundary. */
export function unsentDraftBoundary(title: string, evidence: ResultEvidence | null): '尚未发送' | null {
  if (!evidence || evidence.sent) return null;
  if (!title.includes('草稿')) return null;
  return '尚未发送';
}

/**
 * What a person reads. The evidence fields stay structured and are never printed as implementation JSON,
 * so a key such as "subject" cannot leak into the overview.
 */
export function resultOverview(title: string, evidence: ResultEvidence | null): string {
  const boundary = unsentDraftBoundary(title, evidence);
  return boundary ? `${title}。${boundary}` : title;
}

/** A blank supplement is refused. The caller writes the returned text onto the same task. */
export function acceptSupplement(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('empty_supplement');
  return trimmed;
}

export function summaryLabel(count: number): '暂无事项' | null {
  return count === 0 ? '暂无事项' : null;
}

/** Room events do not take the workflow draft, so a report cannot erase or replace what the person is editing. */
export function applyAsyncReport<T>(draft: T): T {
  return draft;
}
