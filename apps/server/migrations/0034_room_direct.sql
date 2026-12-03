-- One-to-one chats with a digital employee: a room whose only member is the person who opened it and whose only
-- employee is this one. Null for groups and the company room.
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS direct_employee_id text;
