CREATE TABLE events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  payload TEXT
);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('user', 'group', 'room')),
  name TEXT,
  name_fetched_at INTEGER,
  allowed INTEGER NOT NULL DEFAULT 0,
  joined INTEGER NOT NULL DEFAULT 1,
  read_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE members (
  user_id TEXT PRIMARY KEY,
  seen_in TEXT NOT NULL REFERENCES conversations(id),
  display_name TEXT,
  fetched_at INTEGER
);

CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  event_id TEXT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  user_id TEXT,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  text TEXT,
  detail TEXT,
  quoted_message_id TEXT,
  quote_token TEXT,
  mark_as_read_token TEXT,
  media_status TEXT,
  media_type TEXT,
  media_size INTEGER,
  media_attempts INTEGER NOT NULL DEFAULT 0,
  media_stored_at INTEGER,
  unsent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX messages_conversation ON messages (conversation_id, seq);
CREATE INDEX messages_media ON messages (media_status);

CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
