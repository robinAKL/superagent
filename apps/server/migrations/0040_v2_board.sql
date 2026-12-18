-- v2 board wiring (T-04): the deliver-mode plan-start gate, the group action a message carried (plan §9.2), the
-- verdict on a task, idempotent assign (one task per source message), and an append-only task event log.

-- deliver mode: implementation claims are refused until the Lead or a manager issues plan-start.
ALTER TABLE groups ADD COLUMN IF NOT EXISTS plan_started_at timestamptz;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS plan_started_by_seat_id text;

-- plain = ordinary chat (wakes nobody but a Lead on an undirected human message); ask = @question, no task;
-- assign = explicit work order, creates exactly one task; discuss = starts a discussion thread.
ALTER TABLE group_messages ADD COLUMN IF NOT EXISTS action text NOT NULL DEFAULT 'plain';
DO $$ BEGIN
  ALTER TABLE group_messages ADD CONSTRAINT group_messages_action CHECK (action IN ('plain', 'ask', 'assign', 'discuss'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE group_tasks ADD COLUMN IF NOT EXISTS verdict jsonb;
ALTER TABLE group_tasks ADD COLUMN IF NOT EXISTS requires_plan_start boolean NOT NULL DEFAULT true;
-- A retried assign (same clientMessageId → same message seq) can never add a second card.
CREATE UNIQUE INDEX IF NOT EXISTS group_tasks_source_message ON group_tasks (tenant_id, group_id, source_message_seq) WHERE source_message_seq IS NOT NULL;

-- Every accepted board transition, in order. Refused attempts change nothing and write nothing.
CREATE TABLE IF NOT EXISTS group_task_events (
  tenant_id text NOT NULL,
  group_id text NOT NULL,
  task_id text NOT NULL,
  id bigserial,
  kind text NOT NULL CHECK (kind IN ('create', 'claim', 'submit', 'verify', 'plan_start')),
  actor_seat_id text,
  from_state text,
  to_state text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES groups (tenant_id, id) ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE ON group_task_events TO superagent_app;
GRANT USAGE, SELECT ON SEQUENCE group_task_events_id_seq TO superagent_app;
