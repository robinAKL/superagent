-- v2 (AgentRoom enterprise edition, refactor plan §5): groups, seats, permanent messages and the task board.
-- Incremental: the legacy rooms / room_messages / room_tasks tables stay untouched until the P4 data migration
-- (legacy_room_id / legacy_employee_id mark rows that came from them). PostgreSQL is the only source of truth:
-- nothing here is a snapshot of process memory.

-- A group is one project or one topic of a company. Access comes from the company (tenant_id) and the group's seats,
-- never from a room code.
CREATE TABLE IF NOT EXISTS groups (
  tenant_id text NOT NULL,
  id text NOT NULL,
  kind text NOT NULL DEFAULT 'project' CHECK (kind IN ('project', 'topic', 'direct')),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  purpose text NOT NULL DEFAULT '',
  milestones jsonb NOT NULL DEFAULT '[]'::jsonb,
  mode text NOT NULL DEFAULT 'open' CHECK (mode IN ('open', 'sequential', 'deliver')),
  -- The group's Lead agent seat (plan §4): wakes for undirected human messages. NULL = nobody wakes (quiet default).
  lead_seat_id text,
  -- private: only seats (and company admins) see it; tenant: every member of the company may read it.
  visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'tenant')),
  knowledge_scope jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Message retention in days; NULL = keep forever (the company policy applies).
  retention_days integer CHECK (retention_days IS NULL OR retention_days > 0),
  legacy_room_id text,
  -- Last message seq / task number handed out; bumped by UPDATE ... RETURNING under the row lock.
  next_seq bigint NOT NULL DEFAULT 0,
  next_task_no integer NOT NULL DEFAULT 0,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS groups_legacy_room ON groups (tenant_id, legacy_room_id) WHERE legacy_room_id IS NOT NULL;

-- A seat is one participant of a group: a person, or an agent = person + device + adapter (+ workspace).
CREATE TABLE IF NOT EXISTS group_seats (
  tenant_id text NOT NULL,
  group_id text NOT NULL,
  id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('human', 'agent')),
  user_id text,
  owner_user_id text,
  device_id text,
  adapter text,
  workspace_path text,
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('manager', 'member', 'guest')),
  wake_rules jsonb NOT NULL DEFAULT '{}'::jsonb,
  permission_mode text CHECK (permission_mode IS NULL OR permission_mode IN ('strict', 'standard', 'full')),
  legacy_employee_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  PRIMARY KEY (tenant_id, group_id, id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES groups (tenant_id, id) ON DELETE CASCADE,
  CHECK (
    (kind = 'human' AND user_id IS NOT NULL AND owner_user_id IS NULL AND adapter IS NULL)
    OR (kind = 'agent' AND user_id IS NULL AND owner_user_id IS NOT NULL AND adapter IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS group_seats_one_human ON group_seats (tenant_id, group_id, user_id) WHERE kind = 'human' AND removed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS group_seats_name ON group_seats (tenant_id, group_id, lower(display_name)) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS group_seats_by_user ON group_seats (tenant_id, coalesce(user_id, owner_user_id)) WHERE removed_at IS NULL;

-- Messages are kept permanently (retention policy aside). seq is per group, gap-free, assigned under the group row lock.
CREATE TABLE IF NOT EXISTS group_messages (
  tenant_id text NOT NULL,
  group_id text NOT NULL,
  seq bigint NOT NULL,
  id text NOT NULL,
  -- NULL = the neutral System actor (event cards only; it never "speaks").
  author_seat_id text,
  kind text NOT NULL DEFAULT 'message' CHECK (kind IN ('message', 'status', 'system', 'plan')),
  body text NOT NULL,
  mentions jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  reply_to_seq bigint,
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
  client_message_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, seq),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, group_id, client_message_id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES groups (tenant_id, id) ON DELETE CASCADE
);

-- The task board (plan §5 Task; behaviour lands with modules/board). Evidence-gated: the verifier is never the owner.
CREATE TABLE IF NOT EXISTS group_tasks (
  tenant_id text NOT NULL,
  group_id text NOT NULL,
  id text NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  done_when text NOT NULL DEFAULT '',
  owner_seat_id text,
  verifier_seat_id text,
  state text NOT NULL DEFAULT 'todo' CHECK (state IN ('todo', 'in_progress', 'blocked', 'awaiting_review', 'done', 'rejected', 'cancelled')),
  attempt_id text,
  lease_expires_at timestamptz,
  evidence jsonb,
  blocker jsonb,
  reject_count integer NOT NULL DEFAULT 0,
  created_by_seat_id text,
  source_message_seq bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES groups (tenant_id, id) ON DELETE CASCADE,
  CHECK (verifier_seat_id IS NULL OR owner_seat_id IS NULL OR verifier_seat_id <> owner_seat_id)
);
CREATE INDEX IF NOT EXISTS group_tasks_owner ON group_tasks (tenant_id, owner_seat_id) WHERE state IN ('todo', 'in_progress', 'blocked');
CREATE INDEX IF NOT EXISTS group_tasks_verifier ON group_tasks (tenant_id, verifier_seat_id) WHERE state = 'awaiting_review';

GRANT SELECT, INSERT, UPDATE ON groups, group_seats, group_messages, group_tasks TO superagent_app;
