import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { get, run } from "../src/db";
import { D1_MEDIA_MAX_BYTES } from "../src/deps";
import { runJobs } from "../src/jobs";
import type { LineApi } from "../src/line";
import { createToken } from "../src/tokens";
import {
  createTestDeps,
  event,
  GROUP,
  ME,
  MOM,
  postWebhook,
  type TestApp,
  textEvent,
} from "./helpers";

type ToolResult = {
  structuredContent?: Record<string, unknown>;
  content?: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
};

async function setup(overrides: Partial<LineApi> = {}, options: { d1Media?: boolean } = {}) {
  const t = createTestDeps(overrides, options);
  await run(
    t.deps.db,
    "INSERT INTO conversations (id, kind, allowed, created_at) VALUES (?, 'group', 1, 0)",
    GROUP,
  );
  const { token } = await createToken(t.deps.db, { name: "test", write: false, now: 0 });
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://line-mcp-worker.example.com/mcp"), {
      fetch: async (input, init) =>
        t.app.request(input instanceof Request ? input : String(input), init),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as ToolResult;
  return { ...t, call };
}

describe("mcp", () => {
  it("トークンがなければ 401", async () => {
    const { app } = createTestDeps();
    const res = await app.request("/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("ほかのオリジンのブラウザからは 403", async () => {
    const { app } = createTestDeps();
    const res = await app.request("/mcp", {
      method: "POST",
      headers: { origin: "https://evil.example.com", authorization: "Bearer x" },
      body: "{}",
    });
    expect(res.status).toBe(403);
  });

  it("未読を読み、既読にする", async () => {
    const { app, deps, call } = await setup();
    const first = textEvent("夕飯はカレー");
    const second = textEvent("了解", { source: { type: "group", groupId: GROUP, userId: ME } });
    await postWebhook(app, [first, second]);
    await runJobs(deps);

    const listed = await call("list_conversations", { unreadOnly: true });
    expect(listed.structuredContent).toEqual({
      conversations: [
        {
          id: GROUP,
          name: "家族",
          kind: "group",
          unread: 2,
          lastMessage: {
            id: second.message.id,
            at: "2026-12-16 21:00",
            from: "わたし",
            text: "了解",
          },
        },
      ],
    });

    const messages = await call("get_messages", { conversationId: GROUP });
    expect(messages.structuredContent).toMatchObject({
      conversation: { id: GROUP, name: "家族" },
      messages: [
        { id: first.message.id, from: "母", text: "夕飯はカレー" },
        { id: second.message.id, from: "わたし", text: "了解" },
      ],
      unread: 2,
      hasOlder: false,
      hasNewer: false,
    });

    await call("mark_read", { conversationId: GROUP, upToMessageId: first.message.id });
    expect((await call("list_conversations")).structuredContent).toMatchObject({
      conversations: [{ id: GROUP, unread: 1 }],
    });
    expect((await call("mark_read", { conversationId: GROUP })).structuredContent).toEqual({
      unread: 0,
    });

    // 未読がなければ最新を返す
    const latest = await call("get_messages", { conversationId: GROUP, limit: 1 });
    expect(latest.structuredContent).toMatchObject({
      messages: [{ id: second.message.id }],
      hasOlder: true,
      hasNewer: false,
    });
    const older = await call("get_messages", {
      conversationId: GROUP,
      before: second.message.id,
    });
    expect(older.structuredContent).toMatchObject({ messages: [{ id: first.message.id }] });
  });

  it("markLineRead なら、そこまでで最後の相手のメッセージのトークンで LINE の既読を付ける", async () => {
    const { app, deps, call, readTokens } = await setup();
    const first = textEvent("一つ目");
    const second = textEvent("二つ目");
    await postWebhook(app, [first, second]);
    await runJobs(deps);

    expect((await call("mark_read", { conversationId: GROUP })).structuredContent).toEqual({
      unread: 0,
    });
    expect(readTokens).toEqual([]);

    const marked = await call("mark_read", {
      conversationId: GROUP,
      upToMessageId: first.message.id,
      markLineRead: true,
    });
    expect(marked.structuredContent).toEqual({ unread: 0, lineRead: true });
    expect(readTokens).toEqual([`r-${first.message.id}`]);
  });

  it("会話の一覧: 未読の多い順、次に新しい順。自分の発言は未読に数えない", async () => {
    const { deps, call } = await setup();
    const db = deps.db;
    const LEFT = "Cleft";
    const HIDDEN = "Chidden";
    await run(
      db,
      `INSERT INTO conversations (id, kind, name, allowed, joined, created_at) VALUES
         (?, 'group', '前のグループ', 1, 0, 0), (?, 'group', '許可していない', 0, 1, 0),
         (?, 'user', NULL, 0, 1, 0), (?, 'user', 'わたし', 0, 1, 0)`,
      LEFT,
      HIDDEN,
      MOM,
      ME,
    );
    await run(
      db,
      "INSERT INTO members (user_id, seen_in, display_name) VALUES (?, ?, '母')",
      MOM,
      GROUP,
    );
    const message = (id: string, conversationId: string, userId: string | null, at: number) =>
      run(
        db,
        "INSERT INTO messages (id, conversation_id, user_id, at, type, text) VALUES (?, ?, ?, ?, 'text', ?)",
        id,
        conversationId,
        userId,
        at,
        `本文${id}`,
      );
    const hour = 60 * 60 * 1000;
    await message("g1", GROUP, MOM, 1 * hour);
    await message("g2", GROUP, null, 2 * hour);
    await message("u1", MOM, MOM, 3 * hour);
    await message("l1", LEFT, MOM, 4 * hour);
    await message("l2", LEFT, MOM, 5 * hour);
    await message("h1", HIDDEN, MOM, 6 * hour);
    // 1 対 1 の母とのトークは読み終えた
    await run(
      db,
      "UPDATE conversations SET read_seq = (SELECT seq FROM messages WHERE id = 'u1') WHERE id = ?",
      MOM,
    );

    expect((await call("list_conversations")).structuredContent).toEqual({
      conversations: [
        {
          id: LEFT,
          name: "前のグループ",
          kind: "group",
          left: true,
          unread: 2,
          lastMessage: { id: "l2", at: "1970-01-01 14:00", from: "母", text: "本文l2" },
        },
        {
          id: GROUP,
          name: "(名前不明)",
          kind: "group",
          unread: 1,
          lastMessage: {
            id: "g2",
            at: "1970-01-01 11:00",
            from: "(このアカウント)",
            text: "本文g2",
          },
        },
        {
          id: MOM,
          name: "(名前不明)",
          kind: "user",
          unread: 0,
          lastMessage: { id: "u1", at: "1970-01-01 12:00", from: "母", text: "本文u1" },
        },
        { id: ME, name: "わたし", kind: "user", unread: 0 },
      ],
    });
    expect(
      (await call("list_conversations", { unreadOnly: true })).structuredContent,
    ).toMatchObject({ conversations: [{ id: LEFT }, { id: GROUP }] });
  });

  it("許可していないグループは見えない", async () => {
    const { app, call } = await setup();
    await postWebhook(app, [
      textEvent("ひみつ", { source: { type: "group", groupId: "Cother", userId: MOM } }),
    ]);
    expect((await call("get_messages", { conversationId: "Cother" })).isError).toBe(true);
    expect((await call("search_messages", { query: "ひみつ" })).structuredContent).toEqual({
      messages: [],
    });
  });

  it("言葉で探す。% や _ は文字として扱う", async () => {
    const { app, call } = await setup();
    await postWebhook(app, [textEvent("牛乳を買って"), textEvent("100% 了解")]);
    const found = await call("search_messages", { query: "牛乳" });
    expect(found.structuredContent).toMatchObject({
      messages: [{ conversationId: GROUP, text: "牛乳を買って" }],
    });
    const percent = await call("search_messages", { query: "%" });
    expect(percent.structuredContent).toMatchObject({ messages: [{ text: "100% 了解" }] });
  });

  it("画像とスタンプを短く表し、画像を返す", async () => {
    const { app, deps, call } = await setup();
    await postWebhook(app, [
      event("message", { message: { id: "111", type: "image" } }),
      event("message", {
        message: {
          id: "222",
          type: "sticker",
          packageId: "1",
          stickerId: "2",
          keywords: ["OK", "了解"],
        },
      }),
    ]);
    await runJobs(deps);
    const messages = await call("get_messages", { conversationId: GROUP });
    expect(messages.structuredContent).toMatchObject({
      messages: [
        { id: "111", text: "[画像]", mediaId: "111" },
        { id: "222", text: "[スタンプ: OK・了解]" },
      ],
    });
    const media = await call("get_media", { mediaId: "111" });
    expect(media.content?.[0]).toEqual({
      type: "image",
      data: Buffer.from("png").toString("base64"),
      mimeType: "image/png",
    });
    expect(JSON.parse(media.content?.[1]?.text ?? "{}")).toMatchObject({
      contentType: "image/png",
      downloadUrl: expect.stringMatching(
        /^https:\/\/line-mcp-worker\.example\.com\/media\/111\?e=\d+&s=/,
      ),
    });
  });

  it("R2 がなければ D1 に置き、入らない大きさなら種類と大きさだけ残す", async () => {
    const big = new Uint8Array(D1_MEDIA_MAX_BYTES + 1).buffer;
    const { app, deps, call } = await setup(
      {
        messageContent: async (id) =>
          id === "112"
            ? { data: big, contentType: "image/jpeg" }
            : {
                data: new TextEncoder().encode("png").buffer as ArrayBuffer,
                contentType: "image/png",
              },
      },
      { d1Media: true },
    );
    await postWebhook(app, [
      event("message", { message: { id: "111", type: "image" } }),
      event("message", { message: { id: "112", type: "image" } }),
    ]);
    await runJobs(deps);
    const messages = await call("get_messages", { conversationId: GROUP });
    expect(messages.structuredContent).toMatchObject({
      messages: [
        { id: "111", text: "[画像]", mediaId: "111" },
        { id: "112", text: "[画像: (大きくて残せない)]" },
      ],
    });
    expect(await get(deps.db, "SELECT count(*) AS n FROM media")).toEqual({ n: 1 });
    const media = await call("get_media", { mediaId: "111" });
    expect(media.content?.[0]).toEqual({
      type: "image",
      data: Buffer.from("png").toString("base64"),
      mimeType: "image/png",
    });
    expect(JSON.parse(media.content?.[1]?.text ?? "{}")).toMatchObject({
      contentType: "image/png",
      downloadUrl: expect.stringMatching(
        /^https:\/\/line-mcp-worker\.example\.com\/media\/111\?e=\d+&s=/,
      ),
    });
  });

  it("PDF は中身と、24 時間で切れるダウンロードの URL を返す", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.7 test");
    const { app, deps, call, advance } = await setup({
      messageContent: async () => ({
        data: pdf.slice().buffer as ArrayBuffer,
        contentType: "application/octet-stream",
      }),
    });
    await postWebhook(app, [
      event("message", {
        message: { id: "444", type: "file", fileName: "切符 QR.pdf", fileSize: pdf.byteLength },
      }),
    ]);
    await runJobs(deps);
    const media = await call("get_media", { mediaId: "444" });
    expect(media.content?.[0]).toEqual({
      type: "resource",
      resource: {
        uri: "line-mcp-worker://media/444",
        mimeType: "application/pdf",
        blob: Buffer.from(pdf).toString("base64"),
      },
    });
    const info = JSON.parse(media.content?.[1]?.text ?? "{}") as Record<string, string>;
    expect(info).toMatchObject({
      contentType: "application/pdf",
      size: pdf.byteLength,
      fileName: "切符 QR.pdf",
      downloadExpiresAt: "2026-12-17 21:00",
    });

    const res = await app.request(info.downloadUrl as string);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe(
      `inline; filename*=UTF-8''${encodeURIComponent("切符 QR.pdf")}`,
    );
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(pdf);

    const url = new URL(info.downloadUrl as string);
    url.searchParams.set("e", String(Number(url.searchParams.get("e")) + 1));
    expect((await app.request(url.href)).status).toBe(404);

    await run(deps.db, "UPDATE conversations SET allowed = 0 WHERE id = ?", GROUP);
    expect((await app.request(info.downloadUrl as string)).status).toBe(404);
    await run(deps.db, "UPDATE conversations SET allowed = 1 WHERE id = ?", GROUP);
    advance(24 * 60 * 60 * 1000);
    expect((await app.request(info.downloadUrl as string)).status).toBe(404);
  });

  it("開かせない形のファイルは、ダウンロードにしてスクリプトを止める", async () => {
    const { app, deps, call } = await setup({
      messageContent: async () => ({
        data: new TextEncoder().encode("<script>alert(1)</script>").buffer as ArrayBuffer,
        contentType: "text/html",
      }),
    });
    await postWebhook(app, [
      event("message", { message: { id: "445", type: "file", fileName: "a.html" } }),
    ]);
    await runJobs(deps);
    const media = await call("get_media", { mediaId: "445" });
    expect(media.structuredContent).toMatchObject({ contentType: "text/html", fileName: "a.html" });
    const res = await app.request(media.structuredContent?.downloadUrl as string);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''a.html");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("送信の枠と、1 回送ると何通分か", async () => {
    const { call } = await setup();
    expect((await call("get_quota", { conversationId: GROUP })).structuredContent).toEqual({
      limit: 200,
      used: 12,
      remaining: 188,
      low: false,
      warnBelow: 20,
      sendsLeft: 47,
      costPerSend: 4,
    });
  });
});

