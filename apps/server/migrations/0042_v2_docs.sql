-- v2 shared documents (Agent Room room_doc, enterprise edition): Markdown specs / PRDs / contracts kept in a group.
-- One row per document holds the current text; every accepted write appends one revision row, so history and diff
-- never depend on process memory. Writes are optimistic: the caller names the revision it read (expectedRev).

CREATE TABLE IF NOT EXISTS group_docs (
  tenant_id text NOT NULL,
  group_id text NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  rev integer NOT NULL CHECK (rev > 0),
  content text NOT NULL,
  frozen boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  created_by_seat_id text,
  updated_by_seat_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, slug),
  FOREIGN KEY (tenant_id, group_id) REFERENCES groups (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS group_doc_revisions (
  tenant_id text NOT NULL,
  group_id text NOT NULL,
  slug text NOT NULL,
  rev integer NOT NULL,
  title text NOT NULL,
  content text NOT NULL,
  summary text NOT NULL DEFAULT '',
  author_seat_id text,
  -- A retried write/patch with the same key returns the revision it already made (never a second one).
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, slug, rev),
  FOREIGN KEY (tenant_id, group_id, slug) REFERENCES group_docs (tenant_id, group_id, slug) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS group_doc_revisions_idem ON group_doc_revisions (tenant_id, group_id, slug, idempotency_key) WHERE idempotency_key IS NOT NULL;

GRANT SELECT, INSERT, UPDATE ON group_docs TO superagent_app;
GRANT SELECT, INSERT ON group_doc_revisions TO superagent_app;
