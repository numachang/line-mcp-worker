import { type Db, get, run } from "./db";
import type { Deps } from "./deps";
import { type PreparedImage, prepareImage } from "./images";
import type { ConversationKind, Mentionee, SentMessage } from "./line";
import { knownMembers } from "./messages";

/*
 * このアカウントとして送る (docs/design.md の「送信の守り」)。送る前に利用者に確かめるのは MCP のクライアント
 * (AI エージェント) の役目で、ここは誤って送ったときの害を小さくする守りだけを持つ。
 *
 * 1. 許可した会話 (conversations.allowed) にだけ送る
 * 2. clientMessageId (UUID) で冪等にする。LINE の X-Line-Retry-Key にも同じ値を渡すので、応答を受け取れずに
 *    やり直しても、LINE が 2 度は送らない
 * 3. 1 時間に送れる回数に上限を置く
 * 4. 今月の残りが足りなければ送らない。グループは 1 回で人数分を使う。送ったあとの残りが少なければ知らせる
 * 5. 本文に置換文字 (U+FFFD) があれば送らない。UTF-8 でない本文が届いて化けたもので、送ると取り消せない
 * 本文の {@<userId>} と {@all} は、LINE のメンション (textV2) にして送る。メンションできるのは、グループで
 * 見かけた人だけ (messages.ts の knownMembers)
 * 画像は、本文のあとに同じ push で送る (images.ts。1 回の push は、メッセージの数によらず人数分の通数)
 * 断ったときと失敗したときは知らせる (NOTIFY_WEBHOOK)
 *
 * delivery が queue なら、すぐには送らずに溜めておき、次にこのアカウントが呼ばれたとき (グループでのメンション、
 * 1 対 1 で届いたメッセージ) に、そのイベントの replyToken で返信して渡す (reply.ts)。返信は月の通数に数えない。
 * 守りは 1 から 5 まで同じ (4 の通数は使わないので見ない)。QUEUE_TTL_MS のうちに呼ばれなければ捨てる
 */

/** 溜めたものを渡せる間 */
export const QUEUE_TTL_MS = 24 * 60 * 60 * 1000;

/** push ですぐ送るか、溜めておいて次に呼ばれたときに返信で渡すか */
export type Delivery = "push" | "queue";

export type SendInput = {
  conversationId: string;
  text?: string | undefined;
  clientMessageId: string;
  quoteMessageId?: string | undefined;
  /** 送る画像の URL (https の JPEG か PNG) */
  imageUrl?: string | undefined;
  /** 送る画像: 届いた画像の mediaId */
  imageMediaId?: string | undefined;
  /** 既定は push */
  delivery?: Delivery | undefined;
};

export type SendRefusal =
  | "empty_message"
  | "image_conflict"
  | "image_not_found"
  | "image_unavailable"
  | "image_too_large"
  | "image_type_not_supported"
  | "quote_needs_text"
  | "conversation_not_allowed"
  | "garbled_text"
  | "mention_not_allowed"
  | "mention_not_found"
  | "idempotency_conflict"
  | "quoted_message_not_found"
  | "rate_limited"
  | "quota_exceeded"
  | "send_failed";

export type SendResult =
  | {
      sent: true;
      messageId: string | null;
      duplicate: boolean;
      cost: number;
      quotaRemaining: number | null;
      /** 残りが QUOTA_WARN を下回った */
      quotaLow: boolean;
      /** 同じ会話に、あと何回送れるか */
      sendsLeft?: number;
      /** 画像も送ったときの、画像のメッセージの id */
      imageMessageId?: string;
    }
  | {
      sent: false;
      queued: true;
      clientMessageId: string;
      duplicate: boolean;
      /** これを過ぎても呼ばれなければ捨てる (ミリ秒) */
      expiresAt: number;
      /** この会話に溜まっている数 (これを含む) */
      queuedInConversation: number;
    }
  | { sent: false; queued?: undefined; code: SendRefusal; message: string };

/** 溜めたものを渡すのに要るもの (sends.payload の JSON) */
export type QueuedPayload = {
  /** LINE に渡す本文 (メンションがあれば textV2 の形) */
  text?: string;
  mentions?: Record<string, Mentionee>;
  /** 保存して読み返すときの本文 */
  display?: string;
  quoteToken?: string;
  quoteMessageId?: string;
  image?: PreparedImage;
};

const HOUR_MS = 60 * 60 * 1000;
const MENTION = /\{@(all|U[0-9a-f]{32})\}/g;

