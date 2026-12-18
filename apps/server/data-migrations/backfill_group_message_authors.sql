-- Backfill author_seat_id for migrated worker reply/report rows.
--
-- Phase A: when an unambiguous live agent seat exists via room_tasks.employee_id,
--          re-point wrongly-human (or null) authors to that seat.
-- Phase B: when the employee is known in org / another group but has no seat HERE,
--          create a historical agent seat with removed_at set (no access), then attribute.
-- Idempotent. Does not revive removed seats into the live roster.

-- ---------------------------------------------------------------------------
-- A) Re-attribute when a live agent seat already exists in the group
-- ---------------------------------------------------------------------------
UPDATE group_messages gm
SET author_seat_id = agent.id
FROM room_messages rm
JOIN room_tasks t
  ON t.tenant_id = rm.tenant_id
 AND t.room_id = rm.room_id
 AND t.id = rm.task_ids->>0
 AND t.assignee_user_id = rm.author
JOIN group_seats agent
  ON agent.tenant_id = t.tenant_id
 AND agent.group_id = t.room_id
 AND agent.removed_at IS NULL
 AND agent.kind = 'agent'
 AND agent.legacy_employee_id = t.employee_id
WHERE gm.tenant_id = rm.tenant_id
  AND gm.group_id = rm.room_id
  AND gm.id = rm.id
  AND lower(coalesce(rm.kind, '')) IN ('reply', 'report')
  AND (
    gm.author_seat_id IS NULL
    OR EXISTS (
      SELECT 1 FROM group_seats cur
      WHERE cur.tenant_id = gm.tenant_id
        AND cur.group_id = gm.group_id
        AND cur.id = gm.author_seat_id
        AND cur.kind = 'human'
    )
  )
  AND gm.author_seat_id IS DISTINCT FROM agent.id;

-- ---------------------------------------------------------------------------
-- B1) Insert historical (removed) agent seats for missing task employees
-- ---------------------------------------------------------------------------
INSERT INTO group_seats (
  tenant_id, group_id, id, kind, owner_user_id, adapter, display_name, role,
  wake_rules, legacy_employee_id, removed_at, created_at
)
SELECT DISTINCT
  t.tenant_id,
  t.room_id,
  'seat_a_' || substr(md5(t.tenant_id || ':' || t.room_id || ':hist:' || t.employee_id), 1, 20),
  'agent',
  coalesce(
    (SELECT s.owner_user_id FROM group_seats s
      WHERE s.tenant_id = t.tenant_id AND s.legacy_employee_id = t.employee_id
        AND s.kind = 'agent' AND nullif(btrim(s.owner_user_id), '') IS NOT NULL
      ORDER BY (s.removed_at IS NULL) DESC, s.created_at
      LIMIT 1),
    'unknown'
  ),
  coalesce(
    (SELECT s.adapter FROM group_seats s
      WHERE s.tenant_id = t.tenant_id AND s.legacy_employee_id = t.employee_id AND s.kind = 'agent'
      ORDER BY (s.removed_at IS NULL) DESC, s.created_at
      LIMIT 1),
    'codex'
  ),
  coalesce(
    nullif(btrim((
      SELECT s.display_name FROM group_seats s
      WHERE s.tenant_id = t.tenant_id AND s.legacy_employee_id = t.employee_id AND s.kind = 'agent'
        AND s.display_name IS NOT NULL AND s.display_name <> s.legacy_employee_id
        AND s.display_name NOT LIKE 'emp-%'
      ORDER BY (s.removed_at IS NULL) DESC, s.created_at
      LIMIT 1
    )), ''),
    nullif(btrim((
      SELECT e.value->>'name'
      FROM knowledge_tenants kt
      CROSS JOIN LATERAL jsonb_each(kt.doc->'organization'->'employees') e
      WHERE kt.tenant_id::text = t.tenant_id AND e.value->>'employeeId' = t.employee_id
      LIMIT 1
    )), ''),
    t.employee_id
  ),
  'member',
  '{}'::jsonb,
  t.employee_id,
  now(),
  now()
FROM room_messages rm
JOIN room_tasks t
  ON t.tenant_id = rm.tenant_id
 AND t.room_id = rm.room_id
 AND t.id = rm.task_ids->>0
 AND t.assignee_user_id = rm.author
JOIN group_messages gm
  ON gm.tenant_id = rm.tenant_id AND gm.group_id = rm.room_id AND gm.id = rm.id
LEFT JOIN group_seats live
  ON live.tenant_id = t.tenant_id AND live.group_id = t.room_id
 AND live.kind = 'agent' AND live.legacy_employee_id = t.employee_id
 AND live.removed_at IS NULL
WHERE lower(coalesce(rm.kind, '')) IN ('reply', 'report')
  AND rm.author <> 'super-agent'
  AND nullif(btrim(t.employee_id), '') IS NOT NULL
  AND live.id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM group_seats any_seat
    WHERE any_seat.tenant_id = t.tenant_id AND any_seat.group_id = t.room_id
      AND any_seat.legacy_employee_id = t.employee_id AND any_seat.kind = 'agent'
  );

-- ---------------------------------------------------------------------------
-- B2) Attribute to historical (or any) agent seat for the employee in this group
-- ---------------------------------------------------------------------------
UPDATE group_messages gm
SET author_seat_id = agent.id
FROM room_messages rm
JOIN room_tasks t
  ON t.tenant_id = rm.tenant_id
 AND t.room_id = rm.room_id
 AND t.id = rm.task_ids->>0
 AND t.assignee_user_id = rm.author
JOIN group_seats agent
  ON agent.tenant_id = t.tenant_id
 AND agent.group_id = t.room_id
 AND agent.kind = 'agent'
 AND agent.legacy_employee_id = t.employee_id
WHERE gm.tenant_id = rm.tenant_id
  AND gm.group_id = rm.room_id
  AND gm.id = rm.id
  AND lower(coalesce(rm.kind, '')) IN ('reply', 'report')
  AND (
    gm.author_seat_id IS NULL
    OR EXISTS (
      SELECT 1 FROM group_seats cur
      WHERE cur.tenant_id = gm.tenant_id
        AND cur.group_id = gm.group_id
        AND cur.id = gm.author_seat_id
        AND cur.kind = 'human'
    )
  )
  AND gm.author_seat_id IS DISTINCT FROM agent.id;
