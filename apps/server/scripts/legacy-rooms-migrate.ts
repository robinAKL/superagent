/**
 * Legacy rooms → v2 groups: backup, count, apply (via migrate), spot-check.
 *
 *   npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url postgres://… --backup
 *   npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url postgres://… --apply
 */
import pg from 'pg';
import { migrate } from '../src/migrate.js';

const args = process.argv.slice(2);
function argValue(flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}
function has(flag: string): boolean {
  return args.includes(flag);
}

const url = argValue('--url') || process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL or --url required');
  process.exit(2);
}

const TABLES = [
  'rooms', 'room_members', 'room_messages', 'room_tasks', 'employees',
  'groups', 'group_seats', 'group_messages', 'group_tasks',
] as const;

async function counts(client: pg.PoolClient) {
  const out: Record<string, number | null> = {};
  for (const t of TABLES) {
    const exists = await client.query('select to_regclass($1) as r', [`public.${t}`]);
    if (!exists.rows[0].r) {
      out[t] = null;
      continue;
    }
    const r = await client.query(`select count(*)::int as n from ${t}`);
    out[t] = r.rows[0].n;
  }
  const legacy = await client.query(`select count(*)::int as n from groups where legacy_room_id is not null`);
  out.groups_from_legacy = legacy.rows[0]?.n ?? 0;
  return out;
}

async function backup(client: pg.PoolClient) {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const schema = `legacy_backup_${stamp}`;
  await client.query(`CREATE SCHEMA ${schema}`);
  for (const t of ['rooms', 'room_members', 'room_messages', 'room_tasks', 'employees'] as const) {
    const exists = await client.query('select to_regclass($1) as r', [`public.${t}`]);
    if (!exists.rows[0].r) continue;
    await client.query(`CREATE TABLE ${schema}.${t} AS TABLE public.${t}`);
  }
  console.log(JSON.stringify({ backupSchema: schema }));
  return schema;
}

async function spotCheck(client: pg.PoolClient, limit = 3) {
  const groups = await client.query(
    `select tenant_id, id, name, legacy_room_id from groups where legacy_room_id is not null order by created_at limit $1`,
    [limit],
  );
  const rows = [];
  for (const g of groups.rows) {
    const seats = await client.query(
      `select kind, role, display_name, user_id, legacy_employee_id from group_seats where tenant_id=$1 and group_id=$2 and removed_at is null order by kind, display_name`,
      [g.tenant_id, g.id],
    );
    const msgs = await client.query(
      `select count(*)::int as n from group_messages where tenant_id=$1 and group_id=$2`,
      [g.tenant_id, g.id],
    );
    const tasks = await client.query(
      `select count(*)::int as n from group_tasks where tenant_id=$1 and group_id=$2`,
      [g.tenant_id, g.id],
    );
    rows.push({
      group: g,
      seats: seats.rows,
      messageCount: msgs.rows[0].n,
      taskCount: tasks.rows[0].n,
    });
  }
  return rows;
}

const pool = new pg.Pool({ connectionString: url });

if (has('--apply')) {
  const beforeClient = await pool.connect();
  let before;
  try {
    if (has('--backup')) await backup(beforeClient);
    before = await counts(beforeClient);
    console.log(JSON.stringify({ before }));
  } finally {
    beforeClient.release();
  }
  const applied = await migrate(pool, undefined, (m) => console.error(m));
  console.log(JSON.stringify({ applied }));
  const afterClient = await pool.connect();
  try {
    console.log(JSON.stringify({ after: await counts(afterClient) }));
    console.log(JSON.stringify({ spotCheck: await spotCheck(afterClient) }, null, 2));
  } finally {
    afterClient.release();
  }
  await pool.end();
  process.exit(0);
}

const client = await pool.connect();
try {
  if (has('--backup')) await backup(client);
  console.log(JSON.stringify({ before: await counts(client) }));
  if (has('--spot-check')) {
    console.log(JSON.stringify({ spotCheck: await spotCheck(client) }, null, 2));
  }
} finally {
  client.release();
  await pool.end();
}
