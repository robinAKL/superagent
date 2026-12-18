/**
 * Legacy rooms → v2 groups: backup, count, apply data migration (manual only), spot-check.
 *
 * Data SQL is NOT under migrations/ and is never run by fly.toml migrate.js.
 * --apply runs ONLY data-migrations/legacy_rooms_to_groups.sql (not migrate()),
 * inside one transaction, with backup on by default (--no-backup to skip).
 *
 *   npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url postgres://… --spot-check
 *   npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url postgres://… --apply --i-confirm-legacy-data-migrate
 *   npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url postgres://… --apply --i-confirm-legacy-data-migrate --no-backup
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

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

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA_SQL = path.resolve(here, '../data-migrations/legacy_rooms_to_groups.sql');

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

async function roomsNotMigrated(client: pg.PoolClient) {
  const exists = await client.query(`select to_regclass('public.rooms') as r`);
  if (!exists.rows[0].r) return { roomsNotMigrated: null as number | null, sample: [] as unknown[] };
  const r = await client.query(
    `select count(*)::int as n from rooms r
     where not exists (
       select 1 from groups g
       where g.tenant_id = r.tenant_id and g.legacy_room_id = r.id
     )`,
  );
  const sample = await client.query(
    `select r.tenant_id, r.id, r.name,
            exists (select 1 from groups g where g.tenant_id = r.tenant_id and g.id = r.id) as id_collision
     from rooms r
     where not exists (
       select 1 from groups g
       where g.tenant_id = r.tenant_id and g.legacy_room_id = r.id
     )
     order by r.created_at nulls last, r.id
     limit 10`,
  );
  return { roomsNotMigrated: r.rows[0].n as number, sample: sample.rows };
}

async function seqStats(client: pg.PoolClient) {
  const exists = await client.query(`select to_regclass('public.room_messages') as r`);
  if (!exists.rows[0].r) return { seqNonPositive: null as number | null };
  const r = await client.query(`select count(*)::int as n from room_messages where seq <= 0`);
  return { seqNonPositive: r.rows[0].n as number };
}

async function spotCheck(client: pg.PoolClient, limit = 3) {
  const groups = await client.query(
    `select tenant_id, id, name, kind, legacy_room_id from groups where legacy_room_id is not null order by created_at limit $1`,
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

/** Run ONLY the legacy data SQL file inside one transaction (never migrate()). */
async function applyDataMigration(client: pg.PoolClient) {
  if (!fs.existsSync(DATA_SQL)) {
    throw new Error(`missing data migration file: ${DATA_SQL}`);
  }
  const sql = fs.readFileSync(DATA_SQL, 'utf8');
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
  return path.basename(DATA_SQL);
}

const pool = new pg.Pool({ connectionString: url });

if (has('--apply')) {
  if (!has('--i-confirm-legacy-data-migrate')) {
    console.error(
      'Refusing --apply without --i-confirm-legacy-data-migrate.\n' +
        'Data migration is manual-only (not run by migrate.js / fly boot).\n' +
        'Example:\n' +
        '  npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url "$DATABASE_URL" --apply --i-confirm-legacy-data-migrate',
    );
    await pool.end();
    process.exit(2);
  }

  const client = await pool.connect();
  try {
    // Backup ON by default; pass --no-backup to skip.
    if (!has('--no-backup')) await backup(client);
    const before = await counts(client);
    console.log(JSON.stringify({ before }));
    console.log(JSON.stringify(await seqStats(client)));

    const appliedData = await applyDataMigration(client);
    console.log(JSON.stringify({ appliedData, migrateCalled: false }));

    const after = await counts(client);
    console.log(JSON.stringify({ after }));
    console.log(JSON.stringify(await roomsNotMigrated(client)));
    console.log(JSON.stringify({ spotCheck: await spotCheck(client) }, null, 2));
  } finally {
    client.release();
    await pool.end();
  }
  process.exit(0);
}

const client = await pool.connect();
try {
  if (has('--backup')) await backup(client);
  console.log(JSON.stringify({ before: await counts(client) }));
  console.log(JSON.stringify(await seqStats(client)));
  if (has('--spot-check')) {
    console.log(JSON.stringify(await roomsNotMigrated(client)));
    console.log(JSON.stringify({ spotCheck: await spotCheck(client) }, null, 2));
  }
} finally {
  client.release();
  await pool.end();
}
