/**
 * What Link tells about each run and each error of its own: one structured line in the local log (the desktop tray
 * writes Link's output to %LOCALAPPDATA%\SuperAgentLink\logs\link.log) and the same event for the admins, through
 * POST /api/v1/worker-link/run-events.
 *
 * Only ids, codes, times and short fixed reasons. Never the prompt, the task text, the result or file contents; the
 * CLI's own error line is cut to REASON_LIMIT characters with anything that looks like a key or token removed.
 */

export const REASON_LIMIT = 500;
/** Events kept on this computer until Super Agent has them (Link offline, an older server). */
export const OUTBOX_LIMIT = 50;
/** Events sent in one call. */
export const SEND_BATCH = 20;
/** Rejected task updates kept per run. */
export const REJECTED_LIMIT = 10;

const SECRET = /\b(sk-[\w-]{8,}|saw_[\w-]{8,}|eyJ[\w.-]{20,}|gh[pousr]_[\w]{20,}|Bearer\s+[\w.~+/=-]{8,})/g;

/** A short reason for the admins: one line, no secrets, at most REASON_LIMIT characters. */
export function shortReason(text) {
  if (text === null || text === undefined) return null;
  const line = String(text).replace(/\s+/g, ' ').trim().replace(SECRET, '[redacted]');
  return line ? line.slice(0, REASON_LIMIT) : null;
}

/**
 * A task update Super Agent did not take: which call, the HTTP status (0 when it could not be reached) and the
 * server's error code ("run_replaced", "task_not_found", ...).
 */
export function rejectionOf(call, error) {
  const status = Number.isInteger(error?.status) ? error.status : 0;
  const given = typeof error?.body?.error === 'string' ? error.body.error : '';
  const code = /^[a-z0-9_]{1,64}$/i.test(given) ? given : status ? `http_${status}` : 'unreachable';
  return { call, status, code };
}

/** Adds a rejection to a run's list: the same one twice in a row counts once, and the list stays short. */
export function addRejection(list, rejection) {
  const last = list.at(-1);
  if (last && last.call === rejection.call && last.status === rejection.status && last.code === rejection.code) return list;
  if (list.length >= REJECTED_LIMIT) return list;
  list.push(rejection);
  return list;
}

/** What a finished job's outcome says, in the admins' terms. */
export function outcomeOf(outcome) {
  if (!outcome) return { outcome: 'failure', reason: null };
  if (outcome.cancelled) return { outcome: 'cancelled', reason: null };
  if (typeof outcome.result === 'string') return { outcome: 'result', reason: null };
  if (outcome.authentication) return { outcome: 'auth', reason: shortReason(outcome.authentication) };
  return { outcome: 'failure', reason: shortReason(outcome.failure) };
}

/** The line written to the local log for one event. */
export function logLine(event) {
  return `${event.kind === 'error' ? 'LINK_ERROR' : 'LINK_RUN'}:${JSON.stringify(event)}`;
}
