/*
 * LINE の Messaging API のうち、このサーバーが使うものだけ。テストでは偽物に差し替える。
 * SDK は Node のストリームに頼るので使わず、fetch で REST を直接呼ぶ。
 */

export type ConversationKind = "user" | "group" | "room";
export type ConversationRef = { kind: ConversationKind; id: string };

export type MessageContent = { data: ArrayBuffer; contentType: string } | "not_ready";

export type Mentionee = { type: "all" } | { type: "user"; userId: string };

export type SentMessage = { id: string; quoteToken: string | null };

/**
 * 送る 1 まとまり: テキスト (と引用、メンション) と画像。LINE のメッセージにすると、テキストと画像の 2 つまで。
 * mentions があれば textV2 で送る (text の {key} を mentions[key] に置き換える。text の中の { と } は {{ と }})。
 * imageUrl があれば、テキストのあとに画像を送る (元の画像とプレビューに同じ URL を渡す)
 */
export type Outgoing = {
  text?: string | undefined;
  quoteToken?: string | undefined;
  mentions?: Record<string, Mentionee> | undefined;
  imageUrl?: string | undefined;
};

/** 1 回の push や返信で送れる LINE のメッセージの数 */
export const MAX_MESSAGES_PER_REQUEST = 5;

/** まとまりを LINE のメッセージの形にする */
export function toLineMessages({ text, quoteToken, mentions, imageUrl }: Outgoing): unknown[] {
  const quote = quoteToken === undefined ? {} : { quoteToken };
  const messages: unknown[] = [];
  if (text !== undefined) {
    messages.push(
      mentions === undefined
        ? { type: "text", text, ...quote }
        : {
            type: "textV2",
            text,
            substitution: Object.fromEntries(
              Object.entries(mentions).map(([key, mentionee]) => [
                key,
                { type: "mention", mentionee },
              ]),
            ),
            ...quote,
          },
    );
  }
  if (imageUrl !== undefined) {
    messages.push({ type: "image", originalContentUrl: imageUrl, previewImageUrl: imageUrl });
  }
  return messages;
}

export interface LineApi {
  /** 会話の中の人の表示名。取れなければ null (友だちでない、退出したなど) */
  displayName(conversation: ConversationRef, userId: string): Promise<string | null>;
  /** グループの名前。1 対 1 なら相手の表示名。複数人トークは名前がないので null */
  conversationName(conversation: ConversationRef): Promise<string | null>;
  /** 画像・動画・音声・ファイルの中身。動画と音声は変換が終わるまで not_ready */
  messageContent(messageId: string, type: string): Promise<MessageContent>;
  leave(conversation: ConversationRef): Promise<void>;
  /** 今月の送信の上限 (上限なしなら null) と使った数 */
  quota(): Promise<{ limit: number | null; used: number }>;
  /** グループと複数人トークの人数 (LINE が返す数。1 回送るとこの数だけ通数が減る)。1 対 1 なら 1 */
  memberCount(conversation: ConversationRef): Promise<number>;
  /**
   * テキストと画像を push で送る (1 回の push は、メッセージの数によらず人数分の通数を使う)。
   * retryKey (UUID) は LINE の X-Line-Retry-Key。同じキーをもう一度送ると LINE は送らずに 409 を返すので、
   * そのときは alreadySent にする。
   * 結果の sent は、送ったメッセージを送った順に (テキスト、画像)
   */
  push(
    input: Outgoing & { to: string; retryKey: string },
  ): Promise<{ sent: SentMessage[] } | "alreadySent">;
  /**
   * Webhook の replyToken で返信する (月の通数に数えない)。replyToken は 1 回だけ、受けてから 1 分ほどで切れる。
   * まとまりは送る順に並べ、LINE のメッセージにして合わせて MAX_MESSAGES_PER_REQUEST まで。
   * 結果は、送ったメッセージを送った順に
   */
  reply(replyToken: string, items: Outgoing[]): Promise<SentMessage[]>;
  /** その会話の、token のメッセージまでを LINE で既読にする (Webhook の markAsReadToken) */
  markAsRead(markAsReadToken: string): Promise<void>;
}

const API = "https://api.line.me/v2/bot";

