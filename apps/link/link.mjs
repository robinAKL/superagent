import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { launchAgent, launchCodexWithApprovals, launchLiveAgent, projectDirectory } from './agent.mjs';
import { DEFAULT_POLICY, cleanPolicy, decide, describe, mcpToolsByServer, parseMcpList } from './policy.mjs';
import {
  assertDiscussionRoomOp,
  canRestrictDiscussionTools,
  decideDiscussionTool,
  discussionOf,
  discussionPromptHint,
  groupDiscussActionForOp,
  groupDiscussPayload,
  isDiscussionJob,
  isGroupDiscussOp,
  withDiscussionPolicy,
  DISCUSSION_NOT_SUMMARIZER,
  DISCUSSION_REFUSED,
  DISCUSSION_SPEAK_ONLY,
} from './discussion.mjs';
import { isDiscussionAlreadyApplied, readGroupCursor, writeGroupCursor, writeGroupPending } from './group-cursors.mjs';
import { handleGroupWaitOnLink } from './group-discuss-flow.mjs';
import { execFile } from 'node:child_process';
import { AGENTS } from './agents.mjs';
import { desktopNotice, desktopState } from './desktop.mjs';
import { openForSignIn, takeSignInRequest } from './browser-mcp.mjs';
import { OUTBOX_LIMIT, SEND_BATCH, addRejection, outcomeOf, rejectionOf, shortReason } from './run-log.mjs';

/** Where a person signs in to a site an employee's report names without giving an address. */
/** How old a task's copy of its authorisation may be before a request that would ask reads it again. */
const POLICY_REFRESH_MS = 5_000;
/** How often the clients are asked which models they offer; sooner while one has not answered yet. */
const MODELS_REFRESH_MS = 6 * 3600_000;
const MODELS_RETRY_MS = 10 * 60_000;
/** What a client says when it will not run the chosen model; such a model is skipped for a day. */
const MODEL_REFUSED = /model[^\n]{0,120}\b(not supported|not available|does not exist|not found|unknown|invalid|no access|not have access)\b|unknown model|invalid model|model_not_found/i;
const MODEL_REFUSED_MS = 24 * 3600_000;
const SIGN_IN_PAGES = [[/github/i, 'https://github.com/login'], [/gitlab/i, 'https://gitlab.com/users/sign_in']];

/** Added to a report when Link opened the sign-in window the report asks for. */
/** The answer under a message that was handed to the employee while it waited for that person. */
export const HEARD_WHILE_WAITING = '收到，这句话已经交给正在等你操作的那个任务，我马上照做，结果在那个任务里回报。';

export const SIGN_IN_OPENED = '（Link 已在这台电脑上弹出登录窗口：请在那个窗口里登录好，关掉它，再告诉我重试。）';

/**
 * An employee's report that sends the person to the tray or the web page to open the employees' browser and sign in:
 * an answer about progress given from the last record, for one, where the employee opened nothing itself. Returns
 * the page to open ({} for the default sign-in page), or null when the report asks for no window or already says
 * one is open. A report that repeats Link's own instructions is not such a request.
 */
export function signInWindowAsked(report) {
  const text = String(report ?? '');
  if (!/托盘[^\n「]{0,8}「员工浏览器|「打开员工浏览器」/.test(text)) return null;
  if (text.includes('SuperAgent Link：') || /打开了登录窗口|弹出(了)?登录窗口/.test(text)) return null;
  const url = /https?:\/\/[^\s，。、；）)」”"'<>]+/.exec(text)?.[0] ?? SIGN_IN_PAGES.find(([site]) => site.test(text))?.[1];
  return url ? { url } : {};
}

/** The local clients Link can run work with (agents.mjs). */
export const CLIENTS = AGENTS;
const CLIENT_ACTIONS = new Set(['install', 'login', 'connect']);

/**
 * Where each local client stands on this computer: missing, installed but signed out, or ready (signed in).
 * Windows finds installed clients too; elsewhere only signed-in ones are known.
 */
async function discoverClients() {
  // Loaded when used: detect-agents.mjs is also a command-line script.
  const { discoverWindowsAgents, detectAgents } = await import('./detect-agents.mjs');
  if (process.platform === 'win32') {
    const found = await discoverWindowsAgents();
    return CLIENTS.map((agent) => {
      const item = found.find((entry) => entry.agent === agent);
      return { agent, state: !item ? 'missing' : item.signedIn ? 'ready' : 'signed-out' };
    });
  }
  const signedIn = await detectAgents();
  return CLIENTS.map((agent) => ({ agent, state: signedIn.includes(agent) ? 'ready' : 'missing' }));
}

/** What a person needs to judge a request, within the room's size limit: long strings (a whole file) are cut. */
function approvalInput(input) {
  const short = (value, depth = 0) => {
    if (typeof value === 'string') return value.length > 800 ? value.slice(0, 800) + '…' : value;
    if (Array.isArray(value)) return depth > 3 ? '…' : value.slice(0, 20).map((item) => short(item, depth + 1));
    if (value && typeof value === 'object') return depth > 3 ? '…' : Object.fromEntries(Object.entries(value).slice(0, 30).map(([k, v]) => [k, short(v, depth + 1)]));
    return value;
  };
  const trimmed = short(input && typeof input === 'object' ? input : {});
  return JSON.stringify(trimmed).length <= 12_000 ? trimmed : { note: 'Input too large to show; see the task on the computer.' };
}

/**
 * `claude mcp list` (name and health) joined with the tools the last run actually had. A server that served tools in
 * that run but is missing from the list (a claude.ai connector) was connected then.
 */
export function withMcpTools(servers, tools) {
  if (!servers && !tools) return null;
  const out = (servers ?? []).map((server) => (tools?.[server.name] ? { ...server, tools: tools[server.name] } : server));
  for (const [name, list] of Object.entries(tools ?? {})) {
    if (!out.some((server) => server.name === name) && out.length < 32) out.push({ name, status: 'connected', tools: list });
  }
  return out;
}

const IDLE_ERROR_DELAY_MS = 2_000;
const FIRST_POLL_RETRY_MS = 1_000;
/** The server holds a poll open this long when there is nothing to hand over (LONG_POLL_MAX_MS on the server). */
export const POLL_WAIT_MS = 25_000;
/**
 * How long Link waits for a poll before giving up. The server may hold it POLL_WAIT_MS, and a computer in New
 * Zealand reaching a server in Australia needs headroom on top: 3 s was too little and logged a timeout and a
 * reconnect every half hour or so.
 */
export const POLL_TIMEOUT_MS = POLL_WAIT_MS + 15_000;
/** Saying a task was received, its progress or its result: a slow server must not make Link give up early. */
export const TASK_UPDATE_TIMEOUT_MS = 30_000;
const MAX_POLL_RETRY_MS = 5_000;
/** Waits before sending a result again that Super Agent did not know the task for: about four minutes in all, longer than a deploy. */
const REPORT_RETRY_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
/** How long a client kept running for a conversation stays with nothing said there, before Link lets it go. */
export const LIVE_IDLE_MS = Number(process.env.SUPERAGENT_LIVE_IDLE_MS) > 0 ? Number(process.env.SUPERAGENT_LIVE_IDLE_MS) : 15 * 60_000;
/** Conversations whose session Link remembers; the oldest are forgotten past this. */
const CHATS_KEPT = 300;
/** What only one task at a time may drive on this computer (see WorkerLink#claim). */
const SHARED = ['browser', 'screen'];
/** A 20 MB document as base64 plus the JSON around it. */
const ROOM_DOC_BODY_LIMIT = 28 * 1024 * 1024;
const STATE_TEMP_SUFFIX = '.tmp';
/** The longest project folder path reported to Super Agent (Windows long paths are rare; the server keeps 512). */
const MAX_REPORTED_DIRECTORY = 512;
const STATE_RENAME_RETRY_MS = [0, 15, 30, 60, 120, 240];

/**
 * A group's folder name as Super Agent sent it, made safe for this computer: no path separators, reserved characters
 * or Windows device names, at most 40 characters. Empty when nothing usable is left.
 */
export function safeFolder(name) {
  // eslint-disable-next-line no-control-regex
  const clean = String(name ?? '').normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^[. ]+|[. ]+$/g, '').slice(0, 40).trim();
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(clean) ? '' : clean;
}

/** Where Link keeps the groups' folders when the configuration names none: SuperAgent in the person's home folder. */
export function defaultWorkspaceRoot() {
  return join(homedir(), 'SuperAgent');
}

