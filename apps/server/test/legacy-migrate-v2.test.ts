/**
 * Legacy rooms → v2 groups: mapping helpers + PG assertions against data-migrations SQL.
 * Data SQL is applied manually (not via migrate.js).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll } from 'vitest';
import pg from 'pg';
import { migrate } from '../src/migrate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA_SQL = path.resolve(here, '../data-migrations/legacy_rooms_to_groups.sql');
const SCRIPT = path.resolve(here, '../scripts/legacy-rooms-migrate.ts');

/** Mirrors data-migration status map (pure; used by memory tests). */
export function mapRoomTaskState(status: string | null | undefined): string {
  switch ((status ?? '').toLowerCase()) {
    case 'running':
      return 'in_progress';
    case 'completed':
    case 'reported':
      return 'done';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'todo';
  }
}

export function mapRoomKind(directEmployeeId: string | null | undefined): 'direct' | 'project' {
  return directEmployeeId && directEmployeeId.trim() ? 'direct' : 'project';
}

export function isSystemAuthor(author: string | null | undefined): boolean {
  const a = (author ?? '').trim().toLowerCase();
  return !a || a === 'super-agent' || a === 'superagent' || a === 'system';
}

async function applyLegacyData(pool: pg.Pool) {
  const sql = fs.readFileSync(DATA_SQL, 'utf8');
  await pool.query('BEGIN');
  try {
    await pool.query(sql);
    await pool.query('COMMIT');
  } catch (e) {
    await pool.query('ROLLBACK');
    throw e;
  }
}

