import { all, run } from "./db";
import type { Deps } from "./deps";
import type { ConversationKind } from "./line";
import { expireOAuth } from "./oauth";
import { expireQueued } from "./reply";

/*
 * Webhook のあと (waitUntil) と、5 分ごと (Cron Triggers) に動かす仕事。重なって動いても、
 * 何度動かしても同じ結果になる。
 * - 会話と人の名前を引く (日に 1 回まで引き直す)
 * - 画像などのメディアを LINE から取って置く (LINE 側は保持期間に限りがある)。置き場に入らない大きさなら印だけ
 * - 残す日数を過ぎたメディアを消す
 * - 期限の切れた OAuth のコード・トークン・ログインを消す
 * - 呼ばれないまま期限の切れた、溜めた返事を捨てる (reply.ts)
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 20;
const MAX_MEDIA_ATTEMPTS = 10;

export async function runJobs(deps: Deps) {
  await fetchConversationNames(deps);
  await fetchMemberNames(deps);
  await fetchMedia(deps);
  await expireMedia(deps);
  await expireOAuth(deps.db, deps.now());
  await expireQueued(deps);
}

async function fetchConversationNames(deps: Deps) {
  const rows = await all<{ id: string; kind: ConversationKind }>(
    deps.db,
    `SELECT id, kind FROM conversations
     WHERE kind != 'room' AND joined = 1 AND (name_fetched_at IS NULL OR name_fetched_at < ?)
     LIMIT ?`,
    deps.now() - DAY_MS,
    BATCH,
  );
  for (const row of rows) {
    const name = await deps.line.conversationName(row);
    await run(
      deps.db,
      "UPDATE conversations SET name = coalesce(?, name), name_fetched_at = ? WHERE id = ?",
      name,
      deps.now(),
      row.id,
    );
  }
}

async function fetchMemberNames(deps: Deps) {
  const rows = await all<{ user_id: string; conversation_id: string; kind: ConversationKind }>(
    deps.db,
    `SELECT m.user_id, c.id AS conversation_id, c.kind FROM members m
     JOIN conversations c ON c.id = m.seen_in
     WHERE m.fetched_at IS NULL OR m.fetched_at < ?
     LIMIT ?`,
    deps.now() - DAY_MS,
    BATCH,
  );
  for (const row of rows) {
    const name = await deps.line.displayName(
      { kind: row.kind, id: row.conversation_id },
      row.user_id,
    );
    await run(
      deps.db,
      "UPDATE members SET display_name = coalesce(?, display_name), fetched_at = ? WHERE user_id = ?",
      name,
      deps.now(),
      row.user_id,
    );
  }
}

async function fetchMedia(deps: Deps) {
  const rows = await all<{ id: string; type: string; media_attempts: number }>(
    deps.db,
    `SELECT id, type, media_attempts FROM messages
     WHERE media_status = 'pending' ORDER BY seq LIMIT ?`,
    BATCH,
  );
  if (rows.length === 0) return;
  for (const row of rows) {
    let content: Awaited<ReturnType<Deps["line"]["messageContent"]>>;
    try {
      content = await deps.line.messageContent(row.id, row.type);
    } catch (error) {
      console.error(`メディアを取れない: ${row.id}`, error);
      content = "not_ready";
    }
    if (content === "not_ready") {
      await run(
        deps.db,
        `UPDATE messages SET media_attempts = media_attempts + 1,
           media_status = CASE WHEN media_attempts + 1 >= ? THEN 'failed' ELSE media_status END
         WHERE id = ? AND media_status = 'pending'`,
        MAX_MEDIA_ATTEMPTS,
        row.id,
      );
      continue;
    }
    const { maxBytes } = deps.media;
    if (maxBytes !== undefined && content.data.byteLength > maxBytes) {
      // 置き場 (R2 のない D1) に入らない。種類と大きさだけ残す
      await run(
        deps.db,
        `UPDATE messages SET media_status = 'too_large', media_type = ?, media_size = ?
         WHERE id = ? AND media_status = 'pending'`,
        content.contentType,
        content.data.byteLength,
        row.id,
      );
      continue;
    }
    await deps.media.put(row.id, content.data, content.contentType);
    const updated = await run(
      deps.db,
      `UPDATE messages SET media_status = 'stored', media_type = ?, media_size = ?, media_stored_at = ?
       WHERE id = ? AND media_status = 'pending'`,
      content.contentType,
      content.data.byteLength,
      deps.now(),
      row.id,
    );
    // 取っている間に送信が取り消された
    if (updated.changes === 0) await deps.media.delete(row.id);
  }
}

async function expireMedia(deps: Deps) {
  const before = deps.now() - deps.config.mediaRetentionDays * DAY_MS;
  const rows = await all<{ id: string; key: string }>(
    deps.db,
    `SELECT id, coalesce(media_key, id) AS key FROM messages
     WHERE media_status = 'stored' AND media_stored_at < ?`,
    before,
  );
  for (const row of rows) {
    await deps.media.delete(row.key);
    await run(
      deps.db,
      "UPDATE messages SET media_status = 'expired', media_type = NULL, media_size = NULL WHERE id = ?",
      row.id,
    );
  }
}