export class WorkerLink {
  /**
   * The task each employee is working on now, by employee (project): {job, process}. Employees work at the same time,
   * each on one task at a time, so one on a long job does not keep another from answering in its own conversation.
   */
  #running = new Map();
  /** Active group_wait subscription loops keyed by `groupId|seatId` (T-43 groupSync). */
  #groupSubs = new Map();
  #groupSyncRev = 0;
  /**
   * What employees on this computer share and only one task can drive at a time: 'browser' (the employees' browser)
   * and 'screen' (Windows programs, the mouse and keyboard). Held by a task id from its first use until it ends.
   */
  #claims = new Map();
  /** Under this folder Link makes groups\<group> for each group its employees work in (their tasks run there). */
  #workspaceRoot;
  #state;
  #projects;
  #api;
  #stateFile;
  #launch;
  #launchWithApprovals;
  #launchLive;
  /** Asks a client which models it offers; null in tests that do not exercise it. */
  #listModels;
  #modelsAsked;
  /**
   * For each employee, the client kept running for the conversation it was spoken to in last (one group, or one
   * one-to-one chat), with the loopback endpoints its tools call.
   */
  #lives = new Map();
  /** Clients whose live mode did not start on this computer (an older Codex): started once per message from then on. */
  #noLive = new Set();
  #sleep;
  #onStatus;
  #onTask;
  #onAuth;
  #onMcpLogin;
  #onClientSetup;
  #openBrowser;
  #signInRequest;
  /** 'visible' (default) or 'background': how the employees' browser runs here, read with the permissions. */
  #browserMode = 'visible';
  #onBrowserSignIn;
  #discoverClients;
  #desktop;
  /** Local clients as last checked, refreshed hourly (every minute while a person sets one up). */
  #clients = null;
  #clientsCheckedAt = 0;
  #clientsWatchUntil = 0;
  /** While a person signs an MCP server in, its status is checked every minute instead of every hour. */
  #mcpWatchUntil = 0;
  #renameState;
  #stateWrite = Promise.resolve();
  #storageFailure;
  /** Each run's end and each error of Link's own, for the local log (see run-log.mjs). */
  #onRun;
  /** The Link release, from the desktop tray (SUPERAGENT_LINK_VERSION); shown to the admins. */
  #version;
  #sendingRuns = null;
  /** The last error told to the admins, so a call that keeps failing the same way is told once. */
  #lastError = null;

