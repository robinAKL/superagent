-- Backfill author_seat_id for migrated worker reply/report rows that were wrongly
-- attributed to the human assignee seat (legacy room.ts stores author = assignee_user_id).
-- Safe / idempotent: only rewrites rows whose current author seat is human (or missing)
-- when an unambiguous agent seat is resolved via room_tasks.employee_id.
-- Does not touch true human messages, system (NULL) rows without a task match, or
-- rows already pointing at an agent seat.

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
