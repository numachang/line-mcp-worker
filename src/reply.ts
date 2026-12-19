import { all, get, run } from "./db";
import type { Deps } from "./deps";
import {
  type ConversationRef,
  MAX_MESSAGES_PER_REQUEST,
  type Outgoing,
  type SentMessage,
  toLineMessages,
} from "./line";
import { type QueuedPayload, queuedCount, quotaStatus, recordSent } from "./send";

/*
 * 呼ばれたら返信で返す (docs/design.md の「溜めて、呼ばれたら返信で渡す」)。返信は月の通数に数えない。
 *
 * - 呼ばれた: グループと複数人トークでは、このアカウントへのメンション。1 対 1 では、届いたメッセージ
 * - 溜まっているもの (send_message の delivery: queue) を、古いものから、LINE のメッセージで 5 つまで渡す。
 *   渡しきれないときは 4 つまでにして、最後に「まだ N 件ある。もう一度呼んで」と添える
 * - 溜まっているものがなく、メンションだけ (ほかに何も書いていない) なら、今月の残りを返す (STATUS_REPLY)
 * - replyToken は 1 回だけ、受けてから 1 分ほどで切れるので保存しない。Webhook の中で、その場で使う
 * - 同じものを 2 度渡さないよう、渡す前に status を queued から sending に変えて取る。返信に失敗したら queued に
 *   戻し、MAX_ATTEMPTS 回失敗したら諦めて知らせる
 */

export type Call = "mention" | "bareMention" | "direct";

const MAX_ATTEMPTS = 3;

type Mentionee = { index?: number; length?: number; isSelf?: boolean };

/**
 * このメッセージで、このアカウントが呼ばれたか。グループではメンション (bareMention はメンションのほかに何もない)、
 * 1 対 1 ではいつも
 */
export function callOf(
  conversation: ConversationRef,
  text: string | undefined,
  mentionees: Mentionee[] | undefined,
): Call | undefined {
  if (conversation.kind === "user") return "direct";
  const self = (mentionees ?? []).filter((m) => m.isSelf === true);
  if (self.length === 0) return undefined;
  if (text === undefined) return "mention";
  let rest = text;
  for (const m of [...self].sort((a, b) => (b.index ?? 0) - (a.index ?? 0))) {
    if (m.index === undefined || m.length === undefined) return "mention";
    rest = rest.slice(0, m.index) + rest.slice(m.index + m.length);
  }
  return rest.trim() === "" ? "bareMention" : "mention";
}

type QueuedRow = { client_message_id: string; payload: string; attempts: number };

function outgoingOf(payload: QueuedPayload): Outgoing {
  return {
    text: payload.text,
    quoteToken: payload.quoteToken,
    mentions: payload.mentions,
    imageUrl: payload.image?.url,
  };
}

/** 呼ばれたときに返す。失敗してもメッセージの保存は止めない (ログに残す) */
export async function answerCall(
  deps: Deps,
  conversation: ConversationRef,
  replyToken: string,
  call: Call,
): Promise<void> {
  try {
    const delivered = await deliverQueued(deps, conversation, replyToken);
    if (!delivered && call === "bareMention" && deps.config.statusReply) {
      await replyStatus(deps, conversation, replyToken);
    }
  } catch (error) {
    console.error(`返信できない: ${conversation.id}`, error);
  }
}

