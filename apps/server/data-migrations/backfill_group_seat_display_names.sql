-- Backfill friendly group_seats.display_name after legacy rooms→groups migration.
-- Root cause: migration used user_id / employee_id as display_name because
-- public.employees is empty (org roster lives in knowledge_tenants.doc) and
-- room member ids are Entra OIDs (users.entra_oid), not users.id.
-- Idempotent. Safe to re-run. Caller wraps in a transaction + backup.

-- Humans: seat.user_id is Entra OID → users.display_name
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

-- Platform brain seat
UPDATE group_seats
SET display_name = 'Super Agent'
WHERE removed_at IS NULL
  AND kind = 'human'
  AND user_id = 'super-agent'
  AND display_name IN ('super-agent', 'Super-Agent');

-- Agents: knowledge organization roster (employees table is process-memory only)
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
