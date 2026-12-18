-- v2 group discussions (T-07, plan §9.2 / §9.3 #14–16). A discussion is a thread, not a board task: it never writes
-- group_tasks and never changes groups.mode. The protocol state (rounds, turns, conclusion) is kept as one jsonb
-- document per discussion, guarded by an optimistic version; every accepted change also appends an event row.

ALTER TABLE groups ADD COLUMN IF NOT EXISTS next_discussion_no integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS group_discussions (
  tenant_id text NOT NULL,
  group_id text NOT NULL,
  id text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('discussing', 'summing', 'closed')),
  -- null while open; 'options' = closed waiting for the group host to pick; 'conclusion' = final.
  outcome text CHECK (outcome IN ('options', 'conclusion')),
  state jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  source_message_seq bigint NOT NULL,
  created_by_seat_id text NOT NULL,
  due_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  concluded_at timestamptz,
  PRIMARY KEY (tenant_id, group_id, id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES groups (tenant_id, id) ON DELETE CASCADE,
  -- A retried start (same clientMessageId → same message seq) can never open a second discussion.
  UNIQUE (tenant_id, group_id, source_message_seq),
  CHECK ((stage = 'closed') = (outcome IS NOT NULL)),
  CHECK ((outcome = 'conclusion') = (concluded_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS group_discussion_events (
  tenant_id text NOT NULL,
  group_id text NOT NULL,
  discussion_id text NOT NULL,
  id bigserial,
  kind text NOT NULL CHECK (kind IN ('start', 'speak', 'advance', 'summary', 'timeout', 'decide')),
  actor_seat_id text,
  from_stage text,
  to_stage text,
  round integer,
  version integer NOT NULL,
  -- true on the single event that produced the discussion's final conclusion.
  final boolean NOT NULL DEFAULT false,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, id),
  FOREIGN KEY (tenant_id, group_id, discussion_id) REFERENCES group_discussions (tenant_id, group_id, id) ON DELETE CASCADE
);
-- One final conclusion per discussion, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS group_discussion_one_final ON group_discussion_events (tenant_id, group_id, discussion_id) WHERE final;
CREATE UNIQUE INDEX IF NOT EXISTS group_discussion_event_version ON group_discussion_events (tenant_id, group_id, discussion_id, version);

GRANT SELECT, INSERT, UPDATE ON group_discussions TO superagent_app;
GRANT SELECT, INSERT ON group_discussion_events TO superagent_app;
GRANT USAGE, SELECT ON SEQUENCE group_discussion_events_id_seq TO superagent_app;