/** 溜まっているものを返信で渡す。渡すものがなければ false */
async function deliverQueued(
  deps: Deps,
  conversation: ConversationRef,
  replyToken: string,
): Promise<boolean> {
  const { db } = deps;
  const rows = await all<QueuedRow>(
    db,
    `SELECT client_message_id, payload, attempts FROM sends
     WHERE conversation_id = ? AND status = 'queued' AND expires_at > ?
     ORDER BY requested_at, rowid LIMIT ?`,
    conversation.id,
    deps.now(),
    MAX_MESSAGES_PER_REQUEST + 1,
  );
  const queued = rows.map((row) => {
    const payload = JSON.parse(row.payload) as QueuedPayload;
    return {
      id: row.client_message_id,
      payload,
      count: toLineMessages(outgoingOf(payload)).length,
      attempts: row.attempts + 1,
    };
  });
  /** 古いものから、LINE のメッセージで budget に収まるだけ */
  const within = (budget: number) => {
    let total = 0;
    const out: typeof queued = [];
    for (const item of queued) {
      if (total + item.count > budget) break;
      out.push(item);
      total += item.count;
    }
    return out;
  };
  let chosen = within(MAX_MESSAGES_PER_REQUEST);
  // 渡しきれないなら、最後の 1 つを「まだある」の案内に空ける
  if (chosen.length < queued.length) chosen = within(MAX_MESSAGES_PER_REQUEST - 1);
  const picked: typeof queued = [];
  for (const item of chosen) {
    const claimed = await run(
      db,
      `UPDATE sends SET status = 'sending', attempts = attempts + 1
       WHERE client_message_id = ? AND status = 'queued'`,
      item.id,
    );
    if (claimed.changes > 0) picked.push(item);
  }
  if (picked.length === 0) return false;

  const left = await queuedCount(deps, conversation.id);
  const count = picked.reduce((n, p) => n + p.count, 0);
  const notice =
    left > 0 && count < MAX_MESSAGES_PER_REQUEST
      ? `まだ ${left} 件預かっています。続きは${conversation.kind === "user" ? "、またメッセージを送ってください" : "、もう一度メンションしてください"}。`
      : undefined;

  let sent: SentMessage[];
  try {
    sent = await deps.line.reply(replyToken, [
      ...picked.map((p) => outgoingOf(p.payload)),
      ...(notice === undefined ? [] : [{ text: notice }]),
    ]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const p of picked) {
      const giveUp = p.attempts >= MAX_ATTEMPTS;
      await run(
        db,
        "UPDATE sends SET status = ?, error = ? WHERE client_message_id = ? AND status = 'sending'",
        giveUp ? "failed" : "queued",
        message,
        p.id,
      );
      if (giveUp)
        void deps.notify(
          `溜めた返事を渡せなかった: ${await label(deps, conversation.id)}。${message}`,
        );
    }
    console.error(`溜めた返事を渡せない: ${conversation.id}`, error);
    return true;
  }

  let offset = 0;
  for (const p of picked) {
    const mine = sent.slice(offset, offset + p.count);
    offset += p.count;
    await run(
      db,
      `UPDATE sends SET status = 'sent', message_id = ?, sent_at = ?, error = NULL
       WHERE client_message_id = ?`,
      mine[0]?.id ?? null,
      deps.now(),
      p.id,
    );
    await recordSent(deps, conversation.id, p.payload, mine);
  }
  if (notice !== undefined) {
    await recordSent(deps, conversation.id, { display: notice }, sent.slice(offset));
  }
  return true;
}

/** 今月の残りを返信で返し、このアカウントの発言として残す */
async function replyStatus(deps: Deps, conversation: ConversationRef, replyToken: string) {
  const [quota, cost] = await Promise.all([deps.line.quota(), deps.line.memberCount(conversation)]);
  let text: string;
  if (quota.limit === null) {
    text = "今月の送信に上限はありません。";
  } else {
    const remaining = Math.max(0, quota.limit - quota.used);
    const { sendsLeft } = quotaStatus(deps.config.quotaWarn, remaining, cost);
    const where = conversation.kind === "group" ? "このグループ" : "このトーク";
    text =
      `今月の残りは ${remaining} 通です` +
      (conversation.kind === "user"
        ? "。"
        : ` (${where}へは 1 回 ${cost} 通で、あと ${sendsLeft ?? 0} 回)。`);
  }
  text += "預かっている返事はありません。";
  const sent = await deps.line.reply(replyToken, [{ text }]);
  await recordSent(deps, conversation.id, { display: text }, sent);
}

async function label(deps: Deps, conversationId: string): Promise<string> {
  return (
    (
      await get<{ name: string | null }>(
        deps.db,
        "SELECT name FROM conversations WHERE id = ?",
        conversationId,
      )
    )?.name ?? conversationId
  );
}

/** 本文の頭として見せる長さ */
const PREVIEW_CHARS = 40;

