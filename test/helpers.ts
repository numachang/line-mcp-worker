import { createHmac } from "node:crypto";
import { app } from "../src/app";
import type { Config } from "../src/config";
import { type Deps, d1Media, type MediaStore } from "../src/deps";
import type { LineApi } from "../src/line";
import { createTestD1 } from "./d1";

export const SECRET = "test-secret";
export const GROUP = "C0123456789abcdef";
export const MOM = "U00000000000000000000000000000001";
export const ME = "U00000000000000000000000000000002";

export const GOOGLE_CLIENT_ID = "google-client.apps.googleusercontent.com";
export const ALLOWED_EMAIL = "me@example.com";

/** deps を Bindings (c.env) に渡して呼ぶ app.request */
function bindApp(deps: Deps) {
  return {
    request: (input: string | Request | URL, init?: RequestInit) =>
      app.request(input, init, { deps }),
  };
}

export type TestApp = ReturnType<typeof bindApp>;

export function createTestDeps(
  overrides: Partial<LineApi> = {},
  options: {
    oauth?: boolean;
    fetch?: typeof fetch;
    d1Media?: boolean;
    statusReply?: boolean;
    notifyAddressed?: boolean;
  } = {},
) {
  const db = createTestD1();
  const notices: string[] = [];
  const pushes: Parameters<LineApi["push"]>[0][] = [];
  const replies: { replyToken: string; items: Parameters<LineApi["reply"]>[1] }[] = [];
  const readTokens: string[] = [];
  const files = new Map<string, ArrayBuffer>();
  let clock = Date.parse("2026-12-16T12:00:00Z");
  const line: LineApi = {
    displayName: async (_c, userId) => (userId === MOM ? "母" : userId === ME ? "わたし" : null),
    conversationName: async (c) => (c.kind === "group" ? "家族" : "母"),
    messageContent: async () => ({
      data: new TextEncoder().encode("png").buffer as ArrayBuffer,
      contentType: "image/png",
    }),
    leave: async () => {},
    quota: async () => ({ limit: 200, used: 12 }),
    memberCount: async (c) => (c.kind === "user" ? 1 : 4),
    push: async (input) => {
      if (pushes.some((p) => p.retryKey === input.retryKey)) return "alreadySent";
      pushes.push(input);
      const count = (input.text === undefined ? 0 : 1) + (input.imageUrl === undefined ? 0 : 1);
      return {
        sent: Array.from({ length: count }, (_, i) => ({
          // 1 つめは 9…、2 つめ (本文のあとの画像) は 8…
          id: `${9 - i}${String(pushes.length).padStart(17, "0")}`,
          quoteToken: "sent-q",
        })),
      };
    },
    reply: async (replyToken, items) => {
      replies.push({ replyToken, items });
      const count = items.reduce(
        (n, item) => n + (item.text === undefined ? 0 : 1) + (item.imageUrl === undefined ? 0 : 1),
        0,
      );
      return Array.from({ length: count }, (_, i) => ({
        // 返信で送ったものは 7…
        id: `7${String(replies.length).padStart(15, "0")}${String(i).padStart(2, "0")}`,
        quoteToken: "reply-q",
      }));
    },
    markAsRead: async (token) => {
      readTokens.push(token);
    },
    ...overrides,
  };
  const mapMedia: MediaStore = {
    put: async (key, data) => {
      files.set(key, data);
    },
    get: async (key) => files.get(key),
    delete: async (key) => {
      files.delete(key);
    },
  };
  const config: Config = {
    publicUrl: new URL("https://line-mcp-worker.example.com"),
    lineChannelSecret: SECRET,
    lineChannelAccessToken: "x",
    notify: undefined,
    notifyAddressed: options.notifyAddressed ?? true,
    mediaRetentionDays: 365,
    quotaWarn: 20,
    sendsPerHour: 10,
    accountName: "テスト",
    statusReply: options.statusReply ?? true,
    oauth:
      options.oauth === false
        ? undefined
        : {
            googleClientId: GOOGLE_CLIENT_ID,
            googleClientSecret: "google-secret",
            allowedEmails: [ALLOWED_EMAIL],
          },
  };
  const deps: Deps = {
    db,
    line,
    config,
    media: options.d1Media ? d1Media(db) : mapMedia,
    now: () => clock,
    fetch:
      options.fetch ??
      (async () => {
        throw new Error("テストでは外へつながない");
      }),
    notify: async (text) => {
      notices.push(text);
    },
  };
  return {
    deps,
    notices,
    pushes,
    replies,
    readTokens,
    files,
    app: bindApp(deps),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

export function sign(body: string): string {
  return createHmac("sha256", SECRET).update(body).digest("base64");
}

let eventCount = 0;

/** Webhook のイベント。source の既定は家族のグループの母 */
export function event<T extends Record<string, unknown>>(type: string, fields: T = {} as T) {
  eventCount += 1;
  return {
    type,
    webhookEventId: `01TESTEVENT${String(eventCount).padStart(15, "0")}`,
    timestamp: Date.parse("2026-12-16T12:00:00Z") + eventCount * 1000,
    mode: "active",
    deliveryContext: { isRedelivery: false },
    source: { type: "group", groupId: GROUP, userId: MOM },
    ...fields,
  };
}

let messageCount = 0;

export function textEvent(text: string, fields: Record<string, unknown> = {}) {
  messageCount += 1;
  const id = `5${String(messageCount).padStart(17, "0")}`;
  return event("message", {
    message: { id, type: "text", text, quoteToken: "q", markAsReadToken: `r-${id}` },
    ...fields,
  });
}

export async function postWebhook(app: TestApp, events: unknown[], signature?: string) {
  const body = JSON.stringify({ destination: "Ubot", events });
  return app.request("/webhook/line", {
    method: "POST",
    headers: { "content-type": "application/json", "x-line-signature": signature ?? sign(body) },
    body,
  });
}
