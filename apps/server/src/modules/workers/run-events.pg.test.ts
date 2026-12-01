import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { expect, it } from 'vitest';
import { PgRunEventStore, PgWorkerRegistry } from './pg-registry.js';
import { registerWorker } from './registry.js';
import { RUN_EVENTS_KEEP, type RunEvent } from './run-events.js';

const databaseUrl = process.env.DATABASE_URL;
const live = databaseUrl ? it : it.skip;
const SCHEMA = `runlog_${randomUUID().replace(/-/g, '')}`;
const here = path.dirname(fileURLToPath(import.meta.url));
// The real migrations, minus the GRANTs (the test role may not have superagent_app).
const MIGRATION = ['0013_workers.sql', '0029_worker_run_events.sql'].map((file) =>
  readFileSync(path.resolve(here, '../../../migrations', file), 'utf8').replace(/^GRANT .*$/gm, ''),
).join('\n');

const run = (runId: string): RunEvent => ({
  kind: 'run', runId, projectId: 'p1', agent: 'codex', startedAt: 1, endedAt: 2, outcome: 'result', reason: null,
  exitCode: 0, reported: false, rejected: [{ call: 'report', status: 409, code: 'run_replaced' }], linkVersion: '0.1.19',
});

live('PgRunEventStore: keeps each computer\'s newest events in order, per company', async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query(`CREATE SCHEMA "${SCHEMA}"; SET search_path TO "${SCHEMA}";`);
    await client.query(MIGRATION);
    const db = { query: async <T>(text: string, params: readonly unknown[]) => ({ rows: (await client.query(text, params as unknown[])).rows as T[] }) };
    const tenant = randomUUID();
    const t0 = Date.UTC(2026, 11, 1, 12, 0, 0);
    const { worker } = await registerWorker(new PgWorkerRegistry(db), { tenantId: tenant, name: 'pc', kind: 'link', createdBy: 'u1' }, t0);
    const store = new PgRunEventStore(db);
    for (let i = 0; i < 6; i++) await store.add(tenant, worker.id, Array.from({ length: 10 }, (_, j) => run(`task_${i * 10 + j}`)), t0 + i);
    const kept = await store.recent(tenant, worker.id, 100);
    expect(kept).toHaveLength(RUN_EVENTS_KEEP);
    expect(kept[0]).toMatchObject({ workerId: worker.id, receivedAt: t0 + 5, event: { runId: 'task_59', rejected: [{ code: 'run_replaced' }] } });
    expect(kept.at(-1)!.event).toMatchObject({ runId: 'task_10' });
    expect(await store.recent(randomUUID(), worker.id, 10)).toEqual([]);
  } finally {
    await client.query(`DROP SCHEMA "${SCHEMA}" CASCADE`).catch(() => undefined);
    client.release();
    await pool.end();
  }
});
