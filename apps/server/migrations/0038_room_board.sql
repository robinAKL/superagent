-- Who does what in a group, decided by one write. `key` names what is claimed:
--   delivery:<client message id>:<employee id>   one message is work for an employee once, however often it arrives
--   object:<name>                                something a task is about to change (a file, a page, a pull request)
-- The primary key is the decision: of two claims at the same moment exactly one inserts the row.
CREATE TABLE IF NOT EXISTS room_claims (
  tenant_id text NOT NULL,
  room_id text NOT NULL,
  key text NOT NULL,
  task_id text NOT NULL,
  employee_id text NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, room_id, key)
);
CREATE INDEX IF NOT EXISTS room_claims_task ON room_claims (tenant_id, task_id);
GRANT SELECT, INSERT, UPDATE, DELETE ON room_claims TO superagent_app;

-- A group's discussions: question, who takes part, who sums up, when it must end, and what it ended with.
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS topics jsonb NOT NULL DEFAULT '[]'::jsonb;