describe('legacy room → group mapping (memory)', () => {
  it('maps task statuses per migration doc', () => {
    expect(mapRoomTaskState('waiting')).toBe('todo');
    expect(mapRoomTaskState('assigned')).toBe('todo');
    expect(mapRoomTaskState('running')).toBe('in_progress');
    expect(mapRoomTaskState('completed')).toBe('done');
    expect(mapRoomTaskState('reported')).toBe('done');
    expect(mapRoomTaskState('cancelled')).toBe('cancelled');
    expect(mapRoomTaskState('weird')).toBe('todo');
  });

  it('maps room kind and system authors', () => {
    expect(mapRoomKind(null)).toBe('project');
    expect(mapRoomKind('')).toBe('project');
    expect(mapRoomKind('emp-1')).toBe('direct');
    expect(isSystemAuthor('super-agent')).toBe(true);
    expect(isSystemAuthor('alice')).toBe(false);
  });

  it('data migration file is outside auto-migrations dir; apply script does not call migrate()', () => {
    expect(fs.existsSync(DATA_SQL)).toBe(true);
    const auto = path.resolve(here, '../migrations/0044_v2_legacy_rooms_migrate.sql');
    expect(fs.existsSync(auto)).toBe(false);
    const ddl = path.resolve(here, '../migrations/0044_v2_legacy_seat_indexes.sql');
    expect(fs.existsSync(ddl)).toBe(true);
    const ddlBody = fs.readFileSync(ddl, 'utf8');
    expect(ddlBody).toMatch(/CREATE UNIQUE INDEX/i);
    expect(ddlBody).not.toMatch(/INSERT INTO groups/i);
    const script = fs.readFileSync(SCRIPT, 'utf8');
    expect(script).toMatch(/applyDataMigration/);
    expect(script).not.toMatch(/await migrate\(/);
    expect(script).toMatch(/Backup ON by default/);
    expect(script).toMatch(/roomsNotMigrated/);
  });
});

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

d('legacy rooms data migrate against PostgreSQL', () => {
  const pool = new pg.Pool({ connectionString: url });
  afterAll(() => pool.end());

  it('asserts mapping + edge rows: seq<=0, mentions→seats, task timestamps, id collision skip', async () => {
    await migrate(pool, undefined, () => undefined);

    const tenant = '11111111-2222-4333-8444-555555555555';
    const empA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const empB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const empC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const empD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const owner = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const historicAt = '2024-06-15T12:00:00.000Z';
    const completedAt = '2024-06-16T18:30:00.000Z';

    await pool.query('DELETE FROM groups WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM room_messages WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM room_tasks WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM room_members WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM rooms WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM employees WHERE id = ANY($1::uuid[])', [[empA, empB, empC, empD]]);

    await pool.query(
      `INSERT INTO employees (id, tenant_id, name, duty, owner_user_id, status)
       VALUES
         ($1::uuid, $5::uuid, 'AlphaBot', 'code', $6::uuid, 'active'),
         ($2::uuid, $5::uuid, 'BetaBot', 'review', $6::uuid, 'active'),
         ($3::uuid, $5::uuid, 'GammaBot', 'docs', $6::uuid, 'active'),
         ($4::uuid, $5::uuid, 'DeltaBot', 'ops', $6::uuid, 'active')
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, tenant_id = EXCLUDED.tenant_id`,
      [empA, empB, empC, empD, tenant, owner],
    );

    // Pre-existing v2 group with the same id as a legacy room → that room must be skipped.
    await pool.query(
      `INSERT INTO groups (
         tenant_id, id, kind, name, purpose, milestones, mode, visibility,
         knowledge_scope, created_by, created_at, updated_at
       ) VALUES (
         $1, 'room-legacy-collision', 'project', 'Already Exists', '', '[]'::jsonb,
         'open', 'private', '{}'::jsonb, 'preseed', now(), now()
       ) ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tenant],
    );

    await pool.query(
      `INSERT INTO rooms (tenant_id, id, name, purpose, employee_ids, member_user_ids, created_by, direct_employee_id)
       VALUES
         ($1, 'room-legacy-a', 'Alpha Project', 'seed', $2::jsonb, '["alice","bob"]'::jsonb, 'alice', null),
         ($1, 'room-legacy-b', 'Beta All Emps', 'seed', null, '["carol"]'::jsonb, 'carol', null),
         ($1, 'room-legacy-c', 'Gamma Direct', 'seed', $3::jsonb, '["dave"]'::jsonb, 'dave', $4),
         ($1, 'room-legacy-collision', 'Should Skip', 'seed', $2::jsonb, '["alice"]'::jsonb, 'alice', null)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tenant, JSON.stringify([empA, empB]), JSON.stringify([empC]), empC],
    );

    for (const [roomId, userId, status] of [
      ['room-legacy-a', 'alice', 'waiting'],
      ['room-legacy-b', 'carol', 'running'],
      ['room-legacy-c', 'dave', 'completed'],
    ] as const) {
      await pool.query(
        `INSERT INTO room_members (tenant_id, room_id, user_id) VALUES ($1,$2,$3)
         ON CONFLICT (tenant_id, room_id, user_id) DO NOTHING`,
        [tenant, roomId, userId],
      );
      await pool.query(
        `INSERT INTO room_messages (id, seq, tenant_id, room_id, author, body, client_message_id, mentions, task_ids, kind, attachments, sent_at)
         VALUES
           ($1||'-m1', 1, $2, $1, $3, 'hello from human', $1||'-cm1', '[]'::jsonb, '[]'::jsonb, 'message', '[]'::jsonb, $4::timestamptz),
           ($1||'-m2', 2, $2, $1, 'super-agent', 'system note', $1||'-cm2', '[]'::jsonb, '[]'::jsonb, 'status', '[]'::jsonb, $4::timestamptz)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [roomId, tenant, userId, historicAt],
      );
      const emp = roomId === 'room-legacy-a' ? empA : roomId === 'room-legacy-b' ? empB : empC;
      const ctx =
        status === 'completed'
          ? JSON.stringify({ doneWhen: 'done', completedAt })
          : JSON.stringify({ doneWhen: 'done' });
      await pool.query(
        `INSERT INTO room_tasks (id, tenant_id, room_id, message_id, assignee_user_id, employee_id, title, status, waiting_reason, context)
         VALUES ($1||'-t1', $2, $1, $1||'-m1', $3, $4, 'Seed task', $5, null, $6::jsonb)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [roomId, tenant, userId, emp, status, ctx],
      );
    }

    // Edge: seq<=0 message + mentions with employee id and a display name
    await pool.query(
      `INSERT INTO room_messages (id, seq, tenant_id, room_id, author, body, client_message_id, mentions, task_ids, kind, attachments, sent_at)
       VALUES
         ('room-legacy-a-m-neg', 0, $1, 'room-legacy-a', 'alice', 'zero seq', 'room-legacy-a-cm-neg',
          $2::jsonb, '[]'::jsonb, 'message', '[]'::jsonb, $3::timestamptz),
         ('room-legacy-a-m-neg2', -3, $1, 'room-legacy-a', 'alice', 'neg seq', 'room-legacy-a-cm-neg2',
          '["AlphaBot","nobody-unknown"]'::jsonb, '[]'::jsonb, 'message', '[]'::jsonb, $3::timestamptz),
         -- Worker reply/report: author is assignee OID (room.ts), not employee_id
         ('room-legacy-a-m-reply', 3, $1, 'room-legacy-a', 'alice', 'Agent is processing', 'room-legacy-a-cm-reply',
          '[]'::jsonb, '["room-legacy-a-t1"]'::jsonb, 'reply', '[]'::jsonb, $3::timestamptz),
         ('room-legacy-a-m-report', 4, $1, 'room-legacy-a', 'alice', 'Done with evidence', 'room-legacy-a-cm-report',
          '[]'::jsonb, '["room-legacy-a-t1"]'::jsonb, 'report', '[]'::jsonb, $3::timestamptz)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [tenant, JSON.stringify([empA]), historicAt],
    );

    const beforeGroups = await pool.query(
      `SELECT count(*)::int AS n FROM groups WHERE tenant_id=$1 AND legacy_room_id IS NOT NULL`,
      [tenant],
    );
    expect(beforeGroups.rows[0].n).toBe(0);

    await applyLegacyData(pool);

    const after = await pool.query(
      `SELECT id, name, kind, legacy_room_id FROM groups WHERE tenant_id=$1 AND legacy_room_id IS NOT NULL ORDER BY id`,
      [tenant],
    );
    expect(after.rows).toHaveLength(3);
    expect(after.rows.find((r) => r.id === 'room-legacy-c')?.kind).toBe('direct');
    expect(after.rows.find((r) => r.id === 'room-legacy-a')?.kind).toBe('project');
    expect(after.rows.find((r) => r.id === 'room-legacy-collision')).toBeUndefined();

    const skipped = await pool.query(
      `SELECT count(*)::int AS n FROM rooms r
       WHERE r.tenant_id=$1 AND NOT EXISTS (
         SELECT 1 FROM groups g WHERE g.tenant_id=r.tenant_id AND g.legacy_room_id=r.id
       )`,
      [tenant],
    );
    expect(skipped.rows[0].n).toBe(1);

    // collision group must stay without legacy_room_id
    const collision = await pool.query(
      `SELECT legacy_room_id, name FROM groups WHERE tenant_id=$1 AND id='room-legacy-collision'`,
      [tenant],
    );
    expect(collision.rows[0].legacy_room_id).toBeNull();
    expect(collision.rows[0].name).toBe('Already Exists');

    // NULL employee_ids → all 4 tenant employees as agent seats
    const allEmpSeats = await pool.query(
      `SELECT legacy_employee_id FROM group_seats
       WHERE tenant_id=$1 AND group_id='room-legacy-b' AND kind='agent' AND removed_at IS NULL
       ORDER BY legacy_employee_id`,
      [tenant],
    );
    expect(allEmpSeats.rows.map((r) => r.legacy_employee_id).sort()).toEqual(
      [empA, empB, empC, empD].sort(),
    );

    // status map via real SQL
    const states = await pool.query(
      `SELECT id, state, created_at, updated_at FROM group_tasks WHERE tenant_id=$1 ORDER BY id`,
      [tenant],
    );
    expect(states.rows.find((r) => r.id === 'room-legacy-a-t1')?.state).toBe('todo');
    expect(states.rows.find((r) => r.id === 'room-legacy-b-t1')?.state).toBe('in_progress');
    expect(states.rows.find((r) => r.id === 'room-legacy-c-t1')?.state).toBe('done');

    // timestamps from room_tasks (backfilled from message.sent_at / context.completedAt), not now()
    const aTask = states.rows.find((r) => r.id === 'room-legacy-a-t1')!;
    expect(new Date(aTask.created_at).toISOString()).toBe(historicAt);
    const cTask = states.rows.find((r) => r.id === 'room-legacy-c-t1')!;
    expect(new Date(cTask.updated_at).toISOString()).toBe(completedAt);

    // seq<=0 remapped to positive unique seqs
    const seqs = await pool.query(
      `SELECT seq, client_message_id, mentions FROM group_messages
       WHERE tenant_id=$1 AND group_id='room-legacy-a' ORDER BY seq`,
      [tenant],
    );
    expect(seqs.rows.every((r) => Number(r.seq) > 0)).toBe(true);
    const neg = seqs.rows.find((r) => r.client_message_id === 'room-legacy-a-cm-neg');
    const neg2 = seqs.rows.find((r) => r.client_message_id === 'room-legacy-a-cm-neg2');
    expect(neg).toBeTruthy();
    expect(neg2).toBeTruthy();
    expect(Number(neg!.seq)).toBeGreaterThan(2);
    expect(Number(neg2!.seq)).toBeGreaterThan(2);
    expect(Number(neg!.seq)).not.toBe(Number(neg2!.seq));

    // mentions mapped to seat ids; unknown name dropped
    const agentSeat = await pool.query(
      `SELECT id FROM group_seats WHERE tenant_id=$1 AND group_id='room-legacy-a'
         AND legacy_employee_id=$2 AND removed_at IS NULL`,
      [tenant, empA],
    );
    const seatId = agentSeat.rows[0].id as string;
    expect(neg!.mentions).toEqual([seatId]);
    expect(neg2!.mentions).toEqual([seatId]); // AlphaBot name → same seat; nobody-unknown dropped

    // Worker reply/report authored as assignee OID → agent seat (not human)
    const replyAuthors = await pool.query(
      `SELECT gm.client_message_id, s.kind, s.legacy_employee_id
         FROM group_messages gm
         JOIN group_seats s ON s.tenant_id=gm.tenant_id AND s.group_id=gm.group_id AND s.id=gm.author_seat_id
        WHERE gm.tenant_id=$1 AND gm.group_id='room-legacy-a'
          AND gm.client_message_id IN ('room-legacy-a-cm-reply','room-legacy-a-cm-report')
        ORDER BY gm.client_message_id`,
      [tenant],
    );
    expect(replyAuthors.rows).toHaveLength(2);
    for (const row of replyAuthors.rows) {
      expect(row.kind).toBe('agent');
      expect(row.legacy_employee_id).toBe(empA);
    }
    // Plain human message still maps to human seat
    const humanMsg = await pool.query(
      `SELECT s.kind FROM group_messages gm
         JOIN group_seats s ON s.tenant_id=gm.tenant_id AND s.group_id=gm.group_id AND s.id=gm.author_seat_id
        WHERE gm.tenant_id=$1 AND gm.client_message_id='room-legacy-a-cm1'`,
      [tenant],
    );
    expect(humanMsg.rows[0].kind).toBe('human');

    // Backfill rewrites a wrongly-human reply without touching the human chat message
    await pool.query(
      `UPDATE group_messages SET author_seat_id=(
         SELECT id FROM group_seats WHERE tenant_id=$1 AND group_id='room-legacy-a' AND kind='human' AND user_id='alice' AND removed_at IS NULL LIMIT 1
       ) WHERE tenant_id=$1 AND client_message_id='room-legacy-a-cm-reply'`,
      [tenant],
    );
    const backfillSql = fs.readFileSync(
      path.resolve(here, '../data-migrations/backfill_group_message_authors.sql'),
      'utf8',
    );
    await pool.query(backfillSql);
    const afterBackfill = await pool.query(
      `SELECT s.kind, s.legacy_employee_id FROM group_messages gm
         JOIN group_seats s ON s.tenant_id=gm.tenant_id AND s.group_id=gm.group_id AND s.id=gm.author_seat_id
        WHERE gm.tenant_id=$1 AND gm.client_message_id='room-legacy-a-cm-reply'`,
      [tenant],
    );
    expect(afterBackfill.rows[0].kind).toBe('agent');
    expect(afterBackfill.rows[0].legacy_employee_id).toBe(empA);
    expect(humanMsg.rows[0].kind).toBe('human');

    // super-agent → NULL author_seat_id
    for (const roomId of ['room-legacy-a', 'room-legacy-b', 'room-legacy-c']) {
      const msgs = await pool.query(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE author_seat_id IS NULL)::int AS sys
         FROM group_messages WHERE tenant_id=$1 AND group_id=$2`,
        [tenant, roomId],
      );
      if (roomId === 'room-legacy-a') {
        expect(msgs.rows[0].n).toBe(6);
        expect(msgs.rows[0].sys).toBe(1);
      } else {
        expect(msgs.rows[0].n).toBe(2);
        expect(msgs.rows[0].sys).toBe(1);
      }
      expect(
        (
          await pool.query(
            `SELECT role FROM group_seats WHERE tenant_id=$1 AND group_id=$2 AND kind='human' AND user_id=(SELECT created_by FROM rooms WHERE tenant_id=$1 AND id=$2)`,
            [tenant, roomId],
          )
        ).rows[0].role,
      ).toBe('manager');
    }

    const seatCount = await pool.query(`SELECT count(*)::int AS n FROM group_seats WHERE tenant_id=$1`, [tenant]);
    const msgCount = await pool.query(`SELECT count(*)::int AS n FROM group_messages WHERE tenant_id=$1`, [tenant]);
    const taskCount = await pool.query(`SELECT count(*)::int AS n FROM group_tasks WHERE tenant_id=$1`, [tenant]);
    const groupCount = await pool.query(
      `SELECT count(*)::int AS n FROM groups WHERE tenant_id=$1 AND legacy_room_id IS NOT NULL`,
      [tenant],
    );

    // Second run → zero new rows
    await applyLegacyData(pool);
    expect((await pool.query(`SELECT count(*)::int AS n FROM group_seats WHERE tenant_id=$1`, [tenant])).rows[0].n).toBe(
      seatCount.rows[0].n,
    );
    expect((await pool.query(`SELECT count(*)::int AS n FROM group_messages WHERE tenant_id=$1`, [tenant])).rows[0].n).toBe(
      msgCount.rows[0].n,
    );
    expect((await pool.query(`SELECT count(*)::int AS n FROM group_tasks WHERE tenant_id=$1`, [tenant])).rows[0].n).toBe(
      taskCount.rows[0].n,
    );
    expect(
      (await pool.query(`SELECT count(*)::int AS n FROM groups WHERE tenant_id=$1 AND legacy_room_id IS NOT NULL`, [tenant]))
        .rows[0].n,
    ).toBe(groupCount.rows[0].n);

    const comment = await pool.query(`SELECT obj_description('llm_budget'::regclass) AS c`);
    expect(String(comment.rows[0].c || '')).toMatch(/DEPRECATED/i);
  });
});
