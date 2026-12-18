-- DDL only (safe for auto migrate on boot). Partial unique index for legacy agent seats.
-- Data copy lives in apps/server/data-migrations/legacy_rooms_to_groups.sql and is applied
-- only by scripts/legacy-rooms-migrate.ts with --apply --i-confirm-legacy-data-migrate.

CREATE UNIQUE INDEX IF NOT EXISTS group_seats_legacy_employee
  ON group_seats (tenant_id, group_id, legacy_employee_id)
  WHERE legacy_employee_id IS NOT NULL AND removed_at IS NULL;
