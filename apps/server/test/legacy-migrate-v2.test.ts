/**
 * Legacy rooms → v2 groups migration (0044): mapping helpers + PG dry-run when DATABASE_URL is set.
 */
import { describe, it, expect, afterAll } from 'vitest';
import pg from 'pg';
import { migrate } from '../src/migrate.js';

/** Mirrors 0044 status map (pure; used by memory tests). */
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
});

const url = process.env.DATABASE_URL;
const d = url ? describe : describe.skip;

d('legacy rooms migrate against PostgreSQL', () => {
  const pool = new pg.Pool({ connectionString: url });
  afterAll(() => pool.end());

  it('seeds 3 rooms, migrates idempotently, and preserves seat/message/task counts', async () => {
    await migrate(pool, undefined, () => undefined);

    const tenant = '11111111-2222-4333-8444-555555555555';
    const empA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const empB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const empC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const owner = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

    await pool.query('DELETE FROM groups WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM room_messages WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM room_tasks WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM room_members WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM rooms WHERE tenant_id = $1', [tenant]);
    await pool.query('DELETE FROM employees WHERE id = ANY($1::uuid[])', [[empA, empB, empC]]);

    await pool.query(
      `INSERT INTO employees (id, tenant_id, name, duty, owner_user_id, status)
       VALUES
         ($1::uuid, $4::uuid, 'AlphaBot', 'code', $5::uuid, 'active'),
         ($2::uuid, $4::uuid, 'BetaBot', 'review', $5::uuid, 'active'),
         ($3::uuid, $4::uuid, 'GammaBot', 'docs', $5::uuid, 'active')
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, tenant_id = EXCLUDED.tenant_id`,
      [empA, empB, empC, tenant, owner],
    );

    const empCount = await pool.query(`SELECT count(*)::int AS n FROM employees WHERE id::text = ANY($1)`, [[empA, empB, empC]]);
    expect(empCount.rows[0].n).toBe(3);

    const rooms = [
      { id: 'room-legacy-a', name: 'Alpha Project', employees: JSON.stringify([empA, empB]), members: JSON.stringify(['alice', 'bob']), createdBy: 'alice' },
      { id: 'room-legacy-b', name: 'Beta Topic', employees: JSON.stringify([empB]), members: JSON.stringify(['carol']), createdBy: 'carol' },
      { id: 'room-legacy-c', name: 'Gamma Direct', employees: JSON.stringify([empC]), members: JSON.stringify(['dave']), createdBy: 'dave', direct: empC },
    ];

    for (const r of rooms) {
      await pool.query(
        `INSERT INTO rooms (tenant_id, id, name, purpose, employee_ids, member_user_ids, created_by, direct_employee_id)
         VALUES ($1,$2,$3,'legacy seed',$4::jsonb,$5::jsonb,$6,$7)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [tenant, r.id, r.name, r.employees, r.members, r.createdBy, (r as { direct?: string }).direct ?? null],
      );
      await pool.query(
        `INSERT INTO room_members (tenant_id, room_id, user_id) VALUES ($1,$2,$3)
         ON CONFLICT (tenant_id, room_id, user_id) DO NOTHING`,
        [tenant, r.id, r.createdBy],
      );
      await pool.query(
        `INSERT INTO room_messages (id, seq, tenant_id, room_id, author, body, client_message_id, mentions, task_ids, kind, attachments)
         VALUES
           ($1||'-m1', 1, $2, $1, $3, 'hello from human', $1||'-cm1', '[]'::jsonb, '[]'::jsonb, 'message', '[]'::jsonb),
           ($1||'-m2', 2, $2, $1, 'super-agent', 'system note', $1||'-cm2', '[]'::jsonb, '[]'::jsonb, 'status', '[]'::jsonb)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [r.id, tenant, r.createdBy],
      );
      const emp = JSON.parse(r.employees)[0];
      await pool.query(
        `INSERT INTO room_tasks (id, tenant_id, room_id, message_id, assignee_user_id, employee_id, title, status, waiting_reason, context)
         VALUES ($1||'-t1', $2, $1, $1||'-m1', $3, $4, 'Seed task', 'waiting', null, '{"doneWhen":"done"}'::jsonb)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [r.id, tenant, r.createdBy, emp],
      );
    }

    const beforeGroups = await pool.query(`SELECT count(*)::int AS n FROM groups WHERE tenant_id=$1 AND legacy_room_id IS NOT NULL`, [tenant]);
    expect(beforeGroups.rows[0].n).toBe(0);

    // Re-run migrate so 0044 applies (or re-apply SQL body if already recorded — force by deleting schema_migrations row for 0044 then migrate)
    await pool.query(`DELETE FROM schema_migrations WHERE name = '0044_v2_legacy_rooms_migrate.sql'`);
    const applied = await migrate(pool, undefined, () => undefined);
    expect(applied).toContain('0044_v2_legacy_rooms_migrate.sql');

    const after = await pool.query(`SELECT id, name, kind, legacy_room_id FROM groups WHERE tenant_id=$1 AND legacy_room_id IS NOT NULL ORDER BY id`, [tenant]);
    expect(after.rows).toHaveLength(3);
    expect(after.rows.find((r) => r.id === 'room-legacy-c')?.kind).toBe('direct');

    for (const r of rooms) {
      const seats = await pool.query(
        `SELECT kind, role, user_id, legacy_employee_id FROM group_seats WHERE tenant_id=$1 AND group_id=$2 AND removed_at IS NULL`,
        [tenant, r.id],
      );
      expect(seats.rows.some((s) => s.kind === 'human' && s.user_id === r.createdBy && s.role === 'manager')).toBe(true);
      expect(seats.rows.some((s) => s.kind === 'agent')).toBe(true);

      const msgs = await pool.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE author_seat_id IS NULL)::int AS sys FROM group_messages WHERE tenant_id=$1 AND group_id=$2`, [tenant, r.id]);
      expect(msgs.rows[0].n).toBe(2);
      expect(msgs.rows[0].sys).toBe(1);

      const tasks = await pool.query(`SELECT state, done_when FROM group_tasks WHERE tenant_id=$1 AND group_id=$2`, [tenant, r.id]);
      expect(tasks.rows).toHaveLength(1);
      expect(tasks.rows[0].state).toBe('todo');
      expect(tasks.rows[0].done_when).toBe('done');
    }

    // Idempotent: delete migration marker and re-apply → same counts
    const seatCount = await pool.query(`SELECT count(*)::int AS n FROM group_seats WHERE tenant_id=$1`, [tenant]);
    const msgCount = await pool.query(`SELECT count(*)::int AS n FROM group_messages WHERE tenant_id=$1`, [tenant]);
    const taskCount = await pool.query(`SELECT count(*)::int AS n FROM group_tasks WHERE tenant_id=$1`, [tenant]);
    await pool.query(`DELETE FROM schema_migrations WHERE name = '0044_v2_legacy_rooms_migrate.sql'`);
    await migrate(pool, undefined, () => undefined);
    expect((await pool.query(`SELECT count(*)::int AS n FROM group_seats WHERE tenant_id=$1`, [tenant])).rows[0].n).toBe(seatCount.rows[0].n);
    expect((await pool.query(`SELECT count(*)::int AS n FROM group_messages WHERE tenant_id=$1`, [tenant])).rows[0].n).toBe(msgCount.rows[0].n);
    expect((await pool.query(`SELECT count(*)::int AS n FROM group_tasks WHERE tenant_id=$1`, [tenant])).rows[0].n).toBe(taskCount.rows[0].n);

    const comment = await pool.query(`SELECT obj_description('llm_budget'::regclass) AS c`);
    expect(String(comment.rows[0].c || '')).toMatch(/DEPRECATED/i);
  });
});
