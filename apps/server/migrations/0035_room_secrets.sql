-- Credentials a person hands a digital employee in the command room (account and password, API key, verification
-- code). Only the card is kept here: the value itself lives in the secret store (Key Vault), `ref` says where.
CREATE TABLE IF NOT EXISTS room_secrets (
  tenant_id text NOT NULL,
  id text NOT NULL,
  room_id text NOT NULL,
  employee_id text NOT NULL,
  task_id text,
  label text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('login', 'password', 'token', 'code', 'other')),
  note text,
  requested_by text NOT NULL CHECK (requested_by IN ('employee', 'person')),
  provided_by text,
  provided_at timestamptz,
  username_hint text,
  ref jsonb,
  message_id text,
  status text NOT NULL CHECK (status IN ('requested', 'provided', 'revoked')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS room_secrets_room ON room_secrets (tenant_id, room_id, created_at DESC);
CREATE INDEX IF NOT EXISTS room_secrets_employee ON room_secrets (tenant_id, employee_id, created_at DESC);