export type QueuedItem = {
  clientMessageId: string;
  conversationId: string;
  conversationName: string | null;
  /** 本文の頭 (メンションは @表示名)。本文がなければ undefined */
  preview: string | undefined;
  hasImage: boolean;
  queuedAt: number;
  expiresAt: number;
  /** 渡そうとして失敗した回数 */
  attempts: number;
};

/** 溜めて、まだ渡していないもの (渡している途中のものも)。古い順 */
export async function listQueued(deps: Deps, conversationId?: string): Promise<QueuedItem[]> {
  const rows = await all<{
    client_message_id: string;
    conversation_id: string;
    name: string | null;
    payload: string;
    requested_at: number;
    expires_at: number;
    attempts: number;
  }>(
    deps.db,
    `SELECT s.client_message_id, s.conversation_id, c.name, s.payload, s.requested_at, s.expires_at,
            s.attempts
     FROM sends s JOIN conversations c ON c.id = s.conversation_id
     WHERE s.delivery = 'reply' AND s.status IN ('queued', 'sending') AND s.expires_at > ?
       AND (? IS NULL OR s.conversation_id = ?)
     ORDER BY s.requested_at, s.rowid`,
    deps.now(),
    conversationId ?? null,
    conversationId ?? null,
  );
  return rows.map((row) => {
    const payload = JSON.parse(row.payload) as QueuedPayload;
    const chars = payload.display === undefined ? undefined : [...payload.display];
    return {
      clientMessageId: row.client_message_id,
      conversationId: row.conversation_id,
      conversationName: row.name,
      preview:
        chars === undefined
          ? undefined
          : chars.length > PREVIEW_CHARS
            ? `${chars.slice(0, PREVIEW_CHARS).join("")}…`
            : chars.join(""),
      hasImage: payload.image !== undefined,
      queuedAt: row.requested_at,
      expiresAt: row.expires_at,
      attempts: row.attempts,
    };
  });
}

/** 溜めたものを取り消す。まだ渡していなければ true */
export async function cancelQueued(deps: Deps, clientMessageId: string): Promise<boolean> {
  const row = await get<{ payload: string }>(
    deps.db,
    "SELECT payload FROM sends WHERE client_message_id = ? AND status = 'queued'",
    clientMessageId,
  );
  if (row === undefined) return false;
  const canceled = await run(
    deps.db,
    "UPDATE sends SET status = 'canceled' WHERE client_message_id = ? AND status = 'queued'",
    clientMessageId,
  );
  if (canceled.changes === 0) return false;
  await forgetImage(deps, row.payload);
  return true;
}

async function forgetImage(deps: Deps, payload: string) {
  const key = (JSON.parse(payload) as QueuedPayload).image?.key;
  if (key !== undefined) await deps.media.delete(key);
}

/**
 * 期限までに呼ばれず渡せなかったものを捨てて知らせる (jobs.ts)。
 * 渡している途中 (sending) のまま期限を過ぎたものは、渡せたか分からないので failed にして知らせる
 */
export async function expireQueued(deps: Deps) {
  const now = deps.now();
  const rows = await all<{
    client_message_id: string;
    conversation_id: string;
    status: string;
    payload: string;
  }>(
    deps.db,
    `SELECT client_message_id, conversation_id, status, payload FROM sends
     WHERE delivery = 'reply' AND status IN ('queued', 'sending') AND expires_at <= ?`,
    now,
  );
  for (const row of rows) {
    const next = row.status === "queued" ? "expired" : "failed";
    const updated = await run(
      deps.db,
      "UPDATE sends SET status = ? WHERE client_message_id = ? AND status = ?",
      next,
      row.client_message_id,
      row.status,
    );
    if (updated.changes === 0) continue;
    const where = await label(deps, row.conversation_id);
    if (next === "expired") {
      await forgetImage(deps, row.payload);
      void deps.notify(`溜めた返事を、呼ばれないまま期限で捨てた: ${where}`);
    } else {
      void deps.notify(`溜めた返事を渡せたか分からない (渡している途中で止まった): ${where}`);
    }
  }
}
