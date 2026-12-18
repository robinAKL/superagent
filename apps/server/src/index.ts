import { APP_ROLES, type AppRole } from '@superagent/shared';
import { buildApp } from './app.js';
import { forEachTenant, setFallbackTenant } from './tenancy.js';
import { dispatchBound, runWorker } from './worker.js';
import { bindRuntimeDb, runtimeState } from './modules/runtime/index.js';
import { answerAwaiting, bindRoomBrain, bindRoomStore, catchUpRoom, hydrateRoom, startRoomSupervisor } from './modules/room/index.js';
import { bindSecretValues } from './modules/room/secrets.js';
import { bindGroupStore } from './modules/groups/index.js';
import { PgGroupStore } from './modules/groups/store.js';
import { bindDocStore, PgDocStore } from './modules/groups/docs.js';
import { bindGroupEventHub, GroupEventHub } from './modules/groups/listen.js';
import { gatewayBrain } from './modules/room/brain.js';
import { answerFromMcp } from './modules/knowledge/mcp-answer.js';
import { KnowledgeService } from './modules/knowledge/service.js';
import { hash as knowledgeId } from './modules/knowledge/domain.js';
import { bindWorkersDb, startPgListener } from './modules/workers/index.js';
import { bindAccounts } from './modules/accounts/index.js';
import { bindScheduleStore, startScheduleTimer } from './modules/schedules/index.js';
import { PgScheduleStore } from './modules/schedules/pg-schedules.js';
import { PgAccountStore, PgMailDraftStore } from './modules/accounts/pg-accounts.js';
import { mailState, startMailPoller } from './modules/accounts/mail.js';
import { accountsState } from './modules/accounts/index.js';
import { microsoftProvider } from './modules/accounts/microsoft.js';
import { bindSopStore, hydrateSop } from './modules/sop/index.js';
import { bindGatewayStore, hydrateGateway } from './modules/gateway/index.js';
import { bindInboxStore, hydrateInbox } from './modules/humanwork/index.js';
import { bindExecutionStore, hydrateExecutions } from './modules/execution/index.js';
import { createKnowledgeDeps, knowledgeReady, restoreConfirmedOrganizations } from './modules/knowledge/runtime.js';
import { tickKnowledge } from './modules/knowledge/worker.js';
import { createLongWorkDeps } from './modules/longwork/runtime.js';
import { pgMailSopConsumer } from './modules/longwork/execution-adapter.js';

/** Microsoft 365 mailbox sign-in, when the platform app registration is configured. */
function accountProvider() {
  const clientId = process.env.MS_ACCOUNTS_CLIENT_ID, clientSecret = process.env.MS_ACCOUNTS_CLIENT_SECRET;
  return clientId && clientSecret ? microsoftProvider({ clientId, clientSecret }) : null;
}

const role = (process.env.APP_ROLE ?? 'web') as AppRole;
if (!APP_ROLES.includes(role)) {
  console.error(`Unknown APP_ROLE "${role}". Expected one of: ${APP_ROLES.join(', ')}`);
  process.exit(1);
}