/** push と返信の応答の sentMessages (送った順)。数が合わなければ失敗にする */
async function sentMessages(response: Response, count: number): Promise<SentMessage[]> {
  const { sentMessages } = (await response.json()) as {
    sentMessages?: { id: string; quoteToken?: string }[];
  };
  if (sentMessages === undefined || sentMessages.length !== count) {
    throw new Error("LINE が送ったメッセージを返さなかった");
  }
  return sentMessages.map((m) => ({ id: m.id, quoteToken: m.quoteToken ?? null }));
}
const DATA_API = "https://api-data.line.me/v2/bot";

export class LineError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function createLineApi(channelAccessToken: string): LineApi {
  const call = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const response = await fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${channelAccessToken}`, ...init.headers },
    });
    if (!response.ok) {
      const body = (await response.text()).slice(0, 500);
      throw new LineError(response.status, `LINE ${response.status}: ${url} ${body}`);
    }
    return response;
  };
  const json = async <T>(url: string): Promise<T> => (await (await call(url)).json()) as T;
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    call(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  /** 相手がいない・友だちでないなどで取れないときは null */
  const orNull = async <T>(load: () => Promise<T>): Promise<T | null> => {
    try {
      return await load();
    } catch (error) {
      if (error instanceof LineError && (error.status === 404 || error.status === 400)) return null;
      throw error;
    }
  };
  const id = encodeURIComponent;

  return {
    async displayName(conversation, userId) {
      const url =
        conversation.kind === "group"
          ? `${API}/group/${id(conversation.id)}/member/${id(userId)}`
          : conversation.kind === "room"
            ? `${API}/room/${id(conversation.id)}/member/${id(userId)}`
            : `${API}/profile/${id(userId)}`;
      return (await orNull(() => json<{ displayName: string }>(url)))?.displayName ?? null;
    },

    async conversationName(conversation) {
      if (conversation.kind === "room") return null;
      if (conversation.kind === "group") {
        const summary = await orNull(() =>
          json<{ groupName: string }>(`${API}/group/${id(conversation.id)}/summary`),
        );
        return summary?.groupName ?? null;
      }
      const profile = await orNull(() =>
        json<{ displayName: string }>(`${API}/profile/${id(conversation.id)}`),
      );
      return profile?.displayName ?? null;
    },

    async messageContent(messageId, type) {
      if (type === "video" || type === "audio") {
        const { status } = await json<{ status: string }>(
          `${DATA_API}/message/${id(messageId)}/content/transcoding`,
        );
        if (status === "processing") return "not_ready";
        if (status === "failed") throw new Error(`LINE の変換に失敗した: ${messageId}`);
      }
      const response = await call(`${DATA_API}/message/${id(messageId)}/content`);
      return {
        data: await response.arrayBuffer(),
        contentType: response.headers.get("content-type") ?? "application/octet-stream",
      };
    },

    async leave(conversation) {
      if (conversation.kind === "user") return;
      await call(`${API}/${conversation.kind}/${id(conversation.id)}/leave`, { method: "POST" });
    },

    async quota() {
      const [quota, consumption] = await Promise.all([
        json<{ type: string; value?: number }>(`${API}/message/quota`),
        json<{ totalUsage: number }>(`${API}/message/quota/consumption`),
      ]);
      return {
        limit: quota.type === "limited" ? (quota.value ?? 0) : null,
        used: consumption.totalUsage,
      };
    },

    async memberCount(conversation) {
      if (conversation.kind === "user") return 1;
      const { count } = await json<{ count: number }>(
        `${API}/${conversation.kind}/${id(conversation.id)}/members/count`,
      );
      return count;
    },

    async push({ to, retryKey, ...outgoing }) {
      const messages = toLineMessages(outgoing);
      try {
        const response = await post(
          `${API}/message/push`,
          { to, messages },
          { "x-line-retry-key": retryKey },
        );
        return { sent: await sentMessages(response, messages.length) };
      } catch (error) {
        if (error instanceof LineError && error.status === 409) return "alreadySent";
        throw error;
      }
    },

    async reply(replyToken, items) {
      const messages = items.flatMap(toLineMessages);
      if (messages.length > MAX_MESSAGES_PER_REQUEST) {
        throw new Error(`1 回の返信は ${MAX_MESSAGES_PER_REQUEST} メッセージまで`);
      }
      const response = await post(`${API}/message/reply`, { replyToken, messages });
      return sentMessages(response, messages.length);
    },

    async markAsRead(markAsReadToken) {
      await post(`${API}/chat/markAsRead`, { markAsReadToken });
    },
  };
}