  constructor(config, token, {
    fetcher = fetch, launch = launchAgent, launchWithApprovals = launchCodexWithApprovals, launchLive = launchLiveAgent,
    sleep = delay, onStatus = () => {}, onTask = () => {}, onAuth = () => {}, onMcpLogin = () => {}, onClientSetup = () => {}, discover = discoverClients, renameState = rename, desktop = desktopState,
    openBrowser = openForSignIn, signInRequest = takeSignInRequest, onBrowserSignIn = () => {}, onRun = () => {}, version = process.env.SUPERAGENT_LINK_VERSION,
    models = null,
  } = {}) {
    const endpoint = new URL(config.endpoint);
    if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(endpoint.hostname)))
      || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('Configure a trusted HTTPS endpoint.');
    if (!isAbsolute(config.stateFile) || !token) throw new Error('Configure an absolute stateFile and SUPERAGENT_WORKER_TOKEN.');
    this.#stateFile = config.stateFile;
    this.#workspaceRoot = typeof config.workspaceRoot === 'string' && isAbsolute(config.workspaceRoot) ? config.workspaceRoot : defaultWorkspaceRoot();
    this.#projects = new Map(Object.entries(config.projects ?? {}));
    for (const project of this.#projects.values()) {
      if (!CLIENTS.includes(project.agent) || !isAbsolute(project.executable)) {
        throw new Error('Each project needs a fixed agent and an absolute executable path.');
      }
    }
    this.#launch = launch;
    this.#launchWithApprovals = launchWithApprovals;
    this.#launchLive = process.env.SUPERAGENT_LIVE_DISABLED === '1' ? null : launchLive;
    this.#listModels = models;
    this.#sleep = sleep;
    this.#onStatus = onStatus;
    this.#onTask = onTask;
    this.#onAuth = onAuth;
    this.#onMcpLogin = onMcpLogin;
    this.#onClientSetup = onClientSetup;
    this.#openBrowser = openBrowser;
    this.#signInRequest = signInRequest;
    this.#onBrowserSignIn = onBrowserSignIn;
    this.#discoverClients = discover;
    this.#desktop = desktop;
    this.#renameState = renameState;
    this.#onRun = onRun;
    this.#version = typeof version === 'string' && /^\d+\.\d+\.\d+[\w.+-]{0,16}$/.test(version) ? version : null;
    try { this.#state = JSON.parse(readFileSync(config.stateFile, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.#state = { cursor: 0, jobs: [] };
    }
    const identity = createHash('sha256').update(endpoint.origin).update('\0').update(token).digest('hex');
    if (this.#state.identity && this.#state.identity !== identity) this.#state = { cursor: 0, jobs: [] };
    this.#state.identity = identity;
    if (!Array.isArray(this.#state.runEvents)) this.#state.runEvents = [];
    for (const job of this.#state.jobs) {
      if (job.status === 'waiting_auth') job.status = 'queued';
    }
    this.#api = async (path, body, signal) => {
      const response = await fetcher(new URL('/api/v1/worker-link' + path, endpoint), {
        method: 'POST', body: JSON.stringify(body), signal, redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw Object.assign(new Error('Worker API returned HTTP ' + response.status), { status: response.status, body: data });
      }
      return response.json();
    };
  }

  /** MCP servers Claude Code has here, refreshed at start and hourly (the health check takes a few seconds). */
  #mcpServers = null;
  #mcpCheckedAt = 0;

  #refreshMcpServers() {
    if (Date.now() - this.#mcpCheckedAt < (Date.now() < this.#mcpWatchUntil ? 60_000 : 60 * 60_000)) return;
    this.#mcpCheckedAt = Date.now();
    const entry = [...this.#projects.entries()].find(([, project]) => project.agent === 'claude-code');
    if (!entry) return;
    let project;
    try { project = projectDirectory(this.#projects, entry[0]); } catch { return; }
    const command = project.executable.endsWith('.js') || project.executable.endsWith('.mjs') ? process.execPath : project.executable;
    const argv = command === process.execPath ? [project.executable, 'mcp', 'list'] : ['mcp', 'list'];
    const env = { ...process.env };
    delete env.SUPERAGENT_WORKER_TOKEN;
    execFile(command, argv, { cwd: project.directory, env, timeout: 60_000, windowsHide: true }, (error, stdout) => {
      if (!error || stdout) this.#mcpServers = parseMcpList(stdout);
    });
  }

  #capabilities() {
    const projects = [];
    for (const [id, project] of this.#projects) {
      try {
        const directory = projectDirectory(this.#projects, id).directory;
        if (!statSync(project.executable).isFile()) continue;
        // The folder is chosen on this computer only (the tray's local clients window). Its full path is reported so
        // admins see exactly where an employee works; the web shows it and cannot change it.
        projects.push({
          id, name: (basename(directory) || id).slice(0, 128), agent: project.agent,
          ...(directory.length <= MAX_REPORTED_DIRECTORY ? { directory } : {}),
        });
      } catch {
        // A moved folder or executable cannot receive new work until it is available again.
      }
    }
    this.#refreshMcpServers();
    this.#refreshClients();
    this.#refreshModels();
    const models = this.#state.models && typeof this.#state.models === 'object'
      ? Object.fromEntries(Object.entries(this.#state.models).map(([agent, list]) => [agent, (Array.isArray(list) ? list : []).filter((entry) => !this.#modelRefused(agent, entry?.id))]))
      : null;
    const mcpServers = withMcpTools(this.#mcpServers, this.#state.mcpTools);
    // Each client with where it stands and whether a project folder here uses it (several can be connected).
    const clients = this.#clients?.map((client) => ({ ...client, connected: projects.some((project) => project.agent === client.agent) }));
    const groupFolders = Object.entries(this.#state.groupFolders ?? {})
      .filter(([, directory]) => typeof directory === 'string' && directory.length <= MAX_REPORTED_DIRECTORY)
      .map(([roomId, directory]) => ({ roomId, directory }));
    return {
      projects, agents: [...new Set(projects.map(project => project.agent))], ...(mcpServers ? { mcpServers } : {}), ...(clients ? { clients } : {}),
      ...(this.#version ? { linkVersion: this.#version } : {}),
      ...(this.#workspaceRoot.length <= MAX_REPORTED_DIRECTORY ? { workspaceRoot: this.#workspaceRoot } : {}),
      ...(groupFolders.length ? { groupFolders } : {}),
      ...(models && Object.keys(models).length ? { models } : {}),
    };
  }

  /** Whether the client refused this model lately (see MODEL_REFUSED); asked again after a day. */
  #modelRefused(agent, model) {
    const at = this.#state.refusedModels?.[`${agent}:${model}`];
    return typeof at === 'number' && Date.now() - at < MODEL_REFUSED_MS;
  }

  /** Which models each connected client offers (agent.mjs listModels), asked again every few hours and after sign-in. */
  #refreshModels() {
    if (!this.#listModels) return;
    const now = Date.now();
    this.#modelsAsked ??= {};
    for (const project of this.#projects.values()) {
      const agent = project.agent;
      if (now - (this.#modelsAsked[agent] ?? 0) < (this.#state.models?.[agent] ? MODELS_REFRESH_MS : MODELS_RETRY_MS)) continue;
      this.#modelsAsked[agent] = now;
      void this.#listModels(project).then((models) => {
        if (!models) return;
        this.#state.models = { ...(this.#state.models ?? {}), [agent]: models };
        return this.#save();
      }).catch(() => {});
    }
  }

  #save() {
    const snapshot = JSON.stringify(this.#state);
    const temporary = this.#stateFile + STATE_TEMP_SUFFIX;
    this.#stateWrite = this.#stateWrite.then(async () => {
      await mkdir(dirname(this.#stateFile), { recursive: true });
      await writeFile(temporary, snapshot, { encoding: 'utf8', mode: 0o600 });
      try {
        for (const wait of STATE_RENAME_RETRY_MS) {
          if (wait) await delay(wait);
          try {
            await this.#renameState(temporary, this.#stateFile);
            return;
          } catch (error) {
            if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || wait === STATE_RENAME_RETRY_MS.at(-1)) throw error;
          }
        }
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
      }
    }).catch(error => {
      this.#storageFailure = error;
      throw error;
    });
    return this.#stateWrite;
  }

  /**
   * Tells the room about a task. A call Super Agent turns down (or cannot be reached for) is noted on the run, so the
   * run's log line and the admins say which update was lost and why, even where Link carries on without it.
   */
  async #update(job, kind, body) {
    // group_wait has no legacy room-task dispatch. Its only receipt is group_discuss.
    if (job.groupWaitTurn) return;
    try {
      return await this.#api('/room-tasks/' + encodeURIComponent(job.id) + '/' + kind, { body }, AbortSignal.timeout(TASK_UPDATE_TIMEOUT_MS));
    } catch (error) {
      const run = job.run ??= { startedAt: Date.now() };
      run.rejected = addRejection(run.rejected ?? [], rejectionOf(kind, error));
      error.runId = job.id;
      throw error;
    }
  }

  /** One event for the local log and the admins; kept on this computer until Super Agent has it. */
  #record(event) {
    try { this.#onRun(event); } catch { /* the log line is best effort */ }
    this.#state.runEvents.push(event);
    if (this.#state.runEvents.length > OUTBOX_LIMIT) this.#state.runEvents.splice(0, this.#state.runEvents.length - OUTBOX_LIMIT);
  }

  /** A run has ended (or Super Agent turned it down): its one line, with what happened to its updates. */
  #recordRun(job, { refused = false, reported = null } = {}) {
    const run = job.run ?? {};
    const project = this.#projects.get(job.projectId);
    const { outcome, reason } = refused ? { outcome: 'refused', reason: null } : outcomeOf(job.outcome);
    this.#record({
      kind: 'run', runId: job.id, projectId: job.projectId, agent: project?.agent ?? null,
      startedAt: run.startedAt ?? null, endedAt: Date.now(), outcome, reason,
      exitCode: Number.isInteger(job.outcome?.exitCode) ? job.outcome.exitCode : null,
      ...(job.outcome?.stoppedAfterAnswer ? { stoppedAfterAnswer: true } : {}),
      reported, rejected: run.rejected ?? [], ...(this.#version ? { linkVersion: this.#version } : {}),
    });
    delete job.run;
  }

  /** An error of Link's own while handling a task (Super Agent unreachable, a server error): told once per kind. */
  #recordError(error) {
    const event = {
      kind: 'error', at: Date.now(), runId: typeof error?.runId === 'string' ? error.runId : null,
      status: Number.isInteger(error?.status) ? error.status : 0,
      code: typeof error?.body?.error === 'string' && /^[a-z0-9_]{1,64}$/i.test(error.body.error) ? error.body.error : null,
      reason: shortReason(error?.message) ?? 'unknown',
      ...(this.#version ? { linkVersion: this.#version } : {}),
    };
    const key = JSON.stringify([event.runId, event.status, event.code, event.reason]);
    if (this.#lastError?.key === key && event.at - this.#lastError.at < 10 * 60_000) return;
    this.#lastError = { key, at: event.at };
    this.#record(event);
    void this.#save().catch(() => {});
    void this.flushRunEvents();
  }

  /**
   * Sends the events waiting on this computer to Super Agent, oldest first. They stay here while it cannot be reached;
   * a server without the endpoint (older than this Link) or one that refuses them is not asked again for those.
   */
  flushRunEvents() {
    this.#sendingRuns ??= (async () => {
      try {
        while (this.#state.runEvents.length) {
          const batch = this.#state.runEvents.slice(0, SEND_BATCH);
          try {
            await this.#api('/run-events', { events: batch }, AbortSignal.timeout(10_000));
          } catch (error) {
            if (error.status !== 404 && error.status !== 400) return;
          }
          // By identity: events recorded meanwhile may have pushed old ones out of the outbox.
          this.#state.runEvents = this.#state.runEvents.filter((event) => !batch.includes(event));
          await this.#save();
        }
      } catch { /* the next poll tries again */ } finally {
        this.#sendingRuns = null;
      }
    })();
    return this.#sendingRuns;
  }

  /** A Codex App Server request ({ kind }) or a Claude Code tool call ({ tool, input, summary }) for the room to decide. */
  async #approve(job, request, signal) {
    const codex = typeof request.kind === 'string';
    const summary = codex ? {
      command: 'Codex requests permission to run a command.',
      file_change: 'Codex requests permission to change files.',
      network_access: 'Codex requests permission to access the network.',
    }[request.kind] : request.summary;
    const { approval } = await this.#api('/approvals', {
      roomTaskId: job.id, tool: codex ? 'codex.' + request.kind : request.tool, input: codex ? request : approvalInput(request.input), summary,
    }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
    const deadline = typeof approval.expiresAt === 'number' ? approval.expiresAt : Date.parse(approval.expiresAt);
    if (!Number.isFinite(deadline) || typeof approval.id !== 'string') return 'deny';
    while (!signal.aborted && Date.now() < deadline) {
      const waitMs = Math.min(25_000, Math.max(0, deadline - Date.now()));
      try {
        const { approval: latest } = await this.#api('/approvals/' + encodeURIComponent(approval.id) + '/wait', {
          waitMs,
        }, AbortSignal.any([signal, AbortSignal.timeout(waitMs + 5_000)]));
        if (latest.status === 'allowed') return 'allow';
        if (latest.status !== 'pending') return 'deny';
      } catch (error) {
        if ([400, 401, 403, 404, 409].includes(error.status)) return 'deny';
        await delay(IDLE_ERROR_DELAY_MS, undefined, { signal }).catch(() => {});
      }
    }
    return 'deny';
  }

  /** This employee's authorisation on this computer, read fresh for each task; the default when it cannot be read. */
  async #policy(job) {
    try {
      const { policies, browser } = await this.#api('/permissions', {}, AbortSignal.timeout(10_000));
      if (browser === 'visible' || browser === 'background') this.#browserMode = browser;
      return cleanPolicy(policies?.[job.projectId]);
    } catch {
      return { ...DEFAULT_POLICY };
    }
  }

  /**
   * The loopback endpoint Claude Code's permission tool calls for this task. It answers from the policy, and passes
   * the requests the policy says to ask about to the command room. Only this task's secret is accepted.
   */
  async #approver(job, policy, signal) {
    const secret = randomBytes(32).toString('hex');
    const seen = new Set();
    // A mode changed in the console while the task runs (e.g. to Allow all) counts for its next request.
    let current = policy;
    let readAt = Date.now();
    const fresh = async () => {
      if (Date.now() - readAt < POLICY_REFRESH_MS) return current;
      readAt = Date.now();
      current = await this.#policy(job);
      return current;
    };
    const expected = Buffer.from('Bearer ' + secret);
    const server = createServer(async (req, res) => {
      const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const given = Buffer.from(String(req.headers.authorization ?? ''));
      if (req.method !== 'POST' || req.url !== '/approve') return reply(404, {});
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(401, {});
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > 256_000) return reply(413, {}); }
      let body;
      try { body = JSON.parse(raw); } catch { return reply(400, {}); }
      const tool = String(body?.tool_name ?? '').slice(0, 128);
      const input = body?.input && typeof body.input === 'object' ? body.input : {};
      if (tool) seen.add(tool);
      // Discussion turns: hard read-only whitelist — never ask, never apply employee allow-rules (§9.2).
      if (isDiscussionJob(job)) {
        const decision = decideDiscussionTool(tool, { role: job.discussion.role });
        if (decision === 'allow') return reply(200, { behavior: 'allow' });
        const summarizeDenied = job.discussion.role !== 'summarize'
          && (decideDiscussionTool(tool, { role: 'summarize' }) === 'allow');
        return reply(200, {
          behavior: 'deny',
          message: summarizeDenied ? DISCUSSION_NOT_SUMMARIZER : DISCUSSION_SPEAK_ONLY,
        });
      }
      let decision = decide(current, tool);
      if (decision !== 'allow') decision = decide(await fresh(), tool);
      if (decision === 'allow') return reply(200, { behavior: 'allow' });
      if (decision === 'deny') {
        return reply(200, {
          behavior: 'deny',
          message: 'This action is not allowed on this computer (authorisation settings).',
        });
      }
      const answer = await this.#approve(job, { tool, input, summary: describe(tool, input) }, signal).catch(() => 'deny');
      reply(200, answer === 'allow'
        ? { behavior: 'allow' }
        : { behavior: 'deny', message: 'Not approved in the command room (denied or timed out). Report this and stop.' });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}/approve`, secret,
      close: () => {
        server.close();
        // The tools this task asked about appear in the room's tool list, each with its own switch.
        if (seen.size) void this.#api('/permissions/seen', { projectId: job.projectId, tools: [...seen] }, AbortSignal.timeout(10_000)).catch(() => {});
      },
    };
  }

  /**
   * The loopback endpoint the room-documents tool (room-docs-mcp.mjs) calls for this task: list, read, download and
   * upload the command room's shared documents. Each call goes to Super Agent as this task; only its secret is accepted.
   */
  async #roomDocsBridge(job) {
    const secret = randomBytes(32).toString('hex');
    const expected = Buffer.from('Bearer ' + secret);
    const server = createServer(async (req, res) => {
      const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const op = /^\/room-docs\/(list|read|download|upload|knowledge-search|knowledge-read|secret-list|secret-request|secret-wait|secret-value|task-open|schedule|board|board-claim|progress|external|topic-start|topic-summarize|discuss-speak|discuss-summarize|topics|person-said|claim)$/.exec(req.url ?? '')?.[1];
      const given = Buffer.from(String(req.headers.authorization ?? ''));
      if (req.method !== 'POST' || !op) return reply(404, {});
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply(401, {});
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > ROOM_DOC_BODY_LIMIT) return reply(413, { error: 'too_large' });
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return reply(400, {}); }
      // Discussion turns: whitelist room ops before any local claim or Super Agent forward (0 downstream on deny).
      if (isDiscussionJob(job)) {
        const gate = assertDiscussionRoomOp(op, job.discussion.role);
        if (!gate.ok) return reply(403, { error: gate.error });
      }
      // Answered here, not by Super Agent: what is queued on this computer from the same person in the same conversation.
      if (op === 'person-said') return reply(200, { messages: await this.#heardWhileWaiting(job).catch(() => []) });
      // The browser or the screen, for this task: given unless another employee's task is driving it now.
      if (op === 'claim') return reply(200, this.#claim(job.id, body?.resource));
      // Discussion speak/summarize → group_discuss-shaped worker API (T-10); id/action come from the wake when present.
      if (isGroupDiscussOp(op)) {
        const action = isDiscussionJob(job) ? (groupDiscussActionForOp(op) ?? job.discussion.role) : groupDiscussActionForOp(op);
        const id = isDiscussionJob(job) ? job.discussion.id
          : (typeof body?.id === 'string' && /^[\w-]{1,64}$/.test(body.id) ? body.id : null);
        if (!action || !id) return reply(400, { error: 'invalid_discussion' });
        const forwarded = {
          tool: 'group_discuss',
          action,
          id,
          text: typeof body?.text === 'string' ? body.text.slice(0, 6000) : '',
          roomTaskId: job.id,
          ...(job.discussion?.groupId || job.room?.id ? { groupId: job.discussion?.groupId ?? job.room.id } : {}),
          ...(job.discussion?.seatId ? { seatId: job.discussion.seatId } : {}),
        };
        try {
          reply(200, await this.#api('/room-documents/group-discuss', forwarded, AbortSignal.timeout(120_000)));
        } catch (error) {
          reply(error.status ?? 502, { error: typeof error.body?.error === 'string' ? error.body.error : 'unavailable' });
        }
        return;
      }
      const forwarded = {
        ...(typeof body?.documentId === 'string' ? { documentId: body.documentId } : {}),
        ...(typeof body?.offset === 'number' ? { offset: body.offset } : {}),
        ...(typeof body?.name === 'string' ? { name: body.name } : {}),
        ...(typeof body?.base64 === 'string' ? { base64: body.base64 } : {}),
        ...(typeof body?.query === 'string' ? { query: body.query.slice(0, 200) } : {}),
        ...(typeof body?.version === 'string' ? { version: body.version.slice(0, 200) } : {}),
        // Sealed credentials the room gave this task's employee (secret-list / -request / -wait / -value).
        ...(typeof body?.secretId === 'string' ? { secretId: body.secretId.slice(0, 64) } : {}),
        ...(typeof body?.label === 'string' ? { label: body.label.slice(0, 80) } : {}),
        ...(typeof body?.kind === 'string' ? { kind: body.kind.slice(0, 20) } : {}),
        ...(typeof body?.note === 'string' ? { note: body.note.slice(0, 300) } : {}),
        ...(typeof body?.waitMs === 'number' ? { waitMs: body.waitMs } : {}),
        // task-open: the employee puts what it was asked in conversation on the board as a task.
        ...(typeof body?.title === 'string' ? { title: body.title.slice(0, 200) } : {}),
        ...(typeof body?.doneWhen === 'string' ? { doneWhen: body.doneWhen.slice(0, 300) } : {}),
        // schedule: repeating work the person asked for goes on the platform calendar.
        ...(typeof body?.op === 'string' ? { op: body.op.slice(0, 20) } : {}),
        ...(typeof body?.work === 'string' ? { work: body.work.slice(0, 4000) } : {}),
        ...(typeof body?.target === 'string' ? { target: body.target.slice(0, 200) } : {}),
        ...(body?.rule && typeof body.rule === 'object' && !Array.isArray(body.rule) ? { rule: body.rule } : {}),
        // The shared board: which task to read, what to claim, how far the work is, an outside action, a discussion.
        ...(typeof body?.task === 'string' ? { task: body.task.slice(0, 20) } : {}),
        ...(typeof body?.object === 'string' ? { object: body.object.slice(0, 300) } : {}),
        ...(typeof body?.text === 'string' ? { text: body.text.slice(0, 1000) } : {}),
        ...(typeof body?.next === 'string' ? { next: body.next.slice(0, 400) } : {}),
        ...(typeof body?.state === 'string' ? { state: body.state.slice(0, 20) } : {}),
        ...(typeof body?.question === 'string' ? { question: body.question.slice(0, 1000) } : {}),
        ...(Array.isArray(body?.participants) ? { participants: body.participants.filter((item) => typeof item === 'string').slice(0, 20).map((item) => item.slice(0, 120)) } : {}),
        ...(typeof body?.summarizer === 'string' ? { summarizer: body.summarizer.slice(0, 120) } : {}),
        ...(typeof body?.minutes === 'number' ? { minutes: body.minutes } : {}),
        ...(typeof body?.rounds === 'number' ? { rounds: body.rounds } : {}),
        roomTaskId: job.id,
      };
      try {
        reply(200, await this.#api('/room-documents/' + op, forwarded, AbortSignal.timeout(120_000)));
      } catch (error) {
        reply(error.status ?? 502, { error: typeof error.body?.error === 'string' ? error.body.error : 'unavailable' });
      }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address();
    return { url: `http://127.0.0.1:${port}/room-docs`, secret, close: () => { server.close(); server.closeAllConnections(); } };
  }

  /**
   * Gives `resource` ('browser' or 'screen') to the task `taskId`, or says which task has it. A holder that is no
   * longer running here has let go.
   */
  #claim(taskId, resource) {
    if (!SHARED.includes(resource)) return { granted: true };
    const holder = this.#claims.get(resource);
    const running = [...this.#running.values()].map((entry) => entry.job);
    const holding = holder && holder !== taskId ? running.find((job) => job.id === holder) : null;
    if (holding) return { granted: false, busyWith: String(holding.prompt ?? '').split('\n')[0].slice(0, 80) };
    this.#claims.set(resource, taskId);
    return { granted: true };
  }

  /** A task that ended gives back what it held. */
  #release(taskId) {
    for (const [resource, holder] of this.#claims) if (holder === taskId) this.#claims.delete(resource);
  }

  /** The group a wake names, checked: its id, and a folder name safe for this computer (the id when none is left). */
  static #groupOf(payload) {
    const room = payload?.room;
    if (!room || typeof room !== 'object' || typeof room.id !== 'string' || !/^[\w-]{1,64}$/.test(room.id)) return undefined;
    return { id: room.id, folder: safeFolder(room.folder) || room.id };
  }

  /**
   * The folder a job runs in. A group's task runs in that group's folder under the workspace root, made the first
   * time; its path is remembered and reported so people see where the group's work is. Any other task runs in the
   * employee's own project folder.
   */
  #workdir(job, project) {
    if (!job.room) return project;
    const base = join(this.#workspaceRoot, 'groups');
    const folder = join(base, job.room.folder);
    const inside = relative(base, folder);
    if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error('Group folder is outside the workspace root.');
    mkdirSync(folder, { recursive: true });
    const directory = realpathSync(folder);
    const known = this.#state.groupFolders ??= {};
    if (known[job.room.id] !== directory) {
      known[job.room.id] = directory;
      void this.#save().catch(() => {});
    }
    return { ...project, directory };
  }

  /** True when heartbeat groupSync has an active group_wait loop for this group. */
  #subscribedToGroup(groupId) {
    if (typeof groupId !== 'string' || !groupId) return false;
    const prefix = groupId + '|';
    for (const key of this.#groupSubs.keys()) if (key.startsWith(prefix)) return true;
    return false;
  }

  #wake(event) {
    const { roomTaskId, projectId, prompt } = event.payload ?? {};
    const room = WorkerLink.#groupOf(event.payload);
    const attempt = Number.isSafeInteger(event.payload?.attempt) && event.payload.attempt > 0 ? event.payload.attempt : 0;
    if (typeof roomTaskId !== 'string' || !roomTaskId || typeof projectId !== 'string' || typeof prompt !== 'string'
      || !prompt.trim() || prompt.length > 32_000) return;
    const said = WorkerLink.#saidOf(event.payload);
    // The conversation the task is in (a group, or a one-to-one chat): the client's session belongs to it.
    const chat = typeof event.payload?.chat === 'string' && /^[\w-]{1,64}$/.test(event.payload.chat) ? event.payload.chat : said?.roomId ?? room?.id;
    // Discussion short-session (§9.1): separate from the seat's task session; speak/summarize only.
    const discussion = discussionOf(event.payload);
    const ask = event.payload?.kind === 'ask' ? { kind: 'ask', message: event.payload.message } : null;
    const work = event.payload?.kind === 'work' ? { kind: 'work', work: event.payload.work } : null;
    const known = this.#state.jobs.find((job) => job.id === roomTaskId);
    if (!known) {
      this.#state.jobs.push({
        id: roomTaskId, projectId, prompt, status: 'queued', attempt,
        ...(room ? { room } : {}), ...(said ? { said } : {}), ...(chat ? { chat } : {}),
        ...(discussion ? { kind: 'discussion', discussion } : {}),
        ...(ask ?? {}),
        ...(work ?? {}),
        ...(event.payload?.groupId ? { groupId: event.payload.groupId } : {}),
        ...(event.payload?.seatId ? { seatId: event.payload.seatId } : {}),
      });
      return;
    }
    // Super Agent sends the same task again (resumed or retried) with a higher attempt: run it once more. A copy of
    // a wake already taken, or one for a task still queued or running here, changes nothing.
    if (attempt <= (known.attempt ?? 0) || known.status === 'queued' || known.status === 'reporting' || this.#running.get(known.projectId)?.job === known) return;
    Object.assign(known, { projectId, prompt, status: 'queued', attempt });
    if (room) known.room = room; else delete known.room;
    if (said) known.said = said; else delete known.said;
    if (chat) known.chat = chat;
    if (discussion) { known.kind = 'discussion'; known.discussion = discussion; delete known.message; delete known.work; }
    else if (ask) { Object.assign(known, ask); delete known.discussion; }
    else if (work) { Object.assign(known, work); delete known.discussion; delete known.message; }
    else { delete known.kind; delete known.discussion; delete known.message; delete known.work; }
    delete known.outcome;
  }

  /**
   * The conversation a job belongs to on this computer: its employee's project and the group or chat.
   * Discussion turns use a separate key so they never resume (or inherit) the seat's task session (§9.1).
   * Null from an older server.
   */
  static #chatKey(job) {
    if (job.groupWaitTurn && isDiscussionJob(job)) {
      return [job.projectId, job.discussion.groupId, job.discussion.seatId, 'discussion:' + job.discussion.id].join('|');
    }
    if (job.groupWaitTurn && job.kind === 'ask') {
      return [job.projectId, job.groupId ?? job.room?.id, job.seatId, 'ask:' + (job.message?.seq ?? job.id)].join('|');
    }
    if (job.groupWaitTurn && job.kind === 'work') {
      return [job.projectId, job.groupId ?? job.room?.id, job.seatId, 'work:' + (job.work?.eventId ?? job.id)].join('|');
    }
    if (isDiscussionJob(job)) return job.projectId + '|discussion:' + job.discussion.id;
    return job.chat ? job.projectId + '|' + job.chat : null;
  }

  /**
   * The client session a job goes on with: its conversation's, so the employee remembers what was said and done
   * there before (one session per group, one per one-to-one chat), or the job's own when it names no conversation.
   */
  #sessionOf(job, project) {
    const kept = this.#state.chats?.[WorkerLink.#chatKey(job)];
    return kept && kept.agent === project.agent && kept.directory === project.directory ? kept.session : job.session;
  }

  #keepSession(job, project, session) {
    job.session = session;
    const key = WorkerLink.#chatKey(job);
    if (!key) return;
    const chats = this.#state.chats ??= {};
    delete chats[key]; // spoken in last, forgotten last
    chats[key] = { session, agent: project.agent, directory: project.directory };
    for (const old of Object.keys(chats).slice(0, -CHATS_KEPT)) delete chats[old];
  }

  /** The client could not find the session: the conversation starts a new one next time. */
  #forgetSession(job) {
    delete job.session;
    const key = WorkerLink.#chatKey(job);
    if (key && this.#state.chats) delete this.#state.chats[key];
  }

  /**
   * The client kept running for this job's conversation, started when there is none. A client running for another
   * conversation, or under settings that no longer hold, is let go first. Null when this client has no such mode.
   */
  async #liveFor(job, project, { policy, mode, model = null }, session, visible) {
    const key = WorkerLink.#chatKey(job);
    // Claude Code (asks through Link's permission tool) and Codex under the employee's own authorisation.
    const claude = project.agent === 'claude-code' && Boolean(policy);
    const codex = project.agent === 'codex' && project.approvals !== 'room' && Boolean(mode);
    if (!this.#launchLive || !key || !(claude || codex) || this.#noLive.has(project.agent)) { this.#closeLive(job.projectId); return null; }
    let live = this.#lives.get(job.projectId);
    if (live && (live.key !== key || live.mode !== (mode ?? null) || live.model !== model || !live.process.alive || live.visible !== visible || live.directory !== project.directory || live.executable !== project.executable)) {
      this.#closeLive(job.projectId);
      live = null;
    }
    if (!live) {
      // The endpoints outlive a task: each call is for whichever task of the conversation is being worked now.
      const holder = { job };
      const current = { get id() { return holder.job.id; }, get projectId() { return holder.job.projectId; }, get said() { return holder.job.said; } };
      const kept = { ...policy };
      const approvals = new AbortController();
      const approver = claude ? await this.#approver(current, kept, approvals.signal) : null;
      const roomDocs = globalThis.process.env.SUPERAGENT_ROOM_DOCS_DISABLED === '1' ? null : await this.#roomDocsBridge(current).catch(() => null);
      let started = null;
      try {
        started = this.#launchLive(project, session, approver, { visible, ...(mode ? { mode } : {}), ...(model ? { model } : {}), ...(roomDocs ? { roomDocs: { url: roomDocs.url, secret: roomDocs.secret } } : {}) });
      } catch { /* started the usual way below */ }
      if (!started) {
        approvals.abort();
        approver?.close();
        roomDocs?.close();
        return null;
      }
      live = { key, mode: mode ?? null, model, holder, policy: kept, approvals, approver, roomDocs, process: started, visible, directory: project.directory, executable: project.executable, idle: null };
      this.#lives.set(job.projectId, live);
    }
    clearTimeout(live.idle);
    live.idle = null;
    live.holder.job = job;
    // The employee's authorisation is read fresh for each task, as it is for a client started per task.
    for (const name of Object.keys(live.policy)) delete live.policy[name];
    Object.assign(live.policy, policy ?? {});
    return live;
  }

  /** Lets go of one employee's kept client. */
  #closeLive(projectId) {
    const live = this.#lives.get(projectId);
    if (!live) return;
    this.#lives.delete(projectId);
    clearTimeout(live.idle);
    live.process.close();
    live.approvals.abort();
    live.approver?.close();
    live.roomDocs?.close();
  }

  /** Lets go of the kept clients of employees not working now (they hold the employees' browser open); `all`: every one. */
  #closeIdleLives(all = false) {
    for (const projectId of [...this.#lives.keys()]) if (all || !this.#running.has(projectId)) this.#closeLive(projectId);
  }

  /** After a turn: the client stays for the next message, for a while. One that failed or was stopped is let go. */
  #restLive(projectId, live, outcome) {
    if (this.#lives.get(projectId) !== live) return;
    if (!outcome?.result || !live.process.alive) { this.#closeLive(projectId); return; }
    live.idle = setTimeout(() => { if (this.#lives.get(projectId) === live && !this.#running.has(projectId)) this.#closeLive(projectId); }, LIVE_IDLE_MS);
    live.idle.unref?.();
  }

  /** Whether any employee is working now, `besides` a task that is ending; told to Super Agent. */
  #busy(besides = null) {
    return [...this.#running.values()].some((entry) => entry.job !== besides);
  }

  /** Who said a task, in which conversation, in what words (the wake's `said`), checked; null from an older server. */
  static #saidOf(payload) {
    const said = payload?.said;
    if (!said || typeof said.roomId !== 'string' || !said.roomId || typeof said.userId !== 'string' || !said.userId
      || typeof said.text !== 'string' || !said.text.trim()) return null;
    return { roomId: said.roomId.slice(0, 128), userId: said.userId.slice(0, 128), text: said.text.trim().slice(0, 2_000) };
  }

  /**
   * What the person this task is for has said in the same conversation since it began, while the employee waits for
   * them on a page (browser_wait_for_person). Each was sent here as a task of its own and is queued behind this one:
   * that is how "用二维码登录" or "超时了，刷新一下" sat unread until the wait ran out. They are handed to the
   * waiting employee now, and answered in the room as passed on, so they do not run again afterwards.
   */
  async #heardWhileWaiting(job) {
    if (!job.said) return [];
    const heard = this.#state.jobs.filter((other) => other.id !== job.id && other.status === 'queued' && other.projectId === job.projectId
      && other.said && other.said.roomId === job.said.roomId && other.said.userId === job.said.userId);
    const messages = [];
    for (const other of heard) {
      messages.push(other.said.text);
      other.status = 'done';
      delete other.prompt;
      await this.#save();
      // Said in the room under that message, so the person sees it reached the employee.
      void this.#update(other, 'report', HEARD_WHILE_WAITING).catch(() => {});
    }
    return messages;
  }

  /**
   * The command room asks to sign an MCP server in again. The desktop tray opens Claude Code's MCP sign-in for the
   * person at this computer (Link never types or sees their account); meanwhile the status is checked every minute.
   */
  #mcpLogin(event) {
    const server = event.payload?.server;
    if (typeof server !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(server)) return;
    this.#mcpWatchUntil = Date.now() + 20 * 60_000;
    this.#mcpCheckedAt = 0;
    this.#onMcpLogin(server);
  }

  /**
   * The web page asks to install, sign in or connect a local client here. The desktop tray opens its local clients
   * window at that step for the person at this computer; meanwhile the clients are rechecked every minute.
   */
  #clientSetup(event) {
    const { agent, action } = event.payload ?? {};
    if (!CLIENTS.includes(agent) || !CLIENT_ACTIONS.has(action)) return;
    this.#clientsWatchUntil = Date.now() + 30 * 60_000;
    this.#clientsCheckedAt = 0;
    this.#onClientSetup(agent, action);
  }

  /**
   * The web page asks to open the employees' browser here so the person can sign in to a website. A task using the
   * background browser right now keeps it: the window opens next time.
   */
  #browserSignIn(event) {
    const url = typeof event.payload?.url === 'string' ? event.payload.url : undefined;
    if (!this.#busy()) this.#closeIdleLives(true); // they hold the employees' browser, which the window opens
    void Promise.resolve()
      .then(() => this.#openBrowser({ ...(url ? { url } : {}) }))
      .catch(() => 'missing')
      .then((result) => this.#onBrowserSignIn(result));
  }

  #refreshClients() {
    if (Date.now() - this.#clientsCheckedAt < (Date.now() < this.#clientsWatchUntil ? 60_000 : 60 * 60_000)) return;
    this.#clientsCheckedAt = Date.now();
    void Promise.resolve().then(() => this.#discoverClients()).then((clients) => { this.#clients = clients; }, () => {});
  }

  #cancel(event) {
    const job = this.#state.jobs.find((item) => item.id === event.payload?.roomTaskId);
    if (!job || job.status === 'done') return;
    job.status = 'cancelled';
    delete job.prompt;
    delete job.outcome;
    const running = this.#running.get(job.projectId);
    if (running?.job === job) running.process.cancel();
  }

  async poll(signal, waitMs = POLL_WAIT_MS) {
    const { events } = await this.#api('/poll', { since: this.#state.cursor, waitMs, eventsOnly: true }, signal);
    for (const event of events ?? []) {
      if (!Number.isSafeInteger(event.seq) || event.seq <= this.#state.cursor) continue;
      // T-45: when groupSync owns a group, do not also consume that group's work via legacy poll.
      // Device commands (cancel/mcp/client/browser) and non-group wakes still run. Cursor always advances.
      if (event.kind === 'wake') {
        const room = WorkerLink.#groupOf(event.payload);
        if (!(room && this.#subscribedToGroup(room.id))) this.#wake(event);
      }
      if (event.kind === 'cancel') this.#cancel(event);
      if (event.kind === 'mcp_login') this.#mcpLogin(event);
      if (event.kind === 'client_setup') this.#clientSetup(event);
      if (event.kind === 'browser_sign_in') this.#browserSignIn(event);
      this.#state.cursor = event.seq;
      await this.#save();
    }
  }

  /**
   * The report tells the person to go and open the employees' browser: Link opens it here itself (the task is over,
   * so nothing is using the browser) and says so in the report. A window already open is left as it is.
   */
  async #withSignInWindow(report) {
    const asked = signInWindowAsked(report);
    if (!asked) return report;
    this.#closeIdleLives();
    const result = await Promise.resolve().then(() => this.#openBrowser({ ...asked, again: false })).catch(() => 'missing');
    this.#onBrowserSignIn(result);
    return result === 'opened' ? `${report}\n\n${SIGN_IN_OPENED}` : report;
  }

  /**
   * The employee asked for the person's sign-in window during the task (browser_sign_in_window). Link opens it now
   * that the task is over: a window the employee's client started would end with the client. Returns whether it did.
   */
  async #openRequestedSignIn(wanted) {
    let url = null;
    try { url = this.#signInRequest(); } catch { /* nothing asked */ }
    if (!url || !wanted) return false;
    this.#closeIdleLives();
    const result = await Promise.resolve().then(() => this.#openBrowser({ url })).catch(() => 'missing');
    this.#onBrowserSignIn(result);
    return result === 'opened';
  }

  /**
   * Sends a task's result, again for a few minutes while Super Agent says it does not know the task. While the server
   * restarts for an update, a task made just before can be missing for a moment: the result was thrown away and the
   * person was left looking at "正在处理任务…" for good. Any other refusal (the run was replaced) is final at once.
   */
  async #reportPatiently(job, body) {
    for (const wait of [...REPORT_RETRY_MS, null]) {
      try {
        return await this.#update(job, 'report', body);
      } catch (error) {
        if (wait === null || error.status !== 404) throw error;
        await this.#sleep(wait);
      }
    }
  }

  /**
   * Last confirmed group_wait cursor for a seat in a group (T-10 / T-43). Persisted in state.groupCursors.
   */
  groupCursor(groupId, seatId) {
    return readGroupCursor(this.#state, groupId, seatId);
  }

  /**
   * Confirm a group_wait cursor after the wake was handled (or safely skipped as already applied).
   * Must be awaited before treating the reconnect as durable.
   */
  async confirmGroupCursor(groupId, seatId, cursor) {
    const saved = writeGroupCursor(this.#state, groupId, seatId, cursor);
    if (saved) await this.#save();
    return saved;
  }

  /** Persist pending wakes for a seat before cursor confirm (T-43 pending-first). */
  async saveGroupPending(groupId, seatId, pending) {
    const saved = writeGroupPending(this.#state, groupId, seatId, pending);
    await this.#save();
    return saved;
  }

  /**
   * Enqueue a wake from a group_wait discussion payload (no poll). Used by handleGroupWait.
   * Replays after a crash bump `attempt` so a done job with the same roomTaskId is run again
   * (speak then soft-fails as already applied; cursor can be confirmed).
   */
  enqueueWake(payload) {
    if (!payload || typeof payload !== 'object') return;
    const roomTaskId = typeof payload.roomTaskId === 'string' ? payload.roomTaskId : null;
    const projectId = typeof payload.projectId === 'string' ? payload.projectId : null;
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : null;
    if (!roomTaskId || !projectId || !prompt) return;
    const known = this.#state.jobs.find((job) => job.id === roomTaskId);
    const attempt = Number.isSafeInteger(payload.attempt) && payload.attempt > 0
      ? payload.attempt
      : (known && known.status === 'done' ? (known.attempt ?? 0) + 1 : (known?.attempt ?? 0));
    this.#wake({
      payload: {
        ...payload,
        roomTaskId,
        projectId,
        prompt,
        attempt,
        chat: payload.chat ?? payload.groupId,
        room: payload.room ?? (payload.groupId ? { id: payload.groupId } : undefined),
      },
    });
  }

  /** Run this wake only. A busy project, refusal or missing receipt must leave the cursor untouched. */
  async runGroupTurn(wake) {
    this.enqueueWake(wake);
    const job = this.#state.jobs.find(item => item.id === wake.roomTaskId);
    const disc = isDiscussionJob(job);
    const askOrWork = job && (job.kind === 'ask' || job.kind === 'work' || wake?.kind === 'ask' || wake?.kind === 'work');
    if (!job || (!disc && !askOrWork) || job.projectId !== wake.projectId ||
        this.#running.has(job.projectId) || !['queued', 'reporting'].includes(job.status)) {
      throw new Error('Group turn is not ready');
    }
    if (disc && (job.discussion.groupId !== wake.groupId || job.discussion.seatId !== wake.seatId)) {
      throw new Error('Discussion turn is not ready');
    }
    job.groupWaitTurn = true;
    delete job.groupReceipt;
    await this.runNext(undefined, job);
    if (!job.groupReceipt) {
      // Ask/work turns acknowledge by finishing the agent run (no group_discuss receipt).
      if (askOrWork && job.status === 'done') job.groupReceipt = true;
      else throw new Error('Group turn was not acknowledged');
    }
  }

  /**
   * Held wait via the worker group-wait bridge (real MCP/PG on the server). Pass back
   * `groupCursor(groupId, seatId)` as after/afterEvent/afterWork on reconnect.
   */
  async groupWait(groupId, seatId, cursor = {}, timeoutMs = 25_000, signal) {
    const body = {
      groupId,
      seatId,
      after: Number.isInteger(cursor.after) ? cursor.after : 0,
      afterEvent: Number.isInteger(cursor.afterEvent) ? cursor.afterEvent : 0,
      afterWork: Number.isInteger(cursor.afterWork) ? cursor.afterWork : 0,
      timeoutMs,
    };
    return this.#api('/room-documents/group-wait', body, signal ?? AbortSignal.timeout(Math.min(60_000, timeoutMs + 10_000)));
  }

  /**
   * group_wait result → discussion short-sessions → confirm cursor (T-10).
   * `hooks.afterSpeakBeforeCursorConfirm` can simulate crash before cursor save.
   */
  async handleGroupWait(groupId, seatId, wait, hooks = {}) {
    return handleGroupWaitOnLink({
      link: this,
      groupId,
      seatId,
      projectId: hooks.projectId,
      wait,
      hooks,
    });
  }

  /**
   * Discussion turn result → group_discuss (speak | summarize). Failures are noted on the run like other updates;
   * the ordinary /report still runs so an older room-task dispatch can be released. 404/409 = older Super Agent
   * without the worker group_discuss path — speech still lands via /report.
   * `discussion_not_your_turn` / closed: already applied (reconnect after speak landed) — not a hard failure.
   * `discussion_not_summarizer` stays a hard failure (never treated as already applied).
   */
  async #submitGroupDiscuss(job, text) {
    const body = groupDiscussPayload(job, text);
    if (!body) return;
    try {
      await this.#api('/room-documents/group-discuss', body, AbortSignal.timeout(TASK_UPDATE_TIMEOUT_MS));
      if (job.groupWaitTurn) job.groupReceipt = true;
    } catch (error) {
      if (isDiscussionAlreadyApplied(error)) {
        if (job.groupWaitTurn) job.groupReceipt = true;
        return;
      }
      if (job.groupWaitTurn) throw error;
      const run = job.run ??= { startedAt: Date.now() };
      run.rejected = addRejection(run.rejected ?? [], rejectionOf('group-discuss', error));
      if (error.status !== 404 && error.status !== 409) {
        error.runId = job.id;
        throw error;
      }
    }
  }

  async #finish(job, outcome = job.outcome) {
    // Taken either way, so a request from a cancelled task is not opened after a later one.
    const opened = await this.#openRequestedSignIn(job.status !== 'cancelled');
    if (job.status === 'cancelled') return;
    if (outcome.result) {
      const text = opened ? outcome.result : await this.#withSignInWindow(outcome.result);
      // T-10: discussion wakes submit through the group_discuss path, then the usual report for dispatch cleanup.
      if (isDiscussionJob(job)) await this.#submitGroupDiscuss(job, text);
      if (!job.groupWaitTurn) await this.#reportPatiently(job, text);
    }
    else if (outcome.authentication) {
      // Tell the tray first: it opens the CLI's own sign-in and restarts Link, which re-queues this task.
      const agent = this.#projects.get(job.projectId)?.agent;
      if (agent) this.#onAuth(agent);
      await this.#api('/heartbeat', { busy: this.#busy(job), waitingAuthReason: outcome.authentication }, AbortSignal.timeout(10_000));
      await this.#update(job, 'progress', outcome.authentication);
    } else await this.#update(job, 'progress', outcome.failure);
    if (job.status !== 'cancelled') {
      job.status = outcome.authentication ? 'waiting_auth' : 'done';
      if (job.status === 'done') delete job.prompt;
      job.outcome = outcome;
      this.#recordRun(job, { reported: true });
      delete job.outcome;
      await this.#save();
      void this.flushRunEvents();
    }
  }

  /** The next task waiting for an employee who is free now, or null. */
  #nextJob() {
    return this.#state.jobs.find((item) => (item.status === 'queued' || item.status === 'reporting') && !this.#running.has(item.projectId)) ?? null;
  }

  /** Runs the next task of an employee who is free now (see #nextJob); resolves when it has been reported. */
  async runNext(signal, job = this.#nextJob()) {
    if (signal?.aborted || !job || this.#running.has(job.projectId)) return;
    // Held for the whole run, reporting included, so the employee's next task waits for this one.
    const slot = { job, process: { cancel() {} } };
    this.#running.set(job.projectId, slot);
    try {
      await this.#runJob(job, slot, signal);
    } finally {
      if (this.#running.get(job.projectId) === slot) this.#running.delete(job.projectId);
      this.#release(job.id);
    }
  }

  async #runJob(job, slot, signal) {
    if (job.status === 'queued') {
      job.run = { startedAt: Date.now() };
      try {
        await this.#update(job, 'progress', 'Link received the task.');
      } catch (error) {
        if (error.status !== 404 && error.status !== 409) throw error;
        // Discussion / ask / work wakes are not room-task dispatches (progress 404 is expected). Prefer runGroupTurn
        // which sets groupWaitTurn and skips #update; this guard covers enqueueWake+runNext too.
        if (!isDiscussionJob(job) && !job.groupWaitTurn) {
          // Super Agent no longer has this run for this computer: not retried, but said in the log and to the admins.
          job.status = 'done';
          delete job.prompt;
          this.#recordRun(job, { refused: true, reported: false });
          await this.#save();
          void this.flushRunEvents();
          return;
        }
      }
      if (job.status === 'cancelled' || signal?.aborted) return;
      let approver = null;
      let roomDocs = null;
      let approvals = null;
      let updates = () => Promise.resolve();
      let live = null;
      let resumed = false;
      try {
        const project = this.#workdir(job, projectDirectory(this.#projects, job.projectId));
        const progressMessages = new Set();
        // A run's updates reach the room in the order they happened: "Agent started." must never land after the
        // failure or result that followed it, or the task would look as if it were running again.
        let sent = Promise.resolve();
        const say = (body) => { sent = sent.then(() => this.#update(job, 'progress', body)).catch(() => {}); };
        updates = () => sent;
        let sessionWrite = Promise.resolve();
        const notify = (event) => {
          if (event.session) {
            this.#keepSession(job, project, event.session);
            sessionWrite = this.#save();
            void sessionWrite.catch(() => slot.process.cancel());
          }
          if (event.tools) {
            // The latest run's tool list is what this computer offers its employees now.
            this.#state.mcpTools = mcpToolsByServer(event.tools);
            void this.#save().catch(() => {});
          }
          if (event.progress && !progressMessages.has(event.progress)) {
            progressMessages.add(event.progress);
            say(event.progress);
          }
        };
        // Claude Code asks through Link's permission tool: the employee's mode decides, the room answers the rest.
        // The other clients (Codex, Cursor, Copilot, Gemini, Qwen) take the employee's mode as their own setting;
        // Codex set to ask the room for approvals keeps doing that instead.
        let mode;
        let policy = null;
        const read = await this.#policy(job);
        // The model chosen for this employee in the console; none: the client's own default.
        // A model the client refused here lately is skipped: the task runs on the client's default instead of failing again.
        // job.modelFallback: the client's own default was refused too, so this run names a model the client lists.
        const model = job.modelFallback ?? (read.model && !this.#modelRefused(project.agent, read.model) ? read.model : null);
        if (read.model && !model && !job.modelRetried) say(`The model ${read.model} is not available to this account in ${project.agent}; using the client's default model. Choose another model in My console.`);
        job.model = model;
        // Discussion (§9.1–9.2): adapters that cannot enforce speak-only limits refuse the wake; others run under
        // read-only / deny-write policy and a short session key separate from the seat's task session.
        if (isDiscussionJob(job) && !canRestrictDiscussionTools(project.agent)) {
          job.outcome = { failure: DISCUSSION_REFUSED };
        } else {
        if (project.agent === 'claude-code') policy = isDiscussionJob(job) ? withDiscussionPolicy(read) : read;
        else if (!(project.agent === 'codex' && project.approvals === 'room')) mode = isDiscussionJob(job) ? 'strict' : read.mode;
        // Codex App Server: discussion still forces a read-only sandbox via launchLive / launch path mode.
        if (isDiscussionJob(job) && project.agent === 'codex' && project.approvals === 'room') mode = 'strict';
        const session = this.#sessionOf(job, project);
        resumed = Boolean(session);
        // A locked or disconnected screen is said up front: the room hears why, the client does not try the screen.
        const desktop = await this.#desktop().catch(() => 'unknown');
        const screen = desktopNotice(desktop);
        // A window the person can watch, unless they chose the background or nobody can see this screen now.
        const visible = this.#browserMode === 'visible' && desktop !== 'locked' && desktop !== 'disconnected';
        if (screen) say(screen.progress);
        let prompt = screen ? `${screen.hint}\n\n${job.prompt}` : job.prompt;
        if (isDiscussionJob(job)) prompt = `${discussionPromptHint(job.discussion.role)}\n\n${prompt}`;
        // Claude Code and Codex get the room's shared documents as a tool (agent.mjs adds it to their MCP servers).
        // Discussion turns skip Codex App Server so read-only sandbox (`mode: strict`) is applied on the exec path.
        const appServer = project.agent === 'codex' && project.approvals === 'room' && !isDiscussionJob(job);
        // Claude Code and Codex stay running for the conversation: this message goes to the client already there.
        live = await this.#liveFor(job, project, { policy, mode, model }, session, visible);
        if (!live && !appServer && (project.agent === 'claude-code' || project.agent === 'codex') && globalThis.process.env.SUPERAGENT_ROOM_DOCS_DISABLED !== '1') {
          roomDocs = await this.#roomDocsBridge(job).catch(() => null);
        }
        const room = roomDocs ? { roomDocs: { url: roomDocs.url, secret: roomDocs.secret } } : {};
        if (policy && !live) {
          approvals = new AbortController();
          approver = await this.#approver(job, policy, approvals.signal);
        }
        const process = live ? live.process.send(prompt, notify)
          : appServer
            ? this.#launchWithApprovals(project, prompt, session, notify, (request, signal) => this.#approve(job, request, signal), { model })
            : mode ? this.#launch(project, prompt, session, notify, null, { mode, visible, ...(model ? { model } : {}), ...room })
              : this.#launch(project, prompt, session, notify, approver, { visible, ...(model ? { model } : {}), ...room });
        slot.process = process;
        if (job.status === 'cancelled') process.cancel(); // stopped while it was starting
        this.#onTask(true);
        void this.#api('/heartbeat', { busy: true, waitingAuthReason: null }, AbortSignal.timeout(10_000)).catch(() => {});
        say('Agent started.');
        job.outcome = await process.completed;
        await sessionWrite;
        }
      } catch {
        if (this.#storageFailure) throw this.#storageFailure;
        job.outcome = { failure: 'Project directory or local agent is unavailable.' };
      } finally {
        approvals?.abort();
        approver?.close();
        roomDocs?.close();
        slot.process = { cancel() {} };
        this.#release(job.id);
        // The tray shows work while any employee is working.
        this.#onTask([...this.#running.values()].some((other) => other !== slot));
        if (live) this.#restLive(job.projectId, live, job.status === 'cancelled' ? null : job.outcome);
      }
      // The conversation's session is not on this computer any more (its folder changed, its history was cleared):
      // the same task starts once more in a new session instead of failing.
      // The client could not be kept running here: this task, and the ones after it, start it once per message.
      if (job.outcome?.liveUnavailable && live && job.status !== 'cancelled') {
        this.#noLive.add(this.#projects.get(job.projectId)?.agent);
        delete job.outcome;
        return;
      }
      // The client refused the chosen model (e.g. not offered to this account): remembered, and the same task runs
      // once more on the client's default model.
      if (job.model && job.status !== 'cancelled' && !job.modelRetried && MODEL_REFUSED.test(String(job.outcome?.failure ?? ''))) {
        const agent = this.#projects.get(job.projectId)?.agent;
        this.#state.refusedModels = { ...(this.#state.refusedModels ?? {}), [`${agent}:${job.model}`]: Date.now() };
        job.modelRetried = true;
        delete job.model;
        delete job.outcome;
        await this.#save();
        return;
      }
      // The client's configured default is refused as well (its config names a model the account lost): the task runs
      // once more on the model the client itself lists as this account's default.
      if (!job.modelFallback && job.status !== 'cancelled' && MODEL_REFUSED.test(String(job.outcome?.failure ?? ''))) {
        const agent = this.#projects.get(job.projectId)?.agent;
        const offered = (this.#state.models?.[agent] ?? []).find((entry) => entry?.isDefault && entry.id !== job.model && !this.#modelRefused(agent, entry.id))?.id;
        if (offered) {
          job.modelFallback = offered;
          delete job.outcome;
          await this.#save();
          return;
        }
      }
      delete job.modelRetried;
      delete job.modelFallback;
      if (job.outcome?.sessionGone && resumed && job.status !== 'cancelled' && !job.restarted) {
        this.#forgetSession(job);
        job.restarted = true;
        delete job.outcome;
        await this.#save();
        return;
      }
      delete job.restarted;
      if (job.status === 'cancelled' || job.outcome.cancelled) {
        job.outcome = { ...job.outcome, cancelled: true };
        this.#recordRun(job);
        delete job.outcome;
        await this.#save().catch(() => {});
        void this.flushRunEvents();
        await this.#api('/heartbeat', { busy: this.#busy(job) }, AbortSignal.timeout(10_000));
        return;
      }
      await updates();
      job.status = 'reporting';
      await this.#save();
    }
    const outcome = job.outcome;
    try {
      await this.#finish(job, outcome);
    } catch (error) {
      if (error.status !== 404 && error.status !== 409) throw error;
      // Super Agent turned the result down (the run was replaced, or the task is no longer this computer's). It is
      // not sent again, but the run's line says so, and so do the admins' page and the task in the room.
      job.status = 'done';
      delete job.prompt;
      job.outcome = outcome;
      this.#recordRun(job, { reported: false });
      delete job.outcome;
      await this.#save();
      void this.flushRunEvents();
    }
    if (job.status === 'done') {
      await this.#api('/heartbeat', { busy: this.#busy(job) }, AbortSignal.timeout(10_000));
    }
  }

  /**
   * Apply a heartbeat groupSync snapshot: start/stop per-seat group_wait loops.
   * Missing groupSync keeps the legacy poll-only path (no subscription changes).
   * Empty assignments explicitly stops every subscription.
   * Exposed for T-45 unit tests (same body as the private heartbeat path).
   */
  applyGroupSync(groupSync, signal = new AbortController().signal, schedule = () => {}) {
    return this.#applyGroupSync(groupSync, signal, schedule);
  }

  /** Active subscription count (tests). */
  groupSubscriptionCount() {
    return this.#groupSubs.size;
  }

  /** Whether this group is covered by an active groupSync subscription (tests + dual-consume). */
  isGroupSubscribed(groupId) {
    return this.#subscribedToGroup(groupId);
  }

  /**
   * Apply a heartbeat groupSync snapshot: start/stop per-seat group_wait loops.
   * Missing groupSync keeps the legacy poll-only path (no subscription changes).
   * Empty assignments explicitly stops every subscription.
   */
  #applyGroupSync(groupSync, signal, schedule) {
    if (!groupSync || groupSync.protocol !== 2 || !Array.isArray(groupSync.assignments)) return;
    const rev = Number.isFinite(groupSync.revision) ? groupSync.revision : 0;
    if (rev && rev < this.#groupSyncRev) return; // ignore stale snapshots
    this.#groupSyncRev = rev || this.#groupSyncRev;
    const next = new Map();
    for (const a of groupSync.assignments) {
      if (!a || typeof a.groupId !== 'string' || typeof a.seatId !== 'string' || typeof a.projectId !== 'string') continue;
      if (!this.#projects.has(a.projectId)) continue; // project unknown: never fall back to p1
      next.set(`${a.groupId}|${a.seatId}`, a);
    }
    for (const [key, entry] of this.#groupSubs) {
      if (next.has(key)) continue;
      entry.abort.abort();
      this.#groupSubs.delete(key);
    }
    for (const [key, assignment] of next) {
      if (this.#groupSubs.has(key)) continue;
      const abort = new AbortController();
      const linked = AbortSignal.any([signal, abort.signal]);
      const run = this.#runGroupSubscription(assignment, linked, schedule).finally(() => {
        if (this.#groupSubs.get(key)?.abort === abort) this.#groupSubs.delete(key);
      });
      this.#groupSubs.set(key, { abort, assignment, run });
    }
  }

  /** One seat's group_wait loop: hold, handle wakes (pending-first), confirm cursor. */
  async #runGroupSubscription(assignment, signal, schedule) {
    const { groupId, seatId, projectId, startCursor } = assignment;
    const key = `${groupId}|${seatId}`;
    // New binding: seed from server startCursor only when we have no local confirmed cursor.
    const existing = this.groupCursor(groupId, seatId);
    if (existing.after === 0 && existing.afterEvent === 0 && existing.afterWork === 0
        && startCursor && Number.isInteger(startCursor.after)) {
      await this.confirmGroupCursor(groupId, seatId, {
        after: startCursor.after ?? 0,
        afterEvent: startCursor.afterEvent ?? 0,
        afterWork: startCursor.afterWork ?? 0,
      });
    }
    while (!signal.aborted) {
      try {
        const cursor = this.groupCursor(groupId, seatId);
        const wait = await this.groupWait(groupId, seatId, cursor, 25_000, signal);
        if (signal.aborted) break;
        if (wait?.woken) {
          await this.handleGroupWait(groupId, seatId, wait, { projectId });
          schedule?.();
        }
      } catch (error) {
        if (signal.aborted || error?.name === 'AbortError') break;
        // T-45: device revoked mid-wait → stop this seat's subscription (do not retry).
        if (error?.status === 401) {
          const entry = this.#groupSubs.get(key);
          if (entry) {
            entry.abort.abort();
            this.#groupSubs.delete(key);
          }
          break;
        }
        await this.#sleep(2_000, undefined, { signal }).catch(() => {});
      }
    }
  }

  async start(externalSignal) {
    const shutdown = new AbortController();
    const signal = AbortSignal.any([externalSignal, shutdown.signal]);
    let retryMs = FIRST_POLL_RETRY_MS;
    // One poll that runs long is retried at once without calling it a lost connection; a second in a row is one.
    let timedOut = false;
    let lastStatus;
    let publishAfter = 0;
    // The first heartbeat already says which local clients this computer has (the page shows what to do next).
    this.#clientsCheckedAt = Date.now();
    this.#clients = await Promise.race([this.#discoverClients(), delay(15_000).then(() => null)]).catch(() => null);
    const markStatus = (status) => {
      if (status === lastStatus) return;
      lastStatus = status;
      this.#onStatus(status);
    };
    let work;
    let kick = null;
    // Each employee works through its own tasks; different employees at the same time. A task that arrives for an
    // employee who is free starts at once, even while another employee is in the middle of a long one.
    const drain = async () => {
      const runners = new Map();
      let failure = null;
      while (!signal.aborted && !failure) {
        for (let job = this.#nextJob(); job && !signal.aborted; job = this.#nextJob()) {
          const projectId = job.projectId;
          const runner = this.runNext(signal, job)
            .catch((error) => { failure ??= error; })
            .finally(() => { runners.delete(projectId); });
          runners.set(projectId, runner);
        }
        if (!runners.size) break;
        await Promise.race([...runners.values(), new Promise((resolve) => { kick = resolve; })]);
        kick = null;
      }
      await Promise.allSettled([...runners.values()]);
      if (failure) throw failure;
    };
    const schedule = () => {
      kick?.();
      work ??= drain().catch((error) => {
        if (this.#storageFailure) shutdown.abort();
        if (!signal.aborted) {
          console.error(error.message);
          this.#recordError(error);
        }
      }).finally(() => { work = null; });
    };
    try {
      while (!signal.aborted) {
        schedule();
        try {
          if (Date.now() >= publishAfter) {
            const hb = await this.#api(
              '/heartbeat',
              { capabilities: this.#capabilities(), groupProtocol: 2 },
              AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            );
            this.#applyGroupSync(hb?.groupSync, signal, schedule);
            publishAfter = Date.now() + 30_000;
          }
          // Without groupSync, keep the legacy device poll. With subscriptions, still poll for device commands.
          await this.poll(AbortSignal.any([signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]));
          markStatus('connected');
          // Events kept while Super Agent could not be reached go out once it can.
          if (this.#state.runEvents.length) void this.flushRunEvents();
          retryMs = FIRST_POLL_RETRY_MS;
          timedOut = false;
          schedule();
        } catch (error) {
          if (this.#storageFailure) throw this.#storageFailure;
          if (signal.aborted) break;
          if (error.status === 401) {
            markStatus('revoked');
            throw error;
          }
          if (error.name === 'TimeoutError' && !timedOut) {
            timedOut = true;
            continue;
          }
          timedOut = false;
          markStatus('reconnecting');
          publishAfter = 0;
          console.error(error.message);
          await this.#sleep(retryMs, undefined, { signal }).catch(() => {});
          retryMs = Math.min(retryMs * 2, MAX_POLL_RETRY_MS);
        }
      }
    } finally {
      shutdown.abort();
      for (const entry of this.#groupSubs.values()) entry.abort.abort();
      this.#groupSubs.clear();
      for (const entry of this.#running.values()) entry.process.cancel();
      this.#closeIdleLives(true);
      await work;
    }
    if (this.#storageFailure) throw this.#storageFailure;
  }
}
