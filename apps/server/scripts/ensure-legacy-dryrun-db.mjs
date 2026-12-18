/**
 * Prepare a clean :5433 DB for legacy→groups dry-run.
 *
 * Steps:
 *  1) DROP/CREATE sa_v2_legacy_dryrun
 *  2) run auto-migrations (DDL only; data-migrations/ is never applied here)
 *  3) optionally --seed-synthetic: insert legacy rooms/messages/tasks only (groups_from_legacy stays 0)
 *  4) print BEFORE counts (no data migration applied)
 *
 * For a real-data dry-run, restore a pg_dump into this DB instead of --seed-synthetic, then:
 *   npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url … --backup --apply --i-confirm-legacy-data-migrate
 */
import pg from 'pg';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const adminUrl = process.env.PG_ADMIN_URL || 'postgres://postgres@localhost:5433/postgres';
const name = process.env.LEGACY_DRYRUN_DB || 'sa_v2_legacy_dryrun';
const seed = process.argv.includes('--seed-synthetic');
const here = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(here, '..');

const admin = new pg.Client({ connectionString: adminUrl });
await admin.connect();
await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]);
await admin.query(`DROP DATABASE IF EXISTS ${name}`);
await admin.query(`CREATE DATABASE ${name}`);
console.log('created', name);
await admin.end();

const dbUrl = adminUrl.replace(/\/[^/]+$/, `/${name}`);
const migrate = spawnSync(
  process.execPath,
  ['--import', 'tsx', path.join(serverRoot, 'src/migrate.ts')],
  { env: { ...process.env, DATABASE_URL: dbUrl }, cwd: serverRoot, encoding: 'utf8' },
);
if (migrate.status !== 0) {
  // fallback: npx tsx
  const m2 = spawnSync('npx', ['tsx', 'src/migrate.ts'], {
    env: { ...process.env, DATABASE_URL: dbUrl },
    cwd: serverRoot,
    encoding: 'utf8',
    shell: true,
  });
  if (m2.status !== 0) {
    console.error(migrate.stderr || migrate.stdout || m2.stderr || m2.stdout);
    process.exit(m2.status || migrate.status || 1);
  }
  console.log(m2.stdout.trim());
} else {
  console.log(migrate.stdout.trim());
}

const client = new pg.Client({ connectionString: dbUrl });
await client.connect();

if (seed) {
  const tenant = '11111111-2222-4333-8444-555555555555';
  const empA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const empB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const empC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const owner = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  await client.query(
    `INSERT INTO employees (id, tenant_id, name, duty, owner_user_id, status) VALUES
      ($1::uuid, $4::uuid, 'AlphaBot', 'code', $5::uuid, 'active'),
      ($2::uuid, $4::uuid, 'BetaBot', 'review', $5::uuid, 'active'),
      ($3::uuid, $4::uuid, 'GammaBot', 'docs', $5::uuid, 'active')
     ON CONFLICT (id) DO NOTHING`,
    [empA, empB, empC, tenant, owner],
  );
  // Pre-seed a v2 group that collides with a legacy room id → that room must be skipped.
  await client.query(
    `INSERT INTO groups (
       tenant_id, id, kind, name, purpose, milestones, mode, visibility,
       knowledge_scope, created_by, created_at, updated_at
     ) VALUES (
       $1, 'room-legacy-collision', 'project', 'Already Exists', '', '[]'::jsonb,
       'open', 'private', '{}'::jsonb, 'preseed', now(), now()
     )`,
    [tenant],
  );

  const historicAt = '2024-06-15T12:00:00.000Z';
  const rooms = [
    { id: 'room-legacy-a', name: 'Alpha Project', employees: JSON.stringify([empA, empB]), members: JSON.stringify(['alice', 'bob']), createdBy: 'alice' },
    { id: 'room-legacy-b', name: 'Beta Topic', employees: JSON.stringify([empB]), members: JSON.stringify(['carol']), createdBy: 'carol' },
    { id: 'room-legacy-c', name: 'Gamma Direct', employees: JSON.stringify([empC]), members: JSON.stringify(['dave']), createdBy: 'dave', direct: empC },
    { id: 'room-legacy-collision', name: 'Should Skip', employees: JSON.stringify([empA]), members: JSON.stringify(['alice']), createdBy: 'alice' },
  ];
  for (const r of rooms) {
    await client.query(
      `INSERT INTO rooms (tenant_id, id, name, purpose, employee_ids, member_user_ids, created_by, direct_employee_id)
       VALUES ($1,$2,$3,'legacy seed',$4::jsonb,$5::jsonb,$6,$7)`,
      [tenant, r.id, r.name, r.employees, r.members, r.createdBy, r.direct ?? null],
    );
    await client.query(`INSERT INTO room_members (tenant_id, room_id, user_id) VALUES ($1,$2,$3)`, [tenant, r.id, r.createdBy]);
    await client.query(
      `INSERT INTO room_messages (id, seq, tenant_id, room_id, author, body, client_message_id, mentions, task_ids, kind, attachments, sent_at)
       VALUES
         ($1||'-m1', 1, $2, $1, $3, 'hello from human', $1||'-cm1', '[]'::jsonb, '[]'::jsonb, 'message', '[]'::jsonb, $4::timestamptz),
         ($1||'-m2', 2, $2, $1, 'super-agent', 'system note', $1||'-cm2', '[]'::jsonb, '[]'::jsonb, 'status', '[]'::jsonb, $4::timestamptz)`,
      [r.id, tenant, r.createdBy, historicAt],
    );
    const emp = JSON.parse(r.employees)[0];
    await client.query(
      `INSERT INTO room_tasks (id, tenant_id, room_id, message_id, assignee_user_id, employee_id, title, status, waiting_reason, context)
       VALUES ($1||'-t1', $2, $1, $1||'-m1', $3, $4, 'Seed task', 'waiting', null, '{"doneWhen":"done"}'::jsonb)`,
      [r.id, tenant, r.createdBy, emp],
    );
  }

  // Edge rows on Alpha: seq<=0 + mentions with employee id and a display name
  await client.query(
    `INSERT INTO room_messages (id, seq, tenant_id, room_id, author, body, client_message_id, mentions, task_ids, kind, attachments, sent_at)
     VALUES
       ('room-legacy-a-m-neg', 0, $1, 'room-legacy-a', 'alice', 'zero seq', 'room-legacy-a-cm-neg',
        $2::jsonb, '[]'::jsonb, 'message', '[]'::jsonb, $3::timestamptz),
       ('room-legacy-a-m-neg2', -3, $1, 'room-legacy-a', 'alice', 'neg seq', 'room-legacy-a-cm-neg2',
        '["AlphaBot","nobody-unknown"]'::jsonb, '[]'::jsonb, 'message', '[]'::jsonb, $3::timestamptz)`,
    [tenant, JSON.stringify([empA]), historicAt],
  );
  console.log('seeded synthetic legacy rooms + edge rows (no groups_from_legacy yet)');
}

const tables = ['rooms', 'room_members', 'room_messages', 'room_tasks', 'employees', 'groups', 'group_seats', 'group_messages', 'group_tasks'];
const before = {};
for (const t of tables) {
  const exists = await client.query('select to_regclass($1) as r', [`public.${t}`]);
  before[t] = exists.rows[0].r ? (await client.query(`select count(*)::int as n from ${t}`)).rows[0].n : null;
}
before.groups_from_legacy = (await client.query(`select count(*)::int as n from groups where legacy_room_id is not null`)).rows[0].n;
console.log(JSON.stringify({ before }));
await client.end();
console.log('DATABASE_URL=' + dbUrl);
