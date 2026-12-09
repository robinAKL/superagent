/** Command-room rows (PRD §3.7 / §5.5). Text ids match the room module; the unique key is the dedup. */

export const UPSERT_MESSAGE_SQL = `
INSERT INTO room_messages (
  id, seq, tenant_id, room_id, author, body, client_message_id, mentions, task_ids, kind, attachments, sent_at, awaiting
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11::jsonb, $12::timestamptz, $13::jsonb)
ON CONFLICT (tenant_id, room_id, client_message_id) DO UPDATE
  SET task_ids = EXCLUDED.task_ids,
      awaiting = EXCLUDED.awaiting
`.trim();

export const UPSERT_TASK_SQL = `
INSERT INTO room_tasks (
  id, tenant_id, room_id, project_id, message_id, assignee_user_id, employee_id, title, status, waiting_reason, context
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
ON CONFLICT (tenant_id, id) DO UPDATE
  SET project_id = EXCLUDED.project_id,
      assignee_user_id = EXCLUDED.assignee_user_id,
      employee_id = EXCLUDED.employee_id,
      title = EXCLUDED.title,
      status = EXCLUDED.status,
      waiting_reason = EXCLUDED.waiting_reason,
      context = EXCLUDED.context
`.trim();

export const UPSERT_MEMBER_SQL = `
INSERT INTO room_members (tenant_id, room_id, user_id) VALUES ($1, $2, $3)
ON CONFLICT (tenant_id, room_id, user_id) DO NOTHING
`.trim();

export const LOAD_MESSAGES_SQL = `
SELECT id, seq, tenant_id, room_id, author, body, client_message_id, mentions, task_ids, kind, attachments, sent_at, awaiting
FROM room_messages
WHERE tenant_id = $1
ORDER BY seq
`.trim();

export const LOAD_TASKS_SQL = `
SELECT id, tenant_id, room_id, project_id, message_id, assignee_user_id, employee_id, title, status, waiting_reason, context
FROM room_tasks
WHERE tenant_id = $1
`.trim();

export const LOAD_MEMBERS_SQL = `
SELECT room_id, user_id FROM room_members WHERE tenant_id = $1 ORDER BY room_id, user_id
`.trim();


/** Every company that has command-room rows. */
export const LOAD_ROOM_TENANTS_SQL = `
SELECT tenant_id FROM room_messages UNION SELECT tenant_id FROM room_tasks UNION SELECT tenant_id FROM room_members
UNION SELECT tenant_id FROM rooms
`.trim();

/** Groups (migration 0030). Name, purpose, employees, people and archiving change; who started it does not. */
export const UPSERT_ROOM_SQL = `
INSERT INTO rooms (tenant_id, id, name, purpose, employee_ids, member_user_ids, created_by, created_at, archived_at, milestones, mcp_shares, folder, direct_employee_id, topics)
VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14::jsonb)
ON CONFLICT (tenant_id, id) DO UPDATE
  SET name = EXCLUDED.name,
      purpose = EXCLUDED.purpose,
      employee_ids = EXCLUDED.employee_ids,
      member_user_ids = EXCLUDED.member_user_ids,
      archived_at = EXCLUDED.archived_at,
      milestones = EXCLUDED.milestones,
      mcp_shares = EXCLUDED.mcp_shares,
      topics = EXCLUDED.topics,
      folder = COALESCE(rooms.folder, EXCLUDED.folder),
      direct_employee_id = COALESCE(rooms.direct_employee_id, EXCLUDED.direct_employee_id)
`.trim();

export const LOAD_ROOMS_SQL = `
SELECT id, name, purpose, employee_ids, member_user_ids, created_by, created_at, archived_at, milestones, mcp_shares, folder, direct_employee_id, topics
FROM rooms WHERE tenant_id = $1 ORDER BY created_at, id
`.trim();
