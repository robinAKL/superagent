-- MANUAL data migration (refactor plan §4–§5): copy legacy command-room rows into v2 groups.
-- NOT applied by migrate.js / fly boot. Run only via:
--   npx tsx apps/server/scripts/legacy-rooms-migrate.ts --url … --apply --i-confirm-legacy-data-migrate
-- Idempotent: safe to re-run. Does not DROP legacy tables.
-- Caller wraps this file in a single transaction and takes a backup by default.

-- ---------------------------------------------------------------------------
-- 0) Ensure room_tasks has timestamp columns, then backfill history onto them
--    (legacy schema has neither created_at nor updated_at; history lives on
--    the linked room_messages.sent_at and context.completedAt).
-- ---------------------------------------------------------------------------
ALTER TABLE room_tasks ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE room_tasks ADD COLUMN IF NOT EXISTS updated_at timestamptz;

UPDATE room_tasks t SET
  created_at = coalesce(
    t.created_at,
    (SELECT m.sent_at FROM room_messages m
      WHERE m.tenant_id = t.tenant_id AND m.id = t.message_id),
    now()
  ),
  updated_at = coalesce(
    t.updated_at,
    nullif(t.context->>'completedAt', '')::timestamptz,
    (SELECT m.sent_at FROM room_messages m
      WHERE m.tenant_id = t.tenant_id AND m.id = t.message_id),
    t.created_at,
    now()
  )
WHERE t.created_at IS NULL OR t.updated_at IS NULL;

-- ---------------------------------------------------------------------------
-- 1) rooms → groups
-- ---------------------------------------------------------------------------
INSERT INTO groups (
  tenant_id, id, kind, name, purpose, milestones, mode, visibility,
  knowledge_scope, legacy_room_id, created_by, created_at, updated_at, archived_at
)
SELECT
  r.tenant_id,
  r.id,
  CASE WHEN nullif(btrim(coalesce(r.direct_employee_id, '')), '') IS NOT NULL THEN 'direct' ELSE 'project' END,
  r.name,
  coalesce(r.purpose, ''),
  coalesce(r.milestones, '[]'::jsonb),
  'open',
  'private',
  '{}'::jsonb,
  r.id,
  r.created_by,
  coalesce(r.created_at, now()),
  coalesce(r.created_at, now()),
  r.archived_at
FROM rooms r
WHERE NOT EXISTS (
  SELECT 1 FROM groups g WHERE g.tenant_id = r.tenant_id AND g.legacy_room_id = r.id
)
ON CONFLICT (tenant_id, id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2) human seats from member_user_ids + room_members + room creator
-- ---------------------------------------------------------------------------
WITH human_ids AS (
  SELECT r.tenant_id, r.id AS group_id, r.created_by AS user_id, true AS is_creator
  FROM rooms r
  WHERE r.created_by IS NOT NULL AND btrim(r.created_by) <> ''
  UNION ALL
  SELECT r.tenant_id, r.id, u.user_id, (u.user_id = r.created_by) AS is_creator
  FROM rooms r
  CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(r.member_user_ids, '[]'::jsonb)) AS u(user_id)
  WHERE btrim(u.user_id) <> ''
  UNION ALL
  SELECT m.tenant_id, m.room_id, m.user_id, false AS is_creator
  FROM room_members m
  WHERE btrim(m.user_id) <> ''
),
humans AS (
  SELECT tenant_id, group_id, user_id, bool_or(is_creator) AS is_creator
  FROM human_ids
  GROUP BY tenant_id, group_id, user_id
)
INSERT INTO group_seats (
  tenant_id, group_id, id, kind, user_id, display_name, role, wake_rules
)
SELECT
  h.tenant_id,
  h.group_id,
  'seat_h_' || substr(md5(h.tenant_id || ':' || h.group_id || ':' || h.user_id), 1, 20),
  'human',
  h.user_id,
  -- Room member ids are Entra OIDs; prefer users.display_name. employees table is empty in prod
  -- (org roster lives in knowledge_tenants), so never treat SQL employees as the human source.
  CASE
    WHEN h.user_id = 'super-agent' THEN 'Super Agent'
    WHEN nullif(btrim(coalesce(u.display_name, '')), '') IS NOT NULL THEN btrim(u.display_name)
    ELSE h.user_id
  END,
  CASE WHEN h.is_creator THEN 'manager' ELSE 'member' END,
  '{}'::jsonb