type Rendered = {
  /** LINE に渡す本文。メンションがあれば textV2 の形 ({m0}、{{ と }}) */
  text: string;
  mentions?: Record<string, Mentionee>;
  /** 保存して読み返すときの本文 (メンションは @表示名) */
  display: string;
};

/** 本文のメンションを textV2 の形にする。知らない人なら、その userId を返す */
async function renderMentions(
  db: Db,
  conversationId: string,
  text: string,
): Promise<Rendered | { unknown: string }> {
  const matches = [...text.matchAll(MENTION)];
  if (matches.length === 0) return { text, display: text };
  const names = new Map(
    (await knownMembers(db, conversationId)).map((m) => [m.user_id, m.display_name ?? "メンバー"]),
  );
  const escapeBraces = (part: string) => part.replace(/[{}]/g, (c) => c + c);
  const keys = new Map<string, string>();
  let out = "";
  let display = "";
  let last = 0;
  for (const match of matches) {
    const target = match[1] as string;
    const name = target === "all" ? "all" : names.get(target);
    if (name === undefined) return { unknown: target };
    let key = keys.get(target);
    if (key === undefined) {
      key = `m${keys.size}`;
      keys.set(target, key);
    }
    const before = text.slice(last, match.index);
    out += `${escapeBraces(before)}{${key}}`;
    display += `${before}@${name}`;
    last = match.index + match[0].length;
  }
  const rest = text.slice(last);
  return {
    text: out + escapeBraces(rest),
    display: display + rest,
    mentions: Object.fromEntries(
      [...keys].map(([target, key]): [string, Mentionee] => [
        key,
        target === "all" ? { type: "all" } : { type: "user", userId: target },
      ]),
    ),
  };
}

/** 残りが少ないか (warn を下回ったか) と、1 回 cost 通の会話にあと何回送れるか */
export function quotaStatus(
  warn: number,
  remaining: number | null,
  cost?: number,
): { low: boolean; warnBelow: number; sendsLeft?: number } {
  if (remaining === null) return { low: false, warnBelow: warn };
  return {
    low: remaining < warn,
    warnBelow: warn,
    ...(cost !== undefined && cost > 0 && { sendsLeft: Math.floor(remaining / cost) }),
  };
}

type SendRow = {
  conversation_id: string;
  text: string;
  image: string | null;
  delivery: "push" | "reply";
  status: "sending" | "sent" | "failed" | "queued" | "expired" | "canceled";
  message_id: string | null;
  cost: number;
  expires_at: number | null;
};

/**
 * 送ったもの (テキストと画像) を、このアカウントの発言 (user_id が NULL) として残す。
 * sent は、送ったメッセージを送った順に (テキスト、画像)
 */
