/**
 * Load a Fly-exported legacy_tables.json into the current DATABASE_URL.
 * Expects schema already migrated (rooms tables exist). Does not create groups.
 */
import fs from 'node:fs';
import pg from 'pg';

const url = process.env.DATABASE_URL;
const file = process.argv[2];
if (!url || !file) {
  console.error('Usage: DATABASE_URL=… node load-legacy-json-dump.mjs path/to/legacy_tables.json');
  process.exit(2);
}

const dump = JSON.parse(fs.readFileSync(file, 'utf8'));
const pool = new pg.Pool({ connectionString: url });
const client = await pool.connect();

function quoteIdent(name) {
  return '"' + String(name).replaceAll('"', '""') + '"';
}

try {
  await client.query('BEGIN');
  // Clear destination (dry-run DB only)
  for (const t of ['room_tasks', 'room_messages', 'room_members', 'rooms', 'employees']) {
    await client.query(`TRUNCATE ${t} CASCADE`);
  }

  for (const [table, rows] of Object.entries(dump.tables || {})) {
    if (!rows || !rows.length) {
      console.log(`skip ${table}: empty`);
      continue;
    }
    const cols = Object.keys(rows[0]);
    const colList = cols.map(quoteIdent).join(',');
    let n = 0;
    for (const row of rows) {
      const vals = cols.map((c) => row[c]);
      const params = cols.map((_, i) => `$${i + 1}`).join(',');
      // jsonb/array fields may arrive as objects — pg will serialize; stringify plain objects for json columns
      const coerced = vals.map((v) => (v !== null && typeof v === 'object' && !(v instanceof Date) && !Buffer.isBuffer(v) ? JSON.stringify(v) : v));
      await client.query(`INSERT INTO ${quoteIdent(table)} (${colList}) VALUES (${params}) ON CONFLICT DO NOTHING`, coerced);
      n += 1;
    }
    console.log(`loaded ${table}: ${n}`);
  }
  await client.query('COMMIT');
  const before = {};
  for (const t of ['rooms', 'room_members', 'room_messages', 'room_tasks', 'employees', 'groups', 'group_seats', 'group_messages', 'group_tasks']) {
    before[t] = (await client.query(`select count(*)::int as n from ${t}`)).rows[0].n;
  }
  before.groups_from_legacy = (await client.query(`select count(*)::int as n from groups where legacy_room_id is not null`)).rows[0].n;
  console.log(JSON.stringify({ before }));
} catch (e) {
  await client.query('ROLLBACK');
  console.error(e);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
