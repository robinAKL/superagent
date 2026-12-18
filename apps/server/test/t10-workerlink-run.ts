/**
 * Standalone T-10 runner (tsx): real WorkerLink → HTTP worker-link → PG.
 * Invoked by groups-link-t10-v2.test.ts so vitest does not import apps/link (path-with-spaces).
 */
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { migrate } from '../src/migrate.js';
import { callGroupTool, setGroupClock } from '../src/modules/groups/mcp.js';
import { MemoryGroupStore, PgGroupStore } from '../src/modules/groups/store.js';
import { bindGroupStore } from '../src/modules/groups/index.js';
import { buildApp } from '../src/app.js';
import { registerWorker, resetWorkers, workersState } from '../src/modules/workers/index.js';
import { WorkerLink } from '../../link/link.mjs';
import type { Role } from '@superagent/shared';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL required');
  process.exit(2);
}

process.env.SUPERAGENT_BROWSER_DISABLED = '1';
process.env.SUPERAGENT_DESKTOP_DISABLED = '1';
process.env.SUPERAGENT_ROOM_DOCS_DISABLED = '1';
process.env.SUPERAGENT_LIVE_DISABLED = '1';

const T = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const as = (user: string, roles = 'employee') => ({ 'x-dev-user': `${user}|${roles}||${T}` });
const redact = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 12);

type WaitOut = {
  woken: boolean;
  discussions: Array<{ id: string; need: string; round: number; eventId: number }>;
  cursor: { after: number; afterEvent: number };
};

