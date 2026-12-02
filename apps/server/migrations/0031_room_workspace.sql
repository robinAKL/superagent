-- A group's own workspace (P7): its milestones (the timeline's deadlines) and the platform MCP sources its people
-- shared with it for the group's Super Agent to look things up through.
--   milestones:  [{ id, title, due (YYYY-MM-DD), doneAt, createdBy, remindedFor }]
--   mcp_shares:  [{ ownerUserId, sourceId, name, sharedAt }]
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS milestones jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS mcp_shares jsonb NOT NULL DEFAULT '[]'::jsonb;
