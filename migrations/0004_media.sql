-- R2 を使わないときの、画像などのメディアの置き場 (deps.ts の d1Media)。中身は base64 で持つ
-- (MCP の image コンテンツも base64 なので、読むときに変換しなくて済む)
CREATE TABLE media (
  key TEXT PRIMARY KEY,
  content_type TEXT NOT NULL,
  data TEXT NOT NULL
);
