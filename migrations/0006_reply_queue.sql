-- 送るものを、すぐ push で送るか (delivery = push)、溜めておいて次に呼ばれたときに返信で渡すか
-- (delivery = reply。send.ts と reply.ts) を選べるようにする。status の CHECK を変えるので、表を作り直す。
-- payload は溜めたものを渡すのに要るもの (LINE に渡す本文、メンション、引用、画像) の JSON。
CREATE TABLE sends_new (
  client_message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  text TEXT NOT NULL,
  image TEXT,
  delivery TEXT NOT NULL DEFAULT 'push' CHECK (delivery IN ('push', 'reply')),
  status TEXT NOT NULL
    CHECK (status IN ('sending', 'sent', 'failed', 'queued', 'expired', 'canceled')),
  message_id TEXT,
  cost INTEGER NOT NULL,
  requested_at INTEGER NOT NULL,
  sent_at INTEGER,
  error TEXT,
  payload TEXT,
  expires_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0
);
INSERT INTO sends_new (client_message_id, conversation_id, text, image, status, message_id, cost,
  requested_at, sent_at, error)
SELECT client_message_id, conversation_id, text, image, status, message_id, cost,
  requested_at, sent_at, error
FROM sends;
DROP TABLE sends;
ALTER TABLE sends_new RENAME TO sends;
CREATE INDEX sends_requested_at ON sends (requested_at);
CREATE INDEX sends_queued ON sends (conversation_id, status, requested_at);
