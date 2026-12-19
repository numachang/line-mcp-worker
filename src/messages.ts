import { all, type Db, get } from "./db";

/*
 * 保存したメッセージを、LLM に渡す短い形にする (docs/design.md の「MCP の道具」)。
 * 時刻は JST の「YYYY-MM-DD HH:mm」、人は表示名、本文以外のメッセージは [画像] のような 1 語にする。
 * 値のないフィールドは出さない。
 */

export type MessageRow = {
  seq: number;
  id: string;
  conversation_id: string;
  user_id: string | null;
  display_name: string | null;
  at: number;
  type: string;
  text: string | null;
  detail: string | null;
  quoted_message_id: string | null;
  media_status: string | null;
  unsent: number;
};

export type OutMessage = {
  id: string;
  at: string;
  from: string;
  text: string;
  quotedId?: string;
  mediaId?: string;
};

export const SELF_NAME = "(このアカウント)";

/** MessageRow の列。messages を m、members を p として読む */
const MESSAGE_COLUMNS = `m.seq, m.id, m.conversation_id, m.user_id, p.display_name, m.at, m.type, m.text,
         m.detail, m.quoted_message_id, m.media_status, m.unsent`;

/** messages に、送った人の表示名を付けて読む。FROM のあとに WHERE などを続ける */
export const MESSAGE_SELECT = `
  SELECT ${MESSAGE_COLUMNS}
  FROM messages m LEFT JOIN members p ON p.user_id = m.user_id`;

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function formatJst(ms: number): string {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

const TYPE_LABELS: Record<string, string> = {
  image: "画像",
  video: "動画",
  audio: "音声",
  file: "ファイル",
  sticker: "スタンプ",
  location: "位置",
};

const MEDIA_NOTES: Record<string, string> = {
  pending: "取得中",
  external: "外部",
  expired: "期限で消した",
  failed: "取れなかった",
  too_large: "大きくて残せない",
};

function describe(row: MessageRow): string {
  if (row.unsent === 1) return "[送信取り消し]";
  if (row.type === "text") return row.text ?? "";
  const label = TYPE_LABELS[row.type] ?? row.type;
  const detail = row.detail === null ? {} : (JSON.parse(row.detail) as Record<string, unknown>);
  const parts: string[] = [];
  if (row.type === "sticker" && Array.isArray(detail.keywords)) {
    parts.push((detail.keywords as string[]).slice(0, 3).join("・"));
  }
  if (row.type === "file" && typeof detail.fileName === "string") parts.push(detail.fileName);
  if (row.type === "location") {
    parts.push([detail.title, detail.address].filter((v) => typeof v === "string").join(" "));
  }
  if ((row.type === "video" || row.type === "audio") && typeof detail.duration === "number") {
    parts.push(`${Math.round(detail.duration / 1000)}秒`);
  }
  const note = row.media_status === null ? undefined : MEDIA_NOTES[row.media_status];
  if (note !== undefined) parts.push(`(${note})`);
  const body = parts.filter((p) => p !== "").join(" ");
  return body === "" ? `[${label}]` : `[${label}: ${body}]`;
}

export function toOutMessage(row: MessageRow): OutMessage {
  return {
    id: row.id,
    at: formatJst(row.at),
    from: row.user_id === null ? SELF_NAME : (row.display_name ?? "(名前不明)"),
    text: describe(row),
    ...(row.quoted_message_id !== null && { quotedId: row.quoted_message_id }),
    ...(row.media_status === "stored" && row.unsent === 0 && { mediaId: row.id }),
  };
}

export type ConversationRow = {
  id: string;
  kind: "user" | "group" | "room";
  name: string | null;
  allowed: number;
  joined: number;
  read_seq: number;
};

/** MCP から見える会話。1 対 1 はいつも、グループと複数人トークは許可したものだけ */
export function findConversation(db: Db, id: string): Promise<ConversationRow | undefined> {
  return get<ConversationRow>(
    db,
    `SELECT id, kind, name, allowed, joined, read_seq FROM conversations
     WHERE id = ? AND (kind = 'user' OR allowed = 1)`,
    id,
  );
}

/** 未読の数を数える SQL。自分 (このアカウント) が送ったものは数えない。引数は SQL の式 (? か列) */
function countUnread(conversationId: string, readSeq: string): string {
  return `SELECT count(*) FROM messages
          WHERE conversation_id = ${conversationId} AND seq > ${readSeq} AND user_id IS NOT NULL`;
}

export type ConversationSummary = Pick<ConversationRow, "id" | "kind" | "name" | "joined"> & {
  unread: number;
  /** 溜めて、呼ばれるのを待っている返事の数 (send.ts の delivery: queue) */
  queued: number;
  /** 最後のメッセージ。まだなければ undefined */
  last: MessageRow | undefined;
};

/**
 * MCP から見える会話の一覧に、未読の数と最後のメッセージを付けて、1 回の問い合わせで読む。
 * 会話ごとに問い合わせると、D1 への行き来が会話の数の 2 倍になる (docs/design.md の「CPU 時間」)
 */
export async function listConversations(db: Db, now: number): Promise<ConversationSummary[]> {
  const rows = await all<
    { c_id: string; c_kind: ConversationRow["kind"]; c_name: string | null; c_joined: number } & {
      c_unread: number;
      c_queued: number;
    } & { [K in keyof MessageRow]: MessageRow[K] | null }
  >(
    db,
    `SELECT c.id AS c_id, c.kind AS c_kind, c.name AS c_name, c.joined AS c_joined,
            (${countUnread("c.id", "c.read_seq")}) AS c_unread,
            (SELECT count(*) FROM sends s
             WHERE s.conversation_id = c.id AND s.status = 'queued' AND s.expires_at > ?) AS c_queued,
            ${MESSAGE_COLUMNS}
     FROM conversations c
     LEFT JOIN messages m ON m.seq = (SELECT max(seq) FROM messages WHERE conversation_id = c.id)
     LEFT JOIN members p ON p.user_id = m.user_id
     WHERE c.kind = 'user' OR c.allowed = 1`,
    now,
  );
  return rows.map(({ c_id, c_kind, c_name, c_joined, c_unread, c_queued, ...message }) => ({
    id: c_id,
    kind: c_kind,
    name: c_name,
    joined: c_joined,
    unread: c_unread,
    queued: c_queued,
    last: message.seq === null ? undefined : (message as MessageRow),
  }));
}

/** 未読の数。自分 (このアカウント) が送ったものは数えない */
export async function unreadCount(db: Db, conversation: ConversationRow): Promise<number> {
  const row = await get<{ n: number }>(
    db,
    `SELECT (${countUnread("?", "?")}) AS n`,
    conversation.id,
    conversation.read_seq,
  );
  return row?.n ?? 0;
}

export function latestMessage(db: Db, conversationId: string): Promise<MessageRow | undefined> {
  return get<MessageRow>(
    db,
    `${MESSAGE_SELECT} WHERE m.conversation_id = ? ORDER BY m.seq DESC LIMIT 1`,
    conversationId,
  );
}

export async function seqOf(
  db: Db,
  conversationId: string,
  messageId: string,
): Promise<number | undefined> {
  const row = await get<{ seq: number }>(
    db,
    "SELECT seq FROM messages WHERE conversation_id = ? AND id = ?",
    conversationId,
    messageId,
  );
  return row?.seq;
}

/**
 * グループで見かけた人 (発言したか、このアカウントがいる間に入った人)。
 * LINE はグループの全員の一覧を、認証済み・プレミアムのアカウントにしか返さない
 */
export function knownMembers(db: Db, conversationId: string) {
  return all<{ user_id: string; display_name: string | null }>(
    db,
    `SELECT user_id, display_name FROM members
     WHERE seen_in = ?
        OR user_id IN (SELECT user_id FROM messages WHERE conversation_id = ? AND user_id IS NOT NULL)
     ORDER BY display_name`,
    conversationId,
    conversationId,
  );
}
