-- A message Super Agent is still reading: who said it (roles, project scopes) and the project it was posted with, so
-- that after a restart (a deploy, a crash) it is read again and answered, not left without any answer. Null once
-- answered, and on every message from before this migration.
ALTER TABLE room_messages ADD COLUMN IF NOT EXISTS awaiting jsonb;
