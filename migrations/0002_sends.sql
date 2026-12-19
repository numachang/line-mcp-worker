CREATE TABLE sends (
  client_message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
  message_id TEXT,
  cost INTEGER NOT NULL,
  requested_at INTEGER NOT NULL,
  sent_at INTEGER,
  error TEXT
);
CREATE INDEX sends_requested_at ON sends (requested_at);