async function main() {
  const log: string[] = [];
  let now = Date.UTC(2026, 11, 18, 0, 0, 0);
  const pool = new pg.Pool({ connectionString: url });
  await migrate(pool, undefined, () => undefined);
  const store = new PgGroupStore(pool);
  bindGroupStore(store);
  setGroupClock(() => now);
  resetWorkers();
  workersState.now = () => now;
  const app = await buildApp({ auth: { mode: 'dev', platformTenantId: T } });

  const tmpRoot = await mkdtemp(join(tmpdir(), 'sa-t10-wl-'));
  await writeFile(join(tmpRoot, 'fake.mjs'), 'console.log("unused")');

  const seat: Record<string, string> = {};
  const workerTok: Record<string, string> = {};
  const workerId: Record<string, string> = {};

  try {
    const created = await app.inject({
      method: 'POST', url: '/api/v1/groups/', headers: as('alice'),
      payload: { name: 'T-10 WorkerLink discuss', mode: 'open', displayName: 'Alice' },
    });
    if (created.statusCode !== 201) throw new Error(`create group: ${created.statusCode} ${created.body}`);
    const g = created.json().group.id as string;
    seat.Alice = created.json().seat.id;

    for (const [name, owner] of [['Coder', 'cody'], ['Reviewer', 'rita']] as const) {
      const { worker, token } = await registerWorker(
        workersState.registry,
        { tenantId: T, name: `${name}-box`, kind: 'link', capabilities: { kinds: [], agents: ['claude-code'] }, createdBy: owner },
        now,
      );
      workerTok[name] = token;
      workerId[name] = worker.id;
      await app.inject({
        method: 'POST', url: '/api/v1/worker-link/heartbeat',
        headers: { authorization: `Bearer ${token}` }, payload: {},
      });
      const admin = await app.inject({
        method: 'POST', url: `/api/v1/groups/${g}/seats`,
        headers: as('root', 'admin'),
        payload: {
          kind: 'agent', displayName: name, adapter: 'claude-code', ownerUserId: owner,
          deviceId: worker.id, workspacePath: tmpRoot,
        },
      });
      if (admin.statusCode !== 201) throw new Error(`seat ${name}: ${admin.statusCode} ${admin.body}`);
      seat[name] = admin.json().seat.id;
    }

    // Bridge auth tests
    const auth = { authorization: `Bearer ${workerTok.Coder}` };
    const noSeat = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/room-documents/group-wait',
      headers: auth, payload: { groupId: g, after: 0, afterEvent: 0, timeoutMs: 100 },
    });
    if (noSeat.statusCode !== 403 || noSeat.json().error !== 'forbidden') {
      throw new Error(`missing seatId expected 403, got ${noSeat.statusCode} ${noSeat.body}`);
    }
    const human = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/room-documents/group-discuss',
      headers: auth,
      payload: { groupId: g, seatId: seat.Alice, action: 'speak', id: 'D-01', text: 'nope' },
    });
    if (human.statusCode !== 403) throw new Error(`human seat expected 403, got ${human.statusCode}`);
    const stolen = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/room-documents/group-wait',
      headers: auth,
      payload: { groupId: g, seatId: seat.Reviewer, after: 0, afterEvent: 0, timeoutMs: 100 },
    });
    if (stolen.statusCode !== 403) throw new Error(`stolen seat expected 403, got ${stolen.statusCode}`);
    log.push('bridge 403: missing seatId, human seat, wrong worker seat');

    const injectFetcher = (token: string) => async (u: URL, init: RequestInit) => {
      const path = u.pathname + (u.search || '');
      const res = await app.inject({
        method: 'POST', url: path,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        payload: init.body ? JSON.parse(String(init.body)) : {},
      });
      return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    };

    const makeLink = (seatName: string, speakTexts: Record<string, string>) => {
      const stateFile = join(tmpRoot, `state-${seatName}.json`);
      const launch = (_p: unknown, prompt: string, session: string | null, notify?: (e: { session: string }) => void) => {
        const sid = session ?? `sess-${Date.now().toString(36)}`;
        notify?.({ session: sid });
        const text = Object.entries(speakTexts).find(([needle]) => prompt.includes(needle))?.[1]
          ?? (prompt.includes('Sum up') ? 'Conclusion: ship LISTEN.' : `${seatName} view`);
        return { completed: Promise.resolve({ result: text }), cancel() {} };
      };
      return new WorkerLink(
        {
          endpoint: 'http://127.0.0.1',
          stateFile,
          projects: { p1: { directory: tmpRoot, executable: join(tmpRoot, 'fake.mjs'), agent: 'claude-code' } },
        },
        workerTok[seatName],
        { fetcher: injectFetcher(workerTok[seatName]), launch, desktop: async () => 'available', discover: async () => null },
      );
    };

    const coder = makeLink('Coder', { 'your turn': 'Coder R1: prefer LISTEN+cursor' });
    const reviewer = makeLink('Reviewer', {
      'your turn': 'Reviewer agrees LISTEN',
      'Sum up': 'Conclusion: use PG LISTEN/NOTIFY with confirmed cursors.',
    });

    const started = await callGroupTool(store, {
      tenantId: T, userId: 'alice', roles: ['employee'] as Role[], projectScopes: [],
    }, 'group_discuss', {
      groupId: g, seatId: seat.Alice, action: 'start',
      question: 'T-10: LISTEN vs poll for group_wait?',
      participants: ['Coder', 'Reviewer'],
      summarizer: 'Reviewer',
      rounds: 2,
      minutes: 30,
      clientMessageId: `t10-wl-${Date.now()}`,
    }) as { discussion: { id: string } };
    const id = started.discussion.id;
    log.push(`discussion id=${redact(id)}`);

    let w = await coder.groupWait(g, seat.Coder, coder.groupCursor(g, seat.Coder), 8_000) as WaitOut;
    if (!w.woken || !w.discussions.some((d) => d.id === id && d.need === 'speak' && d.round === 1)) {
      throw new Error(`Coder R1 wake missing: ${JSON.stringify(w)}`);
    }
    const wake1 = w.discussions.find((d) => d.id === id && d.need === 'speak')!;
    log.push(`Coder wake1 eventId=${wake1.eventId} cursor=${JSON.stringify(w.cursor)}`);

    const crashed = await coder.handleGroupWait(g, seat.Coder, w, { projectId: 'p1', skipCursorConfirm: true });
    if (crashed.confirmed) throw new Error('expected skipCursorConfirm');
    if (JSON.stringify(coder.groupCursor(g, seat.Coder)) !== JSON.stringify({ after: 0, afterEvent: 0 })) {
      throw new Error('cursor should stay 0/0 after crash');
    }
    log.push(`disconnect: speak landed, cursor still ${JSON.stringify(coder.groupCursor(g, seat.Coder))}`);

    w = await coder.groupWait(g, seat.Coder, coder.groupCursor(g, seat.Coder), 8_000) as WaitOut;
    if (w.discussions.some((d) => d.id === id && d.need === 'speak' && d.round === 1)) {
      throw new Error('R1 speak must not re-wake after reconnect');
    }
    const re = await coder.handleGroupWait(g, seat.Coder, w, { projectId: 'p1' });
    if (!re.confirmed) throw new Error('reconnect must confirm cursor');
    if (w.discussions.length === 0 && re.ran.length !== 0) throw new Error('addressed-only must not re-run speak');
    log.push(`Coder confirmed cursor=${JSON.stringify(re.cursor)} after reconnect; discussions=${w.discussions.length}`);

    const dup = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/room-documents/group-discuss',
      headers: { authorization: `Bearer ${workerTok.Coder}` },
      payload: { groupId: g, seatId: seat.Coder, action: 'speak', id, text: 'DUPLICATE should not land' },
    });
    if (dup.statusCode !== 409 || dup.json().error !== 'discussion_not_your_turn') {
      throw new Error(`dup speak: ${dup.statusCode} ${dup.body}`);
    }

    w = await reviewer.groupWait(g, seat.Reviewer, reviewer.groupCursor(g, seat.Reviewer), 8_000) as WaitOut;
    if (!w.woken) throw new Error('Reviewer R1 not woken');
    await reviewer.handleGroupWait(g, seat.Reviewer, w, { projectId: 'p1' });

    w = await coder.groupWait(g, seat.Coder, coder.groupCursor(g, seat.Coder), 8_000) as WaitOut;
    if (!w.discussions.some((d) => d.id === id && d.round === 2 && d.need === 'speak')) {
      throw new Error(`Coder R2 wake missing: ${JSON.stringify(w)}`);
    }
    const wakeR2 = w.discussions.find((d) => d.round === 2)!;
    if (wakeR2.eventId <= wake1.eventId) throw new Error('R2 eventId must be > R1');
    log.push(`Coder wake R2 eventId=${wakeR2.eventId}`);
    await coder.handleGroupWait(g, seat.Coder, w, { projectId: 'p1' });

    w = await reviewer.groupWait(g, seat.Reviewer, reviewer.groupCursor(g, seat.Reviewer), 8_000) as WaitOut;
    await reviewer.handleGroupWait(g, seat.Reviewer, w, { projectId: 'p1' });

    w = await reviewer.groupWait(g, seat.Reviewer, reviewer.groupCursor(g, seat.Reviewer), 8_000) as WaitOut;
    if (!w.discussions.some((d) => d.need === 'summarize')) throw new Error('summarize wake missing');
    await reviewer.handleGroupWait(g, seat.Reviewer, w, { projectId: 'p1' });

    const sneaky = await app.inject({
      method: 'POST', url: '/api/v1/worker-link/room-documents/group-discuss',
      headers: { authorization: `Bearer ${workerTok.Coder}` },
      payload: { groupId: g, seatId: seat.Coder, action: 'summarize', id, text: 'sneaky' },
    });
    if (sneaky.statusCode !== 409 || !/discussion_not_summarizer|discussion_closed/.test(String(sneaky.json().error))) {
      throw new Error(`sneaky summarize: ${sneaky.statusCode} ${sneaky.body}`);
    }

    const got = await callGroupTool(store, {
      tenantId: T, userId: 'alice', roles: ['employee'] as Role[], projectScopes: [],
    }, 'group_discuss', { groupId: g, seatId: seat.Alice, action: 'get', id }) as {
      discussion: {
        turns: Array<{ round: number; seat: string; text?: string; absent?: boolean }>;
        conclusion?: { kind: string; text?: string; by?: string };
      };
    };
    const turns = got.discussion.turns.filter((t) => !t.absent && t.text && t.round >= 1);
    const byRoundSeat = turns.map((t) => `${t.round}:${t.seat}`).sort();
    const expectSeats = ['1:Coder', '1:Reviewer', '2:Coder', '2:Reviewer'].sort();
    if (JSON.stringify(byRoundSeat) !== JSON.stringify(expectSeats)) {
      throw new Error(`turns ${byRoundSeat.join(',')} != ${expectSeats.join(',')}`);
    }
    if (turns.some((t) => String(t.text).includes('DUPLICATE'))) throw new Error('duplicate text landed');
    if (got.discussion.conclusion?.kind !== 'conclusion') throw new Error(`kind=${got.discussion.conclusion?.kind}`);
    if (got.discussion.conclusion?.by !== 'Reviewer') throw new Error(`by=${got.discussion.conclusion?.by}`);
    if (!/LISTEN/.test(got.discussion.conclusion?.text ?? '')) throw new Error('conclusion text');

    log.push(`turns=${byRoundSeat.join(',')} conclusion=${got.discussion.conclusion?.kind} by=${got.discussion.conclusion?.by}`);
    log.push(`final cursors Coder=${JSON.stringify(coder.groupCursor(g, seat.Coder))} Reviewer=${JSON.stringify(reviewer.groupCursor(g, seat.Reviewer))}`);
    log.push(`workers Coder=${redact(workerId.Coder)} Reviewer=${redact(workerId.Reviewer)}`);
    console.log(log.join('\n'));
    console.log('T10_OK');
  } finally {
    setGroupClock();
    await app.close();
    bindGroupStore(new MemoryGroupStore());
    resetWorkers();
    await pool.end();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
