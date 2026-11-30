-- Command-room files: what people and digital employees share in the conversation (dropped into the room page, or
-- uploaded by an employee through Link). Each file belongs to the message that shares it (message_id is null while a
-- person's upload waits to be sent). The bytes are kept with the row; 20 MB per file is enforced by the server.
CREATE TABLE IF NOT EXISTS room_documents (
  tenant_id text NOT NULL,
  id text NOT NULL,
  room_id text NOT NULL,
  name text NOT NULL,
  mime_type text NOT NULL,
  size integer NOT NULL CHECK (size >= 0),
  sha256 text NOT NULL,
  uploader_kind text NOT NULL CHECK (uploader_kind IN ('user', 'employee')),
  uploaded_by text NOT NULL,
  uploader_name text NOT NULL,
  task_id text,
  message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  content bytea NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS room_documents_room ON room_documents (tenant_id, room_id, created_at DESC);

-- A message carries the files it shares: [{ id, name, size, mimeType }].
ALTER TABLE room_messages ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]'::jsonb;
