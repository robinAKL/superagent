-- When each command room message was said, so every conversation can show the time beside it. Null on messages from
-- before this migration: their time was never kept.
ALTER TABLE room_messages ADD COLUMN IF NOT EXISTS sent_at timestamptz;