FROM humans h
LEFT JOIN users u ON u.entra_oid = h.user_id AND u.tenant_id::text = h.tenant_id
JOIN groups g ON g.tenant_id = h.tenant_id AND g.id = h.group_id AND g.legacy_room_id IS NOT NULL
WHERE NOT EXISTS (
  SELECT 1 FROM group_seats s
  WHERE s.tenant_id = h.tenant_id AND s.group_id = h.group_id
    AND s.kind = 'human' AND s.user_id = h.user_id AND s.removed_at IS NULL
);

-- ---------------------------------------------------------------------------
-- 3) agent seats from employee_ids (NULL = all tenant employees)
-- ---------------------------------------------------------------------------
WITH org_emps AS (
  -- Confirmed org roster (source of truth). public.employees is often empty in Fly
  -- because the registry is restored into process memory from this JSON.
  SELECT
    kt.tenant_id::text AS tenant_id,
    e.value->>'employeeId' AS employee_id,
    nullif(btrim(coalesce(e.value->>'name', '')), '') AS name,
    nullif(btrim(coalesce(e.value->>'owner', '')), '') AS owner_user_id
  FROM knowledge_tenants kt
  CROSS JOIN LATERAL jsonb_each(coalesce(kt.doc->'organization'->'employees', '{}'::jsonb)) e
  WHERE nullif(btrim(coalesce(e.value->>'employeeId', '')), '') IS NOT NULL
),
sql_emps AS (
  SELECT e.tenant_id::text AS tenant_id, e.id::text AS employee_id,
         nullif(btrim(coalesce(e.name, '')), '') AS name,
         e.owner_user_id::text AS owner_user_id
  FROM employees e
),
named_emps AS (
  SELECT
    coalesce(o.tenant_id, s.tenant_id) AS tenant_id,
    coalesce(o.employee_id, s.employee_id) AS employee_id,
    coalesce(o.name, s.name) AS name,
    coalesce(o.owner_user_id, s.owner_user_id) AS owner_user_id
  FROM org_emps o
  FULL OUTER JOIN sql_emps s
    ON s.tenant_id = o.tenant_id AND s.employee_id = o.employee_id
),
room_emps AS (
  SELECT r.tenant_id, r.id AS group_id, n.employee_id, n.name, n.owner_user_id
  FROM rooms r
  JOIN named_emps n ON n.tenant_id = r.tenant_id
  WHERE r.employee_ids IS NULL
  UNION
  SELECT r.tenant_id, r.id, x.employee_id, n.name, n.owner_user_id
  FROM rooms r
  CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(r.employee_ids, '[]'::jsonb)) AS x(employee_id)
  LEFT JOIN named_emps n ON n.tenant_id = r.tenant_id AND n.employee_id = x.employee_id
  WHERE r.employee_ids IS NOT NULL AND btrim(x.employee_id) <> ''
)
INSERT INTO group_seats (
  tenant_id, group_id, id, kind, owner_user_id, adapter, display_name, role, wake_rules, legacy_employee_id
)
SELECT
  re.tenant_id,
  re.group_id,
  'seat_a_' || substr(md5(re.tenant_id || ':' || re.group_id || ':' || re.employee_id), 1, 20),
  'agent',
  coalesce(nullif(btrim(coalesce(re.owner_user_id, '')), ''), 'unknown'),
  'codex',
  CASE
    WHEN nullif(btrim(coalesce(re.name, '')), '') IS NULL THEN re.employee_id
    ELSE btrim(re.name)
  END,
  'member',
  '{}'::jsonb,
  re.employee_id
FROM room_emps re
JOIN groups g ON g.tenant_id = re.tenant_id AND g.id = re.group_id AND g.legacy_room_id IS NOT NULL
WHERE NOT EXISTS (
  SELECT 1 FROM group_seats s
  WHERE s.tenant_id = re.tenant_id AND s.group_id = re.group_id
    AND s.legacy_employee_id = re.employee_id AND s.removed_at IS NULL
);

