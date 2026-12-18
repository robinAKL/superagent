#!/usr/bin/env node
/**
 * The command room's shared documents as an MCP server (`superagent_room`) Link gives the employee's client for one
 * task: list the room's documents, read one as text, download one into the project folder, upload a file from it.
 *
 * Nothing here holds the worker token. SUPERAGENT_ROOM_DOCS_FILE names a private file with the loopback address of
 * the Link that started this task and the task's own secret; Link forwards each call to Super Agent for that task.
 * Files are read from and written to the project folder (SUPERAGENT_ROOM_DOCS_DIR) only.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export const TOOLS = [
  {
    name: 'room_documents_list',
    description: 'List the documents shared in the command room of the current task (uploaded by people or other digital employees): id, name, type, size, who uploaded it and when.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_document_read',
    description: 'Read a command-room document as text (plain text, Markdown, CSV, JSON, Word .docx, Excel .xlsx, PowerPoint .pptx). Long documents come in pages: call again with the returned nextOffset. For PDF, images and other files use room_document_download and open the saved file.',
    inputSchema: {
      type: 'object', required: ['documentId'],
      properties: { documentId: { type: 'string', description: 'The id from room_documents_list.' }, offset: { type: 'number', description: 'Character offset to continue from.' } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_document_download',
    description: 'Download a command-room document into the project folder and return the saved path. Existing files are not overwritten: a new name is chosen.',
    inputSchema: {
      type: 'object', required: ['documentId'],
      properties: {
        documentId: { type: 'string', description: 'The id from room_documents_list.' },
        saveAs: { type: 'string', description: 'Optional path relative to the project folder, for example inputs/brief.docx. Defaults to room-documents/<name>.' },
      },
    },
  },
  {
    name: 'knowledge_search',
    description: 'Search the knowledge base you may read for this task: your owner\'s own knowledge, the knowledge of the group this task is in, and company sources open to your owner. Returns passages with their document id, version, title and where in the document they are. Use it before asking a person for background.',
    inputSchema: {
      type: 'object', required: ['query'],
      properties: { query: { type: 'string', description: 'Words to look for (at most 200 characters), for example a product name or a policy.' } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'knowledge_read',
    description: 'Read a whole knowledge-base document found with knowledge_search, as text.',
    inputSchema: {
      type: 'object', required: ['documentId', 'version'],
      properties: { documentId: { type: 'string', description: 'The id from knowledge_search.' }, version: { type: 'string', description: 'The version from knowledge_search.' } },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_secrets_list',
    description: 'List the sealed credentials people in the command room gave you (account and password, API key or token, verification code): id, what it is for, its type and whether it is ready. The values are not shown. Check here first whenever a website or tool asks you to sign in.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_secret_request',
    description: 'Ask the person who gave you this task for a credential you do not have: an account and password (kind login), a password, an API key or token, or a verification code sent to their phone or email (kind code). A sealed input card appears in the command room; what they type is never shown in the conversation. Then call room_secret_wait with the returned secretId.',
    inputSchema: {
      type: 'object', required: ['label', 'kind'],
      properties: {
        label: { type: 'string', description: 'What it is for, short, for example "GitHub 登录" or "GitHub 邮箱验证码" (at most 80 characters).' },
        kind: { type: 'string', enum: ['login', 'password', 'token', 'code', 'other'], description: 'login = account and password together.' },
        note: { type: 'string', description: 'Optional: why you need it, or where they will find it (for example "验证码已发到 eb***@gmail.com").' },
      },
    },
  },
  {
    name: 'room_secret_wait',
    description: 'Wait (up to about 25 seconds) for a person to fill in a credential you asked for. Returns its status: "requested" means not yet, so call again; "provided" means it is ready to use by its secretId; "expired" or "revoked" means it will not come. Keep waiting while the task allows (a person may need a few minutes), and say in your report if nobody answered.',
    inputSchema: { type: 'object', required: ['secretId'], properties: { secretId: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_secret_read',
    description: 'Read the value of a credential you were given, only for a command line that needs it (for example an API key in an environment variable). For a web page never use this: type it with browser_type and its secretId, so the value never passes through you. Never write the value into files you share, the conversation or your report.',
    inputSchema: { type: 'object', required: ['secretId'], properties: { secretId: { type: 'string' } } },
  },
  {
    name: 'room_task_open',
    description: 'Put what you were just asked on the task board of the room as a task, before you start doing it. Call this only when you were told in conversation ("这是对话，不是任务") and the person clearly wants work done (something made, changed, looked up, run or sent). Do not call it to answer a greeting, a question or a discussion, and not when you were already given a task. When the person is adding to or chasing earlier work, continue that work instead of opening a new task.',
    inputSchema: {
      type: 'object', required: ['title', 'done_when'],
      properties: {
        title: { type: 'string', description: 'The work as one clear instruction, in the language the person used (at most 200 characters).' },
        done_when: { type: 'string', description: 'One line: what must be true for the work to count as finished, something the person can check.' },
      },
    },
  },
  {
    name: 'room_schedule',
    description: 'Put repeating work on the platform calendar, for yourself, in the room of the current task. Use it whenever the person asks you to do something regularly or automatically at set times ("每天下午 2 点发一条", "每周一汇总", "以后自动做"). At each time the platform starts the work by itself as a new task sent to you, with the result of the previous run; you do not need a timer, a cron job or an automation on this computer, and you must not say that you cannot schedule work. op "create" needs title, work and when; "update", "pause", "resume", "remove" and "run" (one run now) act on a schedule of yours named by target; "list" shows your schedules here. The returned message says what happened: tell the person exactly that.',
    inputSchema: {
      type: 'object', required: ['op'],
      properties: {
        op: { type: 'string', enum: ['create', 'list', 'update', 'pause', 'resume', 'remove', 'run'] },
        title: { type: 'string', description: 'A short name for the schedule, in the language the person used (create), or its new name (update).' },
        work: { type: 'string', description: 'What you are to do EACH time, written so it can be read alone later: every detail the person gave (accounts, channels, formats, limits).' },
        done_when: { type: 'string', description: 'One line: what one run must produce to count as done.' },
        when: {
          type: 'object', required: ['freq', 'time'],
          description: 'When it runs. Examples: {"freq":"daily","time":"14:00"}; weekdays only {"freq":"daily","time":"09:00","weekdays":[1,2,3,4,5]}; {"freq":"weekly","time":"09:00","weekdays":[1]}; {"freq":"monthly","time":"10:00","monthDay":1}.',
          properties: {
            freq: { type: 'string', enum: ['daily', 'weekly', 'monthly', 'yearly'] },
            time: { type: 'string', description: '24-hour HH:MM, in the time zone below.' },
            weekdays: { type: 'array', items: { type: 'number' }, description: '1 = Monday … 7 = Sunday. Required for weekly.' },
            monthDay: { type: 'number', description: 'Day of the month, -1 for the last day. Required for monthly and yearly.' },
            month: { type: 'number', description: '1-12. Required for yearly.' },
            timezone: { type: 'string', description: 'IANA time zone, for example Pacific/Auckland (the default). Give it only when the person named another place.' },
          },
        },
        target: { type: 'string', description: 'The title of the existing schedule that update, pause, resume, remove or run is about.' },
      },
    },
  },
  {
    name: 'room_board',
    description: 'The live task board of the group of the current task: for each task the employee in charge, its state, progress, when it was last updated, what blocks it (why, who can resolve it, when it is checked next), the next step, what it claimed, and its result with links. Look here before you start, so that you do not redo what another employee is doing or has done. With task (for example "T-12") it returns that one task with its full report.',
    inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'Optional: one task number, for example T-12.' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_claim',
    description: 'Claim one thing before you change it, when another employee could be changing it too: a file, a web page, a document, a pull request. Only one task holds it at a time. granted false means another task has it: do not change it; read that task with room_board and build on it, or say so in your report. The claim ends with your task.',
    inputSchema: { type: 'object', required: ['object'], properties: { object: { type: 'string', description: 'What you are going to change, exactly: a path with its repository, a full URL, or "repository PR #12".' } } },
  },
  {
    name: 'room_progress',
    description: 'Update your task on the shared board, where the people and the other employees see it: what is done so far and what you do next. Use it when a stage is finished in longer work. It posts nothing in the conversation.',
    inputSchema: {
      type: 'object', required: ['text'],
      properties: { text: { type: 'string', description: 'What is done so far, in one or two sentences.' }, next: { type: 'string', description: 'What you do next.' } },
    },
  },
  {
    name: 'room_external',
    description: 'Register something that takes effect outside this computer and must not happen twice (publish, send, deploy, delete, pay). Call it with state "started" right before you do it, "confirmed" once you have seen that it took effect, or "failed" when you are sure it did not happen. If your run is lost in between, the task is held as 待核实 for a person to check instead of being done again.',
    inputSchema: {
      type: 'object', required: ['what', 'state'],
      properties: { what: { type: 'string', description: 'The action, short, for example "在小红书发布 12 月第一篇笔记".' }, state: { type: 'string', enum: ['started', 'confirmed', 'failed'] } },
    },
  },
  {
    name: 'room_topic_start',
    description: 'Start a discussion (一起讨论) between two to six employees of this group when a decision really needs several views. Each proposes on its own, then looks for what is wrong with the others (two rounds), then one sums up. At the deadline there is always a conclusion, or options for the people to choose from. It runs by itself: do not wait for it, and do not start one for something you can decide or look up yourself. Read the outcome with room_topics.',
    inputSchema: {
      type: 'object', required: ['question', 'participants'],
      properties: {
        question: { type: 'string', description: 'The one question to decide, with what everyone needs to know to answer it (at most 1000 characters).' },
        participants: { type: 'array', items: { type: 'string' }, description: 'The names of the employees that take part, as in the group.' },
        summarizer: { type: 'string', description: 'Who sums up: one of the participants. The first one when left out.' },
        minutes: { type: 'number', description: 'How long it may take. 10 when left out.' },
        rounds: { type: 'number', description: '1 to 3. 2 when left out.' },
      },
    },
  },
  {
    name: 'room_topics',
    description: 'The latest discussions (一起讨论) of this group: the question, who takes part, what was said, when it must end, and the conclusion or the options still to be decided.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_discuss_speak',
    description: 'Submit your view in the current group discussion turn (group_discuss speak). Use only when woken for a discussion speak turn. Do not edit files or download into the project folder during a discussion.',
    inputSchema: {
      type: 'object', required: ['text'],
      properties: { text: { type: 'string', description: 'Your view for this round (at most 6000 characters).' } },
    },
  },
  {
    name: 'room_discuss_summarize',
    description: 'Submit the discussion conclusion (group_discuss summarize). Only the designated summarizer may call this; speakers are refused.',
    inputSchema: {
      type: 'object', required: ['text'],
      properties: { text: { type: 'string', description: 'The conclusion for the group (at most 6000 characters).' } },
    },
  },
  {
    name: 'room_document_upload',
    description: 'Upload a file from the project folder to the command room: it appears in the room conversation as your message, where the people and other employees can open and download it (for example the deliverable of this task). At most 20 MB.',
    inputSchema: {
      type: 'object', required: ['path'],
      properties: {
        path: { type: 'string', description: 'Path of the file, relative to the project folder (or absolute inside it).' },
        name: { type: 'string', description: 'Optional name to show in the room; defaults to the file name.' },
      },
    },
  },
];

// A Windows drive path (`C:/x`, `C:x`) or one rooted with a backslash (`\\server\share`, `\Windows`). On Windows the
// path module already resolves these as Windows paths; on Linux/macOS they would be relative names inside the folder
// (a folder called `C:`), while the agent meant a Windows path outside it, so they are refused there.
const WINDOWS_ROOTED = /^(?:[A-Za-z]:|\\)/;

/** A path inside the project folder, or null. Links that lead outside it are refused too. */
export function insideFolder(folder, path, { mustExist = false } = {}) {
  if (typeof path !== 'string' || !path.trim() || !folder) return null;
  if (sep === '/' && WINDOWS_ROOTED.test(path.trim())) return null;
  const root = realpathSync(folder);
  const target = resolve(root, path.trim());
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null;
  if (mustExist) {
    if (!existsSync(target)) return null;
    const real = realpathSync(target);
    const realRel = relative(root, real);
    if (realRel.startsWith('..') || isAbsolute(realRel)) return null;
    return real;
  }
  // The nearest existing parent must also be inside (a link to another folder is not followed out).
  let parent = dirname(target);
  while (!existsSync(parent)) parent = dirname(parent);
  const parentRel = relative(root, realpathSync(parent));
  if (parentRel.startsWith('..') || isAbsolute(parentRel)) return null;
  return target;
}

