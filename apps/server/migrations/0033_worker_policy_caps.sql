-- The company's limit on what a digital employee may do without asking on a computer (P4). People choose their own
-- employees' mode on their own computers up to this limit; Link reads the lower of the two. No row: no limit.
CREATE TABLE IF NOT EXISTS worker_policy_caps (
  tenant_id text PRIMARY KEY,
  max_mode text NOT NULL CHECK (max_mode IN ('strict', 'standard', 'full')),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON worker_policy_caps TO superagent_app;