-- Historical agent seats for workers who replied in this room but were not on rooms.employee_ids.
-- removed_at is set so they do not join the live roster / gain access.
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
    nullif(btrim((
      SELECT e.value->>'owner' FROM knowledge_tenants kt
      CROSS JOIN LATERAL jsonb_each(coalesce(kt.doc->'organization'->'employees', '{}'::jsonb)) e
      WHERE kt.tenant_id::text = t.tenant_id AND e.value->>'employeeId' = t.employee_id
      LIMIT 1
    )), ''),
    nullif(btrim((SELECT e.owner_user_id::text FROM employees e WHERE e.tenant_id::text = t.tenant_id AND e.id::text = t.employee_id LIMIT 1)), ''),
    'unknown'
  ),
  'codex',
  coalesce(
    nullif(btrim((
      SELECT e.value->>'name' FROM knowledge_tenants kt
      CROSS JOIN LATERAL jsonb_each(coalesce(kt.doc->'organization'->'employees', '{}'::jsonb)) e
      WHERE kt.tenant_id::text = t.tenant_id AND e.value->>'employeeId' = t.employee_id
      LIMIT 1
    )), ''),
    nullif(btrim((SELECT e.name FROM employees e WHERE e.tenant_id::text = t.tenant_id AND e.id::text = t.employee_id LIMIT 1)), ''),
    t.employee_id
  ),
  'member',
  '{}'::jsonb,
  t.employee_id,
  now(),
  now()
FROM room_messages m
JOIN room_tasks t
  ON t.tenant_id = m.tenant_id AND t.room_id = m.room_id
 AND t.id = m.task_ids->>0 AND t.assignee_user_id = m.author
JOIN groups g ON g.tenant_id = m.tenant_id AND g.id = m.room_id AND g.legacy_room_id IS NOT NULL
WHERE lower(coalesce(m.kind, '')) IN ('reply', 'report')
  AND nullif(btrim(t.employee_id), '') IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM group_seats s
    WHERE s.tenant_id = t.tenant_id AND s.group_id = t.room_id
      AND s.legacy_employee_id = t.employee_id AND s.kind = 'agent'
  );