/** A free name next to the wanted one: report.docx, report (1).docx, … */
export function freePath(target, exists = existsSync) {
  if (!exists(target)) return target;
  const ext = extname(target);
  const stem = target.slice(0, target.length - ext.length);
  for (let n = 1; n < 1000; n++) {
    const next = `${stem} (${n})${ext}`;
    if (!exists(next)) return next;
  }
  throw new Error('No free file name.');
}

export function safeName(name) {
  // eslint-disable-next-line no-control-regex
  return (String(name ?? '').split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f<>:"|?*\\/]/g, '_').trim().slice(0, 200) || 'document';
}

function bridge(env = process.env) {
  try {
    const { url, secret } = JSON.parse(readFileSync(env.SUPERAGENT_ROOM_DOCS_FILE ?? '', 'utf8'));
    if (typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/room-docs$/.test(url) && typeof secret === 'string' && secret) return { url, secret };
  } catch { /* not started by Link */ }
  return null;
}

async function call(op, body, env, fetcher) {
  const link = bridge(env);
  if (!link) throw new Error('SuperAgent Link is not available for room documents.');
  const response = await fetcher(`${link.url}/${op}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + link.secret }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = { knowledge_unavailable: 'The knowledge base is not available right now.', missing_query: 'query is required.', task_not_found: 'This task can no longer use the room documents.', document_not_found: 'No such document in this room.', too_large: 'The file is larger than 20 MB.', room_full: 'The room has too many documents.', invalid_name: 'The file name is not valid.', invalid_file: 'The file is empty or could not be read.', secret_not_found: 'No such credential was given to you.', not_provided: 'Nobody has filled this credential in yet: call room_secret_wait.', secret_unavailable: 'This credential was taken back or has expired. Ask again with room_secret_request.', too_many_requests: 'You already have many open credential requests. Wait for them first.', bad_label: 'label is required (at most 80 characters).', missing_title: 'title is required.', bad_schedule: 'The schedule request could not be read: give op, and for create also title, work and when.', no_person: 'This work was started by the calendar or by Super Agent, not asked by a person: a schedule can only be set up when a person asks for it.', task_closed: 'This work is already finished or cancelled: nothing to open.', not_found: 'This Super Agent does not offer that yet. Go on without it.', run_replaced: 'This run was replaced by a newer one of the same task: stop here and change nothing more.', already_done: 'This was already confirmed as done by an earlier run of this task. Do not do it again.', in_discussion: 'This is a turn in a discussion: give your view only.', discussion_speak_only: 'Discussion turns are speak-only: only read tools are allowed; file edits, write commands, uploads, downloads into the project folder, board writes, and nested discussions are denied.', discussion_not_summarizer: 'Only the designated summarizer may submit a discussion summary; this seat is speak-only for this turn.', discussion_nested_start: 'A discussion turn cannot start another discussion. Give your view only, or wait for the current one to end.', missing_object: 'object is required.', missing_progress: 'text is required.', bad_state: 'state must be started, confirmed or failed.', invalid_topic: 'A discussion needs a question, two to six participants, a summarizer who is one of them, at least 2 minutes and 1 to 3 rounds.', employee_not_found: 'Someone named is not an employee of this group, or is paused. Use the names as in the group.', too_many_topics: 'This group already has many discussions running. Wait for one to end.', room_not_found: 'There is no discussion in this conversation: only in a group.' }[data?.error];
    if (op === 'board' && data?.error === 'task_not_found' && body.task) throw new Error('No such task on the board, or it is not visible to you.');
    throw new Error(reason ?? `Room documents request failed (HTTP ${response.status}).`);
  }
  return data;
}

function brief(doc) {
  return { id: doc.id, name: doc.name, mimeType: doc.mimeType, size: doc.size, uploadedBy: doc.uploaderKind === 'employee' ? `@${doc.uploaderName}` : 'a person in the room', createdAt: doc.createdAt };
}

/** One tool call. Returns MCP content; throws for an error result. */
export async function runTool(name, args = {}, { env = process.env, fetcher = fetch } = {}) {
  const folder = env.SUPERAGENT_ROOM_DOCS_DIR ?? '';
  if (name === 'room_documents_list') {
    const { documents, attachedToTask } = await call('list', {}, env, fetcher);
    const mine = new Set(Array.isArray(attachedToTask) ? attachedToTask : []);
    return { documents: (documents ?? []).map((doc) => ({ ...brief(doc), ...(mine.has(doc.id) ? { attachedToThisTask: true } : {}) })) };
  }
  if (name === 'room_document_read') {
    if (typeof args.documentId !== 'string') throw new Error('documentId is required.');
    const page = await call('read', { documentId: args.documentId, offset: typeof args.offset === 'number' ? args.offset : 0 }, env, fetcher);
    if (!page.readable) return { document: brief(page.document), readable: false, note: 'This file cannot be read as text. Use room_document_download and open the saved file.' };
    return { document: brief(page.document), text: page.text, offset: page.offset, total: page.total, nextOffset: page.nextOffset };
  }
  if (name === 'room_document_download') {
    if (typeof args.documentId !== 'string') throw new Error('documentId is required.');
    const { document, base64 } = await call('download', { documentId: args.documentId }, env, fetcher);
    const wanted = typeof args.saveAs === 'string' && args.saveAs.trim() ? args.saveAs : join('room-documents', safeName(document.name));
    const target = insideFolder(folder, wanted);
    if (!target) throw new Error('saveAs must be a path inside the project folder.');
    const path = freePath(target);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(base64, 'base64'));
    return { document: brief(document), savedTo: path, relativePath: relative(realpathSync(folder), path) };
  }
  if (name === 'knowledge_search') {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('query is required.');
    const { results } = await call('knowledge-search', { query: args.query.trim().slice(0, 200) }, env, fetcher);
    const found = Array.isArray(results) ? results : [];
    return found.length
      ? { results: found.map(({ id, version, title, quote, locator, scope }) => ({ documentId: id, version, title, passage: quote, where: locator, from: scope === 'personal' ? 'your owner\'s own knowledge' : scope === 'group' ? 'this group\'s knowledge' : 'company knowledge' })) }
      : { results: [], note: 'Nothing found. Try other words, or ask in the room.' };
  }
  if (name === 'knowledge_read') {
    if (typeof args.documentId !== 'string' || typeof args.version !== 'string') throw new Error('documentId and version are required.');
    return call('knowledge-read', { documentId: args.documentId, version: args.version }, env, fetcher);
  }
  if (name === 'room_secrets_list') {
    const { secrets } = await call('secret-list', {}, env, fetcher);
    const list = Array.isArray(secrets) ? secrets : [];
    return list.length ? { secrets: list } : { secrets: [], note: 'Nobody has given you a credential. Use room_secret_request to ask for one.' };
  }
  if (name === 'room_secret_request') {
    if (typeof args.label !== 'string' || !args.label.trim()) throw new Error('label is required.');
    const { secret } = await call('secret-request', { label: args.label.trim(), kind: typeof args.kind === 'string' ? args.kind : 'other', ...(typeof args.note === 'string' ? { note: args.note } : {}) }, env, fetcher);
    return { ...secret, next: 'A sealed card is now in the command room. Call room_secret_wait with this secretId until it is provided.' };
  }
  if (name === 'room_secret_wait') {
    if (typeof args.secretId !== 'string') throw new Error('secretId is required.');
    const { secret } = await call('secret-wait', { secretId: args.secretId }, env, fetcher);
    const next = secret?.status === 'provided'
      ? 'Ready. For a web page: browser_type with this secretId (field "username" for the account). For a command line: room_secret_read.'
      : secret?.status === 'requested' ? 'Not filled in yet: call room_secret_wait again.' : 'It will not come. Say so in your report.';
    return { ...secret, next };
  }
  if (name === 'room_secret_read') {
    if (typeof args.secretId !== 'string') throw new Error('secretId is required.');
    const value = await call('secret-value', { secretId: args.secretId }, env, fetcher);
    return { ...value, note: 'Use it only in the command that needs it. Never repeat it in files you share, the room or your report.' };
  }
  if (name === 'room_task_open') {
    if (typeof args.title !== 'string' || !args.title.trim()) throw new Error('title is required.');
    const doneWhen = [args.done_when, args.doneWhen].find((item) => typeof item === 'string' && item.trim());
    const { task } = await call('task-open', { title: args.title.trim().slice(0, 200), ...(doneWhen ? { doneWhen: doneWhen.trim().slice(0, 300) } : {}) }, env, fetcher);
    return { ...task, note: 'It is on the task board now. Do the work, then report the result against the done-when.' };
  }
  if (name === 'room_schedule') {
    if (typeof args.op !== 'string') throw new Error('op is required.');
    const text = (item, max) => (typeof item === 'string' && item.trim() ? item.trim().slice(0, max) : undefined);
    const when = args.when && typeof args.when === 'object' && !Array.isArray(args.when) ? args.when : undefined;
    if (args.op === 'create' && (!text(args.title, 120) || !text(args.work, 4000) || !when)) throw new Error('create needs title, work and when.');
    const body = { op: args.op, title: text(args.title, 120), work: text(args.work, 4000), doneWhen: text(args.done_when ?? args.doneWhen, 300), rule: when, target: text(args.target, 200) };
    for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
    const { ok, message } = await call('schedule', body, env, fetcher);
    return { ok: Boolean(ok), message, note: ok ? 'Tell the person this, in their language. Do not set up any timer on this computer as well.' : 'It was not done. Tell the person why, as the message says.' };
  }
  if (name === 'room_board') {
    const task = typeof args.task === 'string' ? args.task.trim() : '';
    return call('board', task ? { task } : {}, env, fetcher);
  }
  if (name === 'room_claim') {
    if (typeof args.object !== 'string' || !args.object.trim()) throw new Error('object is required.');
    const taken = await call('board-claim', { object: args.object.trim().slice(0, 300) }, env, fetcher);
    return { ...taken, note: taken.granted ? 'It is yours until this task ends.' : 'Another task has it. Do not change it: look at that task first (room_board), then build on its result or say in your report what still has to be done.' };
  }
  if (name === 'room_progress') {
    if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text is required.');
    return call('progress', { text: args.text.trim(), ...(typeof args.next === 'string' && args.next.trim() ? { next: args.next.trim() } : {}) }, env, fetcher);
  }
  if (name === 'room_external') {
    if (typeof args.what !== 'string' || !args.what.trim()) throw new Error('what is required.');
    const { external } = await call('external', { text: args.what.trim(), state: String(args.state ?? '') }, env, fetcher);
    return { external, note: args.state === 'started' ? 'Do it once now, check that it took effect, then call room_external with "confirmed" (or "failed" if you are sure it did not happen).' : 'Noted.' };
  }
  if (name === 'room_topic_start') {
    if (typeof args.question !== 'string' || !args.question.trim() || !Array.isArray(args.participants)) throw new Error('question and participants are required.');
    const { topic } = await call('topic-start', {
      question: args.question.trim(), participants: args.participants,
      ...(typeof args.summarizer === 'string' ? { summarizer: args.summarizer } : {}), ...(typeof args.minutes === 'number' ? { minutes: args.minutes } : {}), ...(typeof args.rounds === 'number' ? { rounds: args.rounds } : {}),
    }, env, fetcher);
    return { topic, note: 'It runs by itself and ends in the group. Go on with your own work; room_topics shows how it ended.' };
  }
  if (name === 'room_topics') return call('topics', {}, env, fetcher);
  if (name === 'room_discuss_speak') {
    if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text is required.');
    return call('discuss-speak', { text: args.text.trim().slice(0, 6000) }, env, fetcher);
  }
  if (name === 'room_discuss_summarize') {
    if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text is required.');
    return call('discuss-summarize', { text: args.text.trim().slice(0, 6000) }, env, fetcher);
  }
  if (name === 'room_document_upload') {
    const path = insideFolder(folder, args.path, { mustExist: true });
    if (!path || !statSync(path).isFile()) throw new Error('path must be an existing file inside the project folder.');
    const size = statSync(path).size;
    if (size > MAX_UPLOAD_BYTES) throw new Error('The file is larger than 20 MB.');
    if (size === 0) throw new Error('The file is empty.');
    const { document } = await call('upload', { name: safeName(typeof args.name === 'string' && args.name.trim() ? args.name : basename(path)), base64: readFileSync(path).toString('base64') }, env, fetcher);
    return { uploaded: brief(document), note: 'The document is now in the command room; mention its name in your report.' };
  }
  throw new Error('Unknown tool');
}

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'superagent-room', version: '1.0.0' } } });
  }
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') return send({ id, result: { tools: TOOLS } });
  if (method === 'tools/call') {
    if (!TOOLS.some((tool) => tool.name === params?.name)) return send({ id, error: { code: -32602, message: 'Unknown tool' } });
    try {
      const data = await runTool(params.name, params.arguments ?? {});
      return send({ id, result: { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] } });
    } catch (error) {
      return send({ id, result: { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] } });
    }
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: 'Method not found' } });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createInterface({ input: process.stdin }).on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message && typeof message === 'object') void handle(message);
  });
}