export async function recordSent(
  deps: Deps,
  conversationId: string,
  payload: Pick<QueuedPayload, "display" | "quoteMessageId" | "image">,
  sent: SentMessage[],
) {
  const textSent = payload.display === undefined ? undefined : sent[0];
  const imageSent = payload.image === undefined ? undefined : sent[sent.length - 1];
  if (textSent !== undefined) {
    await run(
      deps.db,
      `INSERT INTO messages (id, conversation_id, user_id, at, type, text, quoted_message_id, quote_token)
       VALUES (?, ?, NULL, ?, 'text', ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      textSent.id,
      conversationId,
      deps.now(),
      payload.display ?? null,
      payload.quoteMessageId ?? null,
      textSent.quoteToken,
    );
  }
  if (imageSent !== undefined && payload.image !== undefined) {
    await run(
      deps.db,
      `INSERT INTO messages (id, conversation_id, user_id, at, type, quote_token,
         media_status, media_type, media_size, media_stored_at, media_key)
       VALUES (?, ?, NULL, ?, 'image', ?, 'stored', ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      imageSent.id,
      conversationId,
      deps.now(),
      imageSent.quoteToken,
      payload.image.contentType,
      payload.image.size,
      deps.now(),
      payload.image.key,
    );
  }
  return { textSent, imageSent };
}

/** その会話に溜まっていて、まだ渡せるものの数 */
export async function queuedCount(deps: Deps, conversationId: string): Promise<number> {
  return (
    (
      await get<{ n: number }>(
        deps.db,
        "SELECT count(*) AS n FROM sends WHERE conversation_id = ? AND status = 'queued' AND expires_at > ?",
        conversationId,
        deps.now(),
      )
    )?.n ?? 0
  );
}

export async function sendMessage(deps: Deps, input: SendInput): Promise<SendResult> {
  const { db } = deps;
  const conversation = await get<{ id: string; kind: ConversationKind; name: string | null }>(
    db,
    "SELECT id, kind, name FROM conversations WHERE id = ? AND allowed = 1 AND joined = 1",
    input.conversationId,
  );
  const label = conversation?.name ?? input.conversationId;
  const refuse = (code: SendRefusal, message: string): SendResult => {
    void deps.notify(`送らなかった (${code}): ${label}。${message}`);
    return { sent: false, code, message };
  };
  if (conversation === undefined) {
    return refuse("conversation_not_allowed", "送り先として許可していない会話");
  }
  const { text } = input;
  if (input.imageUrl !== undefined && input.imageMediaId !== undefined) {
    return refuse("image_conflict", "imageUrl と imageMediaId は片方だけ");
  }
  const imageSource =
    input.imageUrl ?? (input.imageMediaId === undefined ? null : `media:${input.imageMediaId}`);
  if (text === undefined && imageSource === null) {
    return refuse("empty_message", "本文か画像 (imageUrl か imageMediaId) が要る");
  }
  if (text?.includes("\uFFFD")) {
    return refuse("garbled_text", "本文が文字化けしている (UTF-8 で送り直す)");
  }
  if (input.quoteMessageId !== undefined && text === undefined) {
    return refuse("quote_needs_text", "引用して返すには本文が要る");
  }
  const rendered = text === undefined ? undefined : await renderMentions(db, conversation.id, text);
  if (rendered !== undefined && "unknown" in rendered) {
    return refuse(
      "mention_not_found",
      `メンションする人 (${rendered.unknown}) をこのグループで見かけていない。list_members の userId を使う`,
    );
  }
  if (rendered?.mentions !== undefined && conversation.kind === "user") {
    return refuse("mention_not_allowed", "1 対 1 の会話ではメンションできない");
  }

  const delivery = input.delivery ?? "push";
  const previous = await get<SendRow>(
    db,
    `SELECT conversation_id, text, image, delivery, status, message_id, cost, expires_at FROM sends
     WHERE client_message_id = ?`,
    input.clientMessageId,
  );
  if (
    previous !== undefined &&
    (previous.conversation_id !== input.conversationId ||
      previous.text !== (text ?? "") ||
      previous.image !== imageSource ||
      previous.delivery !== (delivery === "queue" ? "reply" : "push"))
  ) {
    return refuse(
      "idempotency_conflict",
      "同じ clientMessageId で、別の宛先か本文か画像か送り方が送られた",
    );
  }
  if (previous?.status === "expired" || previous?.status === "canceled") {
    return refuse(
      "idempotency_conflict",
      "この clientMessageId で溜めたものは、期限が切れたか取り消した。送り直すなら新しい UUID で",
    );
  }
  if (
    previous?.delivery === "reply" &&
    (previous.status === "queued" || previous.status === "sending")
  ) {
    return {
      sent: false,
      queued: true,
      clientMessageId: input.clientMessageId,
      duplicate: true,
      expiresAt: previous.expires_at ?? 0,
      queuedInConversation: await queuedCount(deps, conversation.id),
    };
  }
  if (previous?.status === "sent") {
    return {
      sent: true,
      messageId: previous.message_id,
      duplicate: true,
      cost: previous.cost,
      quotaRemaining: null,
      quotaLow: false,
    };
  }

  let quoteToken: string | undefined;
  if (input.quoteMessageId !== undefined) {
    quoteToken =
      (
        await get<{ quote_token: string | null }>(
          db,
          "SELECT quote_token FROM messages WHERE id = ? AND conversation_id = ? AND unsent = 0",
          input.quoteMessageId,
          input.conversationId,
        )
      )?.quote_token ?? undefined;
    if (quoteToken === undefined) {
      return refuse("quoted_message_not_found", "引用するメッセージがない");
    }
  }

  const now = deps.now();
  const recent =
    (
      await get<{ n: number }>(
        db,
        `SELECT count(*) AS n FROM sends
       WHERE requested_at > ? AND status IN ('sending', 'sent', 'queued') AND client_message_id != ?`,
        now - HOUR_MS,
        input.clientMessageId,
      )
    )?.n ?? 0;
  if (recent >= deps.config.sendsPerHour) {
    return refuse("rate_limited", `1 時間に ${deps.config.sendsPerHour} 回まで`);
  }

  if (delivery === "queue") {
    let image: PreparedImage | undefined;
    if (imageSource !== null) {
      const prepared = await prepareImage(deps, input);
      if ("code" in prepared) return refuse(prepared.code, prepared.message);
      image = prepared;
    }
    const payload: QueuedPayload = {
      ...(rendered !== undefined && {
        text: rendered.text,
        display: rendered.display,
        ...(rendered.mentions !== undefined && { mentions: rendered.mentions }),
      }),
      ...(quoteToken !== undefined && { quoteToken }),
      ...(input.quoteMessageId !== undefined && { quoteMessageId: input.quoteMessageId }),
      ...(image !== undefined && { image }),
    };
    const expiresAt = now + QUEUE_TTL_MS;
    await run(
      db,
      `INSERT INTO sends (client_message_id, conversation_id, text, image, delivery, status, cost,
         requested_at, payload, expires_at)
       VALUES (?, ?, ?, ?, 'reply', 'queued', 0, ?, ?, ?)
       ON CONFLICT (client_message_id) DO UPDATE SET status = 'queued', error = NULL, attempts = 0,
         requested_at = excluded.requested_at, payload = excluded.payload,
         expires_at = excluded.expires_at`,
      input.clientMessageId,
      input.conversationId,
      text ?? "",
      imageSource,
      now,
      JSON.stringify(payload),
      expiresAt,
    );
    return {
      sent: false,
      queued: true,
      clientMessageId: input.clientMessageId,
      duplicate: false,
      expiresAt,
      queuedInConversation: await queuedCount(deps, conversation.id),
    };
  }

  const [quota, cost] = await Promise.all([deps.line.quota(), deps.line.memberCount(conversation)]);
  const remainingAfter = quota.limit === null ? null : quota.limit - quota.used - cost;
  if (remainingAfter !== null && remainingAfter < 0) {
    return refuse(
      "quota_exceeded",
      `今月の残りが足りない (残り ${remainingAfter + cost} 通、1 回で ${cost} 通分)`,
    );
  }

  let image: PreparedImage | undefined;
  if (imageSource !== null) {
    const prepared = await prepareImage(deps, input);
    if ("code" in prepared) return refuse(prepared.code, prepared.message);
    image = prepared;
  }

  await run(
    db,
    `INSERT INTO sends (client_message_id, conversation_id, text, image, status, cost, requested_at)
     VALUES (?, ?, ?, ?, 'sending', ?, ?)
     ON CONFLICT (client_message_id) DO UPDATE SET status = 'sending', error = NULL`,
    input.clientMessageId,
    input.conversationId,
    text ?? "",
    imageSource,
    cost,
    now,
  );

  let pushed: Awaited<ReturnType<Deps["line"]["push"]>>;
  try {
    pushed = await deps.line.push({
      to: conversation.id,
      text: rendered?.text,
      retryKey: input.clientMessageId,
      quoteToken,
      mentions: rendered?.mentions,
      imageUrl: image?.url,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await run(
      db,
      "UPDATE sends SET status = 'failed', error = ? WHERE client_message_id = ?",
      message,
      input.clientMessageId,
    );
    return refuse("send_failed", message);
  }

  const sent = pushed === "alreadySent" ? [] : pushed.sent;
  const messageId = sent[0]?.id ?? null;
  await run(
    db,
    "UPDATE sends SET status = 'sent', message_id = ?, sent_at = ? WHERE client_message_id = ?",
    messageId,
    deps.now(),
    input.clientMessageId,
  );
  const { imageSent } = await recordSent(
    deps,
    conversation.id,
    {
      ...(rendered !== undefined && { display: rendered.display }),
      ...(input.quoteMessageId !== undefined && { quoteMessageId: input.quoteMessageId }),
      ...(image !== undefined && { image }),
    },
    sent,
  );
  const status = quotaStatus(deps.config.quotaWarn, remainingAfter, cost);
  if (status.low) {
    void deps.notify(`送った: ${label}。今月の残りは ${remainingAfter} 通`);
  }
  return {
    sent: true,
    messageId,
    duplicate: pushed === "alreadySent",
    cost,
    quotaRemaining: remainingAfter,
    quotaLow: status.low,
    ...(status.sendsLeft !== undefined && { sendsLeft: status.sendsLeft }),
    ...(imageSent !== undefined && { imageMessageId: imageSent.id }),
  };
}