-- ---------------------------------------------------------------------------
-- 4) room_messages → group_messages
--    seq > 0 kept; seq <= 0 remapped to max(positive)+rank so PK (tenant,group,seq) is safe.
--    mentions: legacy employee id / user id / display name → seat id; unmapped dropped.
-- ---------------------------------------------------------------------------
WITH neg AS (
  SELECT
    m.tenant_id,
    m.room_id,
    m.id,
    ROW_NUMBER() OVER (
      PARTITION BY m.tenant_id, m.room_id
      ORDER BY coalesce(m.sent_at, 'epoch'::timestamptz), m.id
    ) AS rn
  FROM room_messages m
  WHERE m.seq <= 0
),
mapped_msgs AS (
  SELECT
    m.*,
    CASE
      WHEN m.seq > 0 THEN m.seq::bigint
      ELSE
        coalesce((
          SELECT max(x.seq) FROM room_messages x
          WHERE x.tenant_id = m.tenant_id AND x.room_id = m.room_id AND x.seq > 0
        ), 0)::bigint + n.rn
    END AS mig_seq,
    (
      SELECT coalesce(jsonb_agg(to_jsonb(seat_id) ORDER BY ord), '[]'::jsonb)
      FROM (
        SELECT raw.ord, mapped.seat_id
        FROM jsonb_array_elements_text(coalesce(m.mentions, '[]'::jsonb)) WITH ORDINALITY AS raw(val, ord)
        LEFT JOIN LATERAL (
          SELECT s.id AS seat_id
          FROM group_seats s
          WHERE s.tenant_id = m.tenant_id
            AND s.group_id = m.room_id
            AND s.removed_at IS NULL
            AND (
              s.legacy_employee_id = raw.val
              OR s.user_id = raw.val
              OR s.display_name = raw.val
              OR split_part(s.display_name, ' (', 1) = raw.val
            )
          ORDER BY
            CASE
              WHEN s.legacy_employee_id = raw.val THEN 0
              WHEN s.user_id = raw.val THEN 1
              WHEN s.display_name = raw.val THEN 2
              ELSE 3
            END
          LIMIT 1
        ) mapped ON true
        WHERE mapped.seat_id IS NOT NULL
      ) hits
    ) AS mig_mentions
  FROM room_messages m
  LEFT JOIN neg n ON n.tenant_id = m.tenant_id AND n.room_id = m.room_id AND n.id = m.id
)
INSERT INTO group_messages (
  tenant_id, group_id, seq, id, author_seat_id, kind, body, mentions, tags,
  attachments, client_message_id, created_at, action
)
SELECT
  m.tenant_id,
  m.room_id,
  m.mig_seq,
  m.id,
  CASE
    WHEN lower(btrim(coalesce(m.author, ''))) IN ('', 'super-agent', 'superagent', 'system') THEN NULL
    ELSE coalesce(
      -- Worker reply/report rows store author = task.assignee_user_id (human OID), not employee_id
      -- (room.ts push). Prefer the agent seat via the linked task when that match is unambiguous.
      (SELECT s.id
         FROM room_tasks t
         JOIN group_seats s
           ON s.tenant_id = t.tenant_id AND s.group_id = t.room_id
          AND s.kind = 'agent' AND s.legacy_employee_id = t.employee_id
        WHERE t.tenant_id = m.tenant_id AND t.room_id = m.room_id
          AND t.id = m.task_ids->>0
          AND t.assignee_user_id = m.author
          AND lower(coalesce(m.kind, '')) IN ('reply', 'report')
        ORDER BY (s.removed_at IS NULL) DESC, s.created_at
        LIMIT 1),
      (SELECT s.id FROM group_seats s
        WHERE s.tenant_id = m.tenant_id AND s.group_id = m.room_id
          AND s.legacy_employee_id = m.author
        ORDER BY (s.removed_at IS NULL) DESC, s.created_at
        LIMIT 1),
      (SELECT s.id FROM group_seats s
        WHERE s.tenant_id = m.tenant_id AND s.group_id = m.room_id AND s.removed_at IS NULL
          AND s.kind = 'human' AND s.user_id = m.author
        LIMIT 1)
    )
  END,
  CASE
    WHEN lower(coalesce(m.kind, '')) IN ('status', 'system', 'plan') THEN lower(m.kind)
    ELSE 'message'
  END,
  coalesce(m.body, ''),
  m.mig_mentions,
  '[]'::jsonb,
  coalesce(m.attachments, '[]'::jsonb),
  m.client_message_id,
  coalesce(m.sent_at, now()),
  'plain'
FROM mapped_msgs m
JOIN groups g ON g.tenant_id = m.tenant_id AND g.id = m.room_id AND g.legacy_room_id IS NOT NULL
WHERE NOT EXISTS (
  SELECT 1 FROM group_messages gm
  WHERE gm.tenant_id = m.tenant_id AND gm.group_id = m.room_id AND gm.client_message_id = m.client_message_id
);

-- ---------------------------------------------------------------------------
-- 5) room_tasks → group_tasks (timestamps from room_tasks after §0 backfill)
-- ---------------------------------------------------------------------------
INSERT INTO group_tasks (
  tenant_id, group_id, id, title, done_when, owner_seat_id, state,
  created_by_seat_id, created_at, updated_at, requires_plan_start
)
SELECT
  t.tenant_id,
  t.room_id,
  t.id,
  coalesce(nullif(btrim(t.title), ''), t.id),
  coalesce(t.context->>'doneWhen', t.context->>'done_when', ''),
  (SELECT s.id FROM group_seats s
    WHERE s.tenant_id = t.tenant_id AND s.group_id = t.room_id AND s.removed_at IS NULL
      AND s.legacy_employee_id = t.employee_id
    LIMIT 1),
  CASE lower(coalesce(t.status, ''))
    WHEN 'running' THEN 'in_progress'
    WHEN 'completed' THEN 'done'
    WHEN 'reported' THEN 'done'
    WHEN 'cancelled' THEN 'cancelled'
    ELSE 'todo'
  END,
  NULL,
  coalesce(t.created_at, now()),
  coalesce(t.updated_at, t.created_at, now()),
  false
