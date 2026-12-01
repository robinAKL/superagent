-- What SuperAgent Link tells admins about each run on a computer and each error of its own: run ids, outcomes, exit
-- codes, times and the HTTP status and error code of every task update Super Agent turned down. Never prompts, task
-- text, results or file contents (the server keeps only those fields). Only the newest 50 per computer are kept.
CREATE TABLE IF NOT EXISTS worker_run_events (
  id bigserial PRIMARY KEY,
  worker_id uuid NOT NULL REFERENCES workers (id),
  tenant_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  event jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS worker_run_events_worker ON worker_run_events (worker_id, id DESC);

GRANT SELECT, INSERT, DELETE ON worker_run_events TO superagent_app;
GRANT USAGE ON SEQUENCE worker_run_events_id_seq TO superagent_app;