describe("mcp の HTTP", () => {
  const URL_MCP = "https://line-mcp-worker.example.com/mcp";

  async function withToken(write = false) {
    const t = createTestDeps();
    await run(
      t.deps.db,
      "INSERT INTO conversations (id, kind, allowed, created_at) VALUES (?, 'group', 1, 0)",
      GROUP,
    );
    const { token } = await createToken(t.deps.db, { name: "test", write, now: 0 });
    return { ...t, token };
  }

  /** 2025 年の版の、initialize なしの POST (セッションを持たないので、それで通る) */
  const post = (app: TestApp, token: string, method: string, params: Record<string, unknown>) =>
    app.request(URL_MCP, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
    });

  it("read だけのトークンで送ろうとすると 403 insufficient_scope", async () => {
    const { app, token, pushes } = await withToken(false);
    const res = await post(app, token, "tools/call", {
      name: "send_message",
      arguments: {
        conversationId: GROUP,
        text: "だめ",
        clientMessageId: "6f1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f",
      },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toContain("insufficient_scope");
    expect(pushes).toHaveLength(0);
  });

  it("GET は 405", async () => {
    const { app, token } = await withToken();
    const res = await app.request(URL_MCP, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("2026-07-28 版のクライアントでも使える", async () => {
    const { app, token } = await withToken();
    const client = new Client(
      { name: "modern", version: "0.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(URL_MCP), {
        fetch: async (input, init) =>
          app.request(input instanceof Request ? input : String(input), init),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const listed = (await client.callTool({ name: "list_conversations", arguments: {} })) as {
      structuredContent?: unknown;
    };
    expect(listed.structuredContent).toEqual({
      conversations: [{ id: GROUP, name: "(名前不明)", kind: "group", unread: 0 }],
    });
  });
});
