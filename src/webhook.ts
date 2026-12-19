import { get, run } from "./db";
import type { Deps } from "./deps";
import type { ConversationRef } from "./line";
import { answerCall, callOf } from "./reply";

/*
 * LINE の Webhook を受けて保存する (docs/design.md の「Webhook で受けて保存する」)。
 *
 * - 署名を確かめてから読む。同じ webhookEventId は 1 度だけ扱う (再配送で同じイベントが来る)
 * - 1 対 1 の会話はいつも保存する。グループと複数人トークは、許可したもの (conversations.allowed) だけ。
 *   許可していないグループに招待されたら、何も保存せずに知らせる (CLI で許可するか退出する)
 * - replyToken は保存しない。このアカウントが呼ばれたら (グループでのメンション、1 対 1 で届いたメッセージ)、
 *   その場で使って、溜めた返事か今月の残りを返す (reply.ts)
 * - 名前とメディアの取得は時間がかかるので、ここでは印だけ付け、jobs.ts があとで取る
 * - このアカウントに話しかけられたら知らせる (noticeIfAddressed)。AI は自分から読みに来ないと気づかないので。
 *   AI が自分で見に来るなら要らないので、NOTIFY_ADDRESSED=off で止められる
 */

type Source =
  | { type: "user"; userId: string }
  | { type: "group"; groupId: string; userId?: string }
  | { type: "room"; roomId: string; userId?: string };

type LineMessage = {
  id: string;
  type: string;
  text?: string;
  quotedMessageId?: string;
  quoteToken?: string;
  markAsReadToken?: string;
  contentProvider?: { type: string };
  fileName?: string;
  fileSize?: number;
  duration?: number;
  title?: string;
  address?: string;
  latitude?: number;
  longitude?: number;
  packageId?: string;
  stickerId?: string;
  keywords?: string[];
  imageSet?: { id: string; index?: number; total?: number };
  /** テキストのメンション。isSelf はこのアカウントへのメンション。index と length は本文の中の場所 */
  mention?: {
    mentionees?: { type: string; isSelf?: boolean; index?: number; length?: number }[];
  };
};

type LineEvent = {
  type: string;
  webhookEventId: string;
  timestamp: number;
  /** 返信に使う。1 回だけ、受けてから 1 分ほどで切れる */
  replyToken?: string;
  source?: Source;
  message?: LineMessage;
  unsend?: { messageId: string };
  joined?: { members: Source[] };
};

const MEDIA_TYPES = new Set(["image", "video", "audio", "file"]);

export function conversationOf(source: Source | undefined): ConversationRef | undefined {
  if (source === undefined) return undefined;
  if (source.type === "group") return { kind: "group", id: source.groupId };
  if (source.type === "room") return { kind: "room", id: source.roomId };
  return { kind: "user", id: source.userId };
}

/** X-Line-Signature (本文の HMAC-SHA256 を base64 にしたもの) を、比べる時間が一定の verify で確かめる */
async function validSignature(body: string, secret: string, signature: string): Promise<boolean> {
  let expected: Uint8Array;
  try {
    expected = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, expected, encoder.encode(body));
}

/** @returns HTTP のステータス */
export async function handleWebhook(
  deps: Deps,
  body: string,
  signature: string | undefined,
): Promise<number> {
  if (
    signature === undefined ||
    !(await validSignature(body, deps.config.lineChannelSecret, signature))
  ) {
    return 401;
  }
  let events: LineEvent[];
  try {
    events = (JSON.parse(body) as { events?: LineEvent[] }).events ?? [];
  } catch {
    return 400;
  }
  for (const event of events) {
    try {
      await handleEvent(deps, event);
    } catch (error) {
      // 1 つのイベントで失敗しても、ほかは保存する。200 を返すと LINE は送り直さないので、ログに残す
      console.error(`イベントを保存できない: ${event.webhookEventId} (${event.type})`, error);
    }
  }
  return 200;
}

