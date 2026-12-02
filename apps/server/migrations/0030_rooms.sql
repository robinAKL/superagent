-- Groups: a company has more than one command room, each for a project or a line of work, with its own digital
-- employees and people (and its own Super Agent reading only its board). room-1 is the company room every company
-- has; it lists no employees because all of them are in it. Messages, tasks and documents already carry room_id.
CREATE TABLE IF NOT EXISTS rooms (
  tenant_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  purpose text NOT NULL DEFAULT '',
  -- ["employee id", ...]; NULL means every digital employee (the company room).
  employee_ids jsonb,
  -- People added by hand: ["user id", ...]. Whoever answers for one of the group's employees is in it as well.
  member_user_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);

GRANT SELECT, INSERT, UPDATE ON rooms TO superagent_app;