FROM room_tasks t
JOIN groups g ON g.tenant_id = t.tenant_id AND g.id = t.room_id AND g.legacy_room_id IS NOT NULL
WHERE NOT EXISTS (
  SELECT 1 FROM group_tasks gt WHERE gt.tenant_id = t.tenant_id AND gt.group_id = t.room_id AND gt.id = t.id
);

-- ---------------------------------------------------------------------------
-- 6) bump group counters from migrated content
-- ---------------------------------------------------------------------------
UPDATE groups g SET
  next_seq = GREATEST(g.next_seq, coalesce((SELECT max(seq) FROM group_messages gm WHERE gm.tenant_id = g.tenant_id AND gm.group_id = g.id), 0)),
  next_task_no = GREATEST(g.next_task_no, coalesce((SELECT count(*)::int FROM group_tasks gt WHERE gt.tenant_id = g.tenant_id AND gt.group_id = g.id), 0)),
  updated_at = now()
WHERE g.legacy_room_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 7) deprecate platform-brain / LLM billing tables (keep data; Agents own keys)
-- ---------------------------------------------------------------------------
COMMENT ON TABLE llm_budget IS 'DEPRECATED (v2): platform brain/budget removed; Agents hold their own model keys. Do not use for new writes.';
COMMENT ON TABLE llm_config IS 'DEPRECATED (v2): platform LLM config removed with the Super Agent brain.';
COMMENT ON TABLE llm_usage IS 'DEPRECATED (v2): platform LLM usage metering retired with the brain.';
COMMENT ON TABLE model_capabilities IS 'DEPRECATED (v2): model capability catalog was brain-side; unused in AgentRoom enterprise edition.';

-- ---------------------------------------------------------------------------
-- 8) Repair seat display names when a prior migrate wrote ids (idempotent)
-- ---------------------------------------------------------------------------
UPDATE group_seats s
SET display_name = u.display_name
FROM users u
WHERE s.removed_at IS NULL
  AND s.kind = 'human'
  AND u.entra_oid = s.user_id
  AND u.tenant_id::text = s.tenant_id
  AND nullif(btrim(u.display_name), '') IS NOT NULL
  AND (
    s.display_name = s.user_id
    OR s.display_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  )
  AND NOT EXISTS (
    SELECT 1 FROM group_seats other
    WHERE other.tenant_id = s.tenant_id
      AND other.group_id = s.group_id
      AND other.removed_at IS NULL
      AND other.id <> s.id
      AND lower(other.display_name) = lower(u.display_name)
  );

UPDATE group_seats
SET display_name = 'Super Agent'
WHERE removed_at IS NULL
  AND kind = 'human'
  AND user_id = 'super-agent'
  AND display_name IN ('super-agent', 'Super-Agent');

UPDATE group_seats s
SET display_name = org.name
FROM (
  SELECT
    kt.tenant_id::text AS tenant_id,
    e.value->>'employeeId' AS employee_id,
    btrim(e.value->>'name') AS name
  FROM knowledge_tenants kt
  CROSS JOIN LATERAL jsonb_each(coalesce(kt.doc->'organization'->'employees', '{}'::jsonb)) e
  WHERE nullif(btrim(coalesce(e.value->>'employeeId', '')), '') IS NOT NULL
    AND nullif(btrim(coalesce(e.value->>'name', '')), '') IS NOT NULL
) org
WHERE s.removed_at IS NULL
  AND s.kind = 'agent'
  AND s.tenant_id = org.tenant_id
  AND s.legacy_employee_id = org.employee_id
  AND (
    s.display_name = s.legacy_employee_id
    OR s.display_name LIKE 'emp-%'
    OR s.display_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  )
  AND NOT EXISTS (
    SELECT 1 FROM group_seats other
    WHERE other.tenant_id = s.tenant_id
      AND other.group_id = s.group_id
      AND other.removed_at IS NULL
      AND other.id <> s.id
      AND lower(other.display_name) = lower(org.name)
  );