async function handleEvent(deps: Deps, event: LineEvent) {
  const { db } = deps;
  const now = deps.now();
  const conversation = conversationOf(event.source);
  if (conversation !== undefined) {
    await run(
      db,
      "INSERT INTO conversations (id, kind, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      conversation.id,
      conversation.kind,
      now,
    );
  }
  const keep = conversation !== undefined && (await isKept(deps, conversation));

  const inserted = await run(
    db,
    `INSERT INTO events (id, type, occurred_at, received_at, payload) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    event.webhookEventId,
    event.type,
    event.timestamp,
    now,
    keep ? JSON.stringify(event) : null,
  );
  if (inserted.changes === 0) return;
  if (conversation === undefined) return;

  switch (event.type) {
    case "message":
      if (keep && event.message !== undefined) await saveMessage(deps, event, conversation);
      break;
    case "unsend":
      if (event.unsend !== undefined) await forgetMessage(deps, event.unsend.messageId);
      break;
    case "join":
    case "follow":
      await run(db, "UPDATE conversations SET joined = 1 WHERE id = ?", conversation.id);
      if (!keep) {
        void deps.notify(
          `許可していない${conversation.kind === "group" ? "グループ" : "複数人トーク"}に招待された (${conversation.id})。` +
            "発言は保存しない。使うなら conversations:allow、要らなければ conversations:leave",
        );
      }
      break;
    case "leave":
    case "unfollow":
      await run(db, "UPDATE conversations SET joined = 0 WHERE id = ?", conversation.id);
      break;
    case "memberJoined":
      if (keep) {
        for (const member of event.joined?.members ?? []) {
          if (member.type === "user") await rememberMember(deps, member.userId, conversation.id);
        }
      }
      break;
  }
}

async function isKept(deps: Deps, conversation: ConversationRef): Promise<boolean> {
  if (conversation.kind === "user") return true;
  const row = await get<{ allowed: number }>(
    deps.db,
    "SELECT allowed FROM conversations WHERE id = ?",
    conversation.id,
  );
  return row?.allowed === 1;
}

async function rememberMember(deps: Deps, userId: string, conversationId: string) {
  await run(
    deps.db,
    "INSERT INTO members (user_id, seen_in) VALUES (?, ?) ON CONFLICT DO NOTHING",
    userId,
    conversationId,
  );
}

async function saveMessage(deps: Deps, event: LineEvent, conversation: ConversationRef) {
  const message = event.message as LineMessage;
  const userId = event.source?.userId;
  if (userId !== undefined) await rememberMember(deps, userId, conversation.id);

  const media = MEDIA_TYPES.has(message.type);
  const inserted = await run(
    deps.db,
    `INSERT INTO messages (id, event_id, conversation_id, user_id, at, type, text, detail,
       quoted_message_id, quote_token, mark_as_read_token, media_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    message.id,
    event.webhookEventId,
    conversation.id,
    userId ?? null,
    event.timestamp,
    message.type,
    message.text ?? null,
    detailOf(message),
    message.quotedMessageId ?? null,
    message.quoteToken ?? null,
    message.markAsReadToken ?? null,
    media ? (message.contentProvider?.type === "external" ? "external" : "pending") : null,
  );
  if (inserted.changes > 0 && userId !== undefined) {
    // 返信は replyToken が切れる前に。知らせより先にする
    const call = callOf(conversation, message.text, message.mention?.mentionees);
    if (call !== undefined && event.replyToken !== undefined) {
      await answerCall(deps, conversation, event.replyToken, call);
    }
    if (deps.config.notifyAddressed) await noticeIfAddressed(deps, message, conversation, userId);
  }
}

/**
 * このアカウントに話しかけられたら知らせる。本文は知らせない (知らせの先は Discord などの外のサービスなので)。
 * - 1 対 1: 未読がなかった会話に届いたときだけ (続けて届いても 1 度だけ)
 * - グループ: このアカウントがメンションされたか、このアカウントの発言を引用して返されたとき
 */
async function noticeIfAddressed(
  deps: Deps,
  message: LineMessage,
  conversation: ConversationRef,
  userId: string,
) {
  let what: string | undefined;
  if (conversation.kind === "user") {
    const unread = await get<{ n: number }>(
      deps.db,
      `SELECT count(*) AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE m.conversation_id = ? AND m.seq > c.read_seq AND m.user_id IS NOT NULL`,
      conversation.id,
    );
    if (unread?.n === 1) what = "1 対 1 で話しかけられた";
  } else if (message.mention?.mentionees?.some((m) => m.isSelf === true)) {
    what = "メンションされた";
  } else if (message.quotedMessageId !== undefined) {
    const quoted = await get(
      deps.db,
      "SELECT 1 FROM messages WHERE id = ? AND conversation_id = ? AND user_id IS NULL",
      message.quotedMessageId,
      conversation.id,
    );
    if (quoted !== undefined) what = "このアカウントの発言に返された";
  }
  if (what === undefined) return;
  const names = await get<{ conversation: string | null; sender: string | null }>(
    deps.db,
    `SELECT (SELECT name FROM conversations WHERE id = ?) AS conversation,
            (SELECT display_name FROM members WHERE user_id = ?) AS sender`,
    conversation.id,
    userId,
  );
  const sender = names?.sender ?? "(名前不明)";
  const where = conversation.kind === "user" ? "" : `「${names?.conversation ?? "(名前不明)"}」で`;
  await deps.notify(`${where}${what}: ${sender} (${conversation.id})`);
}

/** 種類ごとの、本文以外に残すもの */
function detailOf(message: LineMessage): string | null {
  const pick = (value: Record<string, unknown>) => {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return entries.length === 0 ? null : JSON.stringify(Object.fromEntries(entries));
  };
  switch (message.type) {
    case "file":
      return pick({ fileName: message.fileName, fileSize: message.fileSize });
    case "video":
    case "audio":
      return pick({ duration: message.duration });
    case "location":
      return pick({
        title: message.title,
        address: message.address,
        latitude: message.latitude,
        longitude: message.longitude,
      });
    case "sticker":
      return pick({ keywords: message.keywords?.slice(0, 5) });
    case "image":
      return message.imageSet === undefined ? null : pick({ imageSet: message.imageSet });
    default:
      return null;
  }
}

/** 送信が取り消されたメッセージの中身を消し、取り消されたことだけを残す */
async function forgetMessage(deps: Deps, messageId: string) {
  const row = await get<{ event_id: string | null; media_status: string | null; key: string }>(
    deps.db,
    "SELECT event_id, media_status, coalesce(media_key, id) AS key FROM messages WHERE id = ?",
    messageId,
  );
  if (row === undefined) return;
  await run(
    deps.db,
    `UPDATE messages SET unsent = 1, text = NULL, detail = NULL, quote_token = NULL,
       media_status = CASE WHEN media_status IS NULL THEN NULL ELSE 'unsent' END,
       media_type = NULL, media_size = NULL
     WHERE id = ?`,
    messageId,
  );
  if (row.event_id !== null) {
    await run(deps.db, "UPDATE events SET payload = NULL WHERE id = ?", row.event_id);
  }
  if (row.media_status === "stored") await deps.media.delete(row.key);
}
