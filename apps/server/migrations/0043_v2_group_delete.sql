-- v2 group management (T-19): the group's creator or a company admin can delete a group. Deletion is a soft delete:
-- the row and its history stay for audit, but every read path filters deleted_at, so the group drops out of lists and
-- its old link answers 403 like a group the caller cannot see. archived_at is set too, so every write path that already
-- refuses archived groups refuses deleted ones without a second check.

ALTER TABLE groups ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS deleted_by text;