if (role === 'web') {
  const { createRuntime } = await import('./bootstrap.js');
  const runtime = await createRuntime(process.env); // throws BootstrapError naming missing settings → container exits
  const knowledge = createKnowledgeDeps(runtime);
  const longwork = createLongWorkDeps(runtime);
  // Super Agent's reading of the company knowledge, always as someone: the person asking, or a digital employee as the
  // person responsible for it within its group (see room/index.ts employeeReader). Their access applies.
  const knowledgeSearch = new KnowledgeService(knowledge);
  // v2 groups: PostgreSQL is the only source of truth (no hydration, no process-memory copy). Bound before the
  // legacy room so the groups API never depends on the old command room or its brain.
  if (runtime.groupsPool) {
    const groupsPool = runtime.groupsPool;
    bindGroupStore(new PgGroupStore(groupsPool));
    bindDocStore(new PgDocStore(groupsPool));
    // group_wait holds are woken by LISTEN group_events on one lazily opened connection (released when idle).
    bindGroupEventHub(new GroupEventHub({ connect: () => groupsPool.connect() }));
  }
  console.log(JSON.stringify({ msg: 'groups store', store: runtime.groupsPool ? 'postgres' : 'memory' }));
  // v2 has no platform brain: agents in a group decide and coordinate by the room protocol. The old command room
  // falls back to its fixed rules; ROOM_BRAIN=legacy brings the model-driven brain back for the old room only.
  const legacyBrain = process.env.ROOM_BRAIN === 'legacy'
    ? gatewayBrain(runtime.llm, undefined, (why) => console.warn(`room brain: ${why}; using fixed rules`)) : null;
  console.log(JSON.stringify({ msg: 'room brain', brain: legacyBrain ? 'legacy' : 'off' }));
  bindRoomBrain(legacyBrain, knowledge.liveMcp ? {
    sources: async (user) => (await knowledge.liveMcp!.sources(user)).map(({ id, name, endpoint }) => ({ id, name, endpoint })),
    ask: (user, sourceId, question) => answerFromMcp(user, sourceId, question, knowledge.liveMcp!, runtime.llm, { quick: true }),
    knowledge: async (user, query) => (await knowledgeSearch.search(user, query)).hits.slice(0, 3)
      .map((hit) => ({ title: hit.title, quote: hit.quote, locator: hit.locator, scope: hit.scope })),
    knowledgeSearch: async (reader, query) => (await knowledgeSearch.search(reader, query)).hits.slice(0, 8)
      .map((hit) => ({ id: knowledgeId(hit.sourceId), version: hit.version, title: hit.title, quote: hit.quote, locator: hit.locator, scope: hit.scope })),
    knowledgeRead: async (reader, id, version) => {
      const doc = await knowledgeSearch.preview(reader, id, version, { confirmedOnly: true });
      return { title: doc.title, text: doc.chunks.map((chunk) => chunk.text).join('\n').slice(0, 60_000), truncated: doc.truncated || doc.chunks.reduce((n, c) => n + c.text.length, 0) > 60_000 };
    },
  } : null);
  // Credentials people hand employees in the room keep their values where the model key is kept (Key Vault).
  bindSecretValues(runtime.app.setupDeps.secrets);
  let roomHydrated = !runtime.pool;
  let sopHydrated = !runtime.pool;
  let inboxHydrated = !runtime.pool;
  let executionHydrated = !runtime.pool;
  // Super Agent manages the board on a timer; with a database it starts once the room is loaded.
  if (!runtime.pool) { startRoomSupervisor(); startScheduleTimer(); startMailPoller(() => accountsState.current); bindAccounts({ secrets: runtime.app.setupDeps.secrets, provider: accountProvider() }); }
  if (runtime.pool) {
    // T-41: command-room rows, the task queue, and published SOP versions share one PostgreSQL.
    const pool = runtime.pool;
    const db = { query: async <T>(text: string, params: readonly unknown[]) => ({ rows: (await pool.query(text, params as unknown[])).rows as T[] }) };
    bindRoomStore(db);
    bindRuntimeDb(db);
    bindScheduleStore(new PgScheduleStore(db));
    mailState.drafts = new PgMailDraftStore(db);
    bindAccounts({ store: new PgAccountStore(db), secrets: runtime.app.setupDeps.secrets, provider: accountProvider() });
    bindWorkersDb({
      ...db,
      // Room-binding changes run several statements on one connection under a per-tenant lock.
      async transaction<T>(work: (tx: typeof db) => Promise<T>): Promise<T> {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await work({ query: async <R>(text: string, params: readonly unknown[]) => ({ rows: (await client.query(text, params as unknown[])).rows as R[] }) });
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw error;
        } finally {
          client.release();
        }
      },
    });
    // One dedicated connection LISTENs for new work and worker events so held polls wake at once (T-07).
    startPgListener(() => pool.connect());
    bindSopStore(db);
    bindGatewayStore(db);
    bindInboxStore(db);
    bindExecutionStore(db);
    // Never crash the web role on an unreachable database: retry in the background and stay not-ready until done.
    // The server this one replaces goes on for a moment after this one loaded the rows. Once it is gone, what it
    // still saved is taken in, and the messages Super Agent was reading when it stopped are read again and answered
    // (not before: it may still be answering them itself).
    const settle = () => {
      setTimeout(() => { void catchUpRoom().then(() => answerAwaiting()).catch((e: unknown) => console.warn(`room catch-up failed: ${e instanceof Error ? e.message : String(e)}`)); }, 60_000).unref();
      setTimeout(() => { void catchUpRoom().catch(() => undefined); }, 240_000).unref();
    };
    const hydrate = () => hydrateRoom().then(() => { roomHydrated = true; startRoomSupervisor(); startScheduleTimer(); startMailPoller(() => accountsState.current); settle(); }, (e: unknown) => {
      console.log(JSON.stringify({ msg: 'room hydration failed; retrying', error: e instanceof Error ? e.message : String(e) }));
      setTimeout(hydrate, 5000).unref();
    });
    void hydrate();
    const hydrateSopRows = () => hydrateSop().then(() => { sopHydrated = true; }, (e: unknown) => {
      console.log(JSON.stringify({ msg: 'sop hydration failed; retrying', error: e instanceof Error ? e.message : String(e) }));
      setTimeout(hydrateSopRows, 5000).unref();
    });
    void hydrateSopRows();
    const hydrateGatewayRows = () => hydrateGateway().then(() => undefined, (e: unknown) => {
      console.log(JSON.stringify({ msg: 'gateway hydration failed; retrying', error: e instanceof Error ? e.message : String(e) }));
      setTimeout(hydrateGatewayRows, 5000).unref();
    });
    void hydrateGatewayRows();
    const hydrateInboxRows = () => hydrateInbox().then(() => { inboxHydrated = true; }, (e: unknown) => {
      console.log(JSON.stringify({ msg: 'inbox hydration failed; retrying', error: e instanceof Error ? e.message : String(e) }));
      setTimeout(hydrateInboxRows, 5000).unref();
    });
    void hydrateInboxRows();
    const hydrateExecutionRows = () => hydrateExecutions().then(() => { executionHydrated = true; }, (e: unknown) => {
      console.log(JSON.stringify({ msg: 'execution hydration failed; retrying', error: e instanceof Error ? e.message : String(e) }));
      setTimeout(hydrateExecutionRows, 5000).unref();
    });
    void hydrateExecutionRows();
  }
  const app = await buildApp({ ...runtime.app, knowledgeDeps: knowledge, longWorkDeps: longwork,
    readiness: [...runtime.app.readiness, { name: 'knowledge', check: () => knowledgeReady(knowledge) }, { name: 'longwork', check: longwork.ready }, { name: 'room', check: async () => roomHydrated }, { name: 'sop', check: async () => sopHydrated }, { name: 'inbox', check: async () => inboxHydrated }, { name: 'execution', check: async () => executionHydrated }], serveWeb: true, logger: true });
  app.addHook('onClose', async () => { await knowledge.close?.(); await runtime.close(); });
  // Employees and tool placeholders live in process memory; the confirmed organization in the tenant document brings them back.
  void restoreConfirmedOrganizations(knowledge).then(n => { if (n) console.log(JSON.stringify({ msg: 'organization restored', restored: n })); }, (e: unknown) => console.log(JSON.stringify({ msg: 'organization restore failed', error: e instanceof Error ? e.message : String(e) })));
  const port = Number(process.env.PORT ?? 8080);
  await app.listen({ host: process.env.BIND_HOST ?? (runtime.config.mode === 'dev' ? '127.0.0.1' : '0.0.0.0'), port });
} else if (role === 'worker') {
  const { createRuntime } = await import('./bootstrap.js');
  const runtime = await createRuntime(process.env);
  setFallbackTenant(runtime.config.platformTenantId);
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  const knowledge = createKnowledgeDeps(runtime);
  if (runtime.pool) {
    const pool = runtime.pool;
    const db = { query: async <T>(text: string, params: readonly unknown[]) => ({ rows: (await pool.query(text, params as unknown[])).rows as T[] }) };
    bindExecutionStore(db); bindGatewayStore(db); bindInboxStore(db);
    try { await hydrateGateway(); } catch (error) { await runtime.close(); throw error; }
  }
  const longwork = createLongWorkDeps(runtime, process.env, runtime.pool ? pgMailSopConsumer(runtime.pool) : undefined);
  if (!await longwork.ready()) { await runtime.close(); throw Error('Longwork migrations are required before starting the worker'); }
  if (!await knowledgeReady(knowledge)) { await knowledge.close?.(); await runtime.close(); throw Error('Knowledge migrations are required before starting the worker'); }
  let lastHeartbeat = 0;
  // Background work runs company by company. The list is read again every minute so a new company is picked up.
  let tenantCache: { at: number; ids: string[] } = { at: 0, ids: [] };
  const tenantIds = async (): Promise<string[]> => {
    if (Date.now() - tenantCache.at < 60_000) return tenantCache.ids;
    const ids = new Set([runtime.config.platformTenantId]);
    if (runtime.pool) for (const row of (await runtime.pool.query<{ t: string }>('SELECT id::text AS t FROM tenants UNION SELECT tenant_id AS t FROM knowledge_tenants')).rows) ids.add(row.t);
    tenantCache = { at: Date.now(), ids: [...ids] };
    return tenantCache.ids;
  };
  const eachTenant = async (work: (tenantId: string) => Promise<unknown>) => forEachTenant(await tenantIds(), work,
    (tenantId, error) => console.error(JSON.stringify({ msg: 'worker_tick_failed', tenantId, error: error instanceof Error ? error.message : String(error) })));
  try { await runWorker({ runtime, signal: controller.signal, heartbeatMs: 1000,
    ticks: [
      async () => { await eachTenant((tenantId) => tickKnowledge(knowledge, tenantId)); },
      async () => { await eachTenant((tenantId) => longwork.tick(tenantId)); },
      // T-41 queue: one claim per tick and company for kinds with a registered handler; nothing claimed without one.
      async () => {
        if (!runtime.pool) return;
        const pool = runtime.pool;
        const db = { query: async <T>(text: string, params: readonly unknown[]) => ({ rows: (await pool.query(text, params as unknown[])).rows as T[] }) };
        await eachTenant((tenantId) => dispatchBound(db, runtimeState.queue, process.env.WORKER_ID ?? 'worker', tenantId));
      },
    ],
    log: entry => { if (entry.msg !== 'worker heartbeat' || Date.now() - lastHeartbeat >= 15_000) { console.log(JSON.stringify(entry)); lastHeartbeat = Date.now(); } },
  }); } finally { await knowledge.close?.(); }
} else {
  // APP_ROLE=browser: one sandbox run per Job execution (browser image variant, Dockerfile.browser).
  const { runFromEnv } = await import('./browser/runner.js');
  await runFromEnv();
}
