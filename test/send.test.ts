import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { get, run } from "../src/db";
import { runJobs } from "../src/jobs";
import type { LineApi } from "../src/line";
import { createToken } from "../src/tokens";
import { createTestDeps, event, GROUP, MOM, postWebhook, textEvent } from "./helpers";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** 画像の URL を、決まった中身で返す fetch */
function serve(body: Uint8Array, init: ResponseInit = {}): typeof fetch {
  return async () => new Response(body, init);
}

type ToolResult = {
  structuredContent?: Record<string, unknown>;
  content?: { type: string; text?: string }[];
  isError?: boolean;
};

async function setup(
  options: {
    write?: boolean;
    quota?: { limit: number | null; used: number };
    fetch?: typeof fetch;
    line?: Partial<LineApi>;
    statusReply?: boolean;
  } = {},
) {
  const t = createTestDeps(
    {
      ...(options.quota !== undefined && { quota: async () => options.quota as never }),
      ...options.line,
    },
    {
      ...(options.fetch !== undefined && { fetch: options.fetch }),
      ...(options.statusReply !== undefined && { statusReply: options.statusReply }),
    },
  );
  await run(
    t.deps.db,
    "INSERT INTO conversations (id, kind, allowed, created_at) VALUES (?, 'group', 1, 0)",
    GROUP,
  );
  const { token } = await createToken(t.deps.db, {
    name: "test",
    write: options.write ?? true,
    now: 0,
  });
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("https://line-mcp-worker.example.com/mcp"), {
      fetch: async (input, init) =>
        t.app.request(input instanceof Request ? input : String(input), init),
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const send = async (args: Record<string, unknown>) =>
    (await client.callTool({
      name: "send_message",
      arguments: { clientMessageId: randomUUID(), ...args },
    })) as ToolResult;
  const text = (r: ToolResult) => r.content?.[0]?.text ?? "";
  return { ...t, client, send, text };
}

describe("send_message", () => {
  it("許可したグループに送り、送ったものを (このアカウント) として残す", async () => {
    const { send, pushes, client, deps } = await setup();
    const res = await send({ conversationId: GROUP, text: "了解です" });
    expect(res.structuredContent).toEqual({
      sent: true,
      messageId: "900000000000000001",
      duplicate: false,
      cost: 4,
      quotaRemaining: 184,
      quotaLow: false,
      sendsLeft: 46,
    });
    expect(pushes).toEqual([
      expect.objectContaining({ to: GROUP, text: "了解です", quoteToken: undefined }),
    ]);
    const messages = (await client.callTool({
      name: "get_messages",
      arguments: { conversationId: GROUP },
    })) as ToolResult;
    expect(messages.structuredContent).toMatchObject({
      messages: [{ from: "(このアカウント)", text: "了解です" }],
      unread: 0,
    });
    expect(await get(deps.db, "SELECT status, cost FROM sends")).toEqual({
      status: "sent",
      cost: 4,
    });
  });

  it("同じ clientMessageId は 1 度だけ送り、本文が違えば断る", async () => {
    const { send, pushes, text } = await setup();
    const id = randomUUID();
    await send({ conversationId: GROUP, text: "1 回だけ", clientMessageId: id });
    const again = await send({ conversationId: GROUP, text: "1 回だけ", clientMessageId: id });
    expect(again.structuredContent).toMatchObject({ sent: true, duplicate: true });
    expect(pushes).toHaveLength(1);
    const conflict = await send({ conversationId: GROUP, text: "別の本文", clientMessageId: id });
    expect(conflict.isError).toBe(true);
    expect(text(conflict)).toContain("idempotency_conflict");
  });

  it("許可していない会話には送らず、知らせる", async () => {
    const { app, send, pushes, notices, text } = await setup();
    await postWebhook(app, [textEvent("やあ", { source: { type: "user", userId: MOM } })]);
    const res = await send({ conversationId: MOM, text: "返事" });
    expect(text(res)).toContain("conversation_not_allowed");
    expect(pushes).toHaveLength(0);
    expect(notices).toEqual([
      expect.stringContaining("1 対 1 で話しかけられた"),
      expect.stringContaining("conversation_not_allowed"),
    ]);
  });

  it("UTF-8 でない本文が化けて届いたら送らない", async () => {
    const { app, pushes, notices, deps } = await setup();
    const { token } = await createToken(deps.db, { name: "raw", write: true, now: 0 });
    const head = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send_message","arguments":{"conversationId":"${GROUP}","clientMessageId":"${randomUUID()}","text":"`;
    // Windows のコマンドラインから送ると、「テスト」が Shift_JIS のバイト (83 65 83 58 83 67) で届く
    const body = Buffer.concat([
      Buffer.from(head),
      Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]),
      Buffer.from('"}}}'),
    ]);
    const res = await app.request("https://line-mcp-worker.example.com/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body,
    });
    expect(await res.text()).toContain("garbled_text");
    expect(pushes).toHaveLength(0);
    expect(notices.some((n) => n.includes("garbled_text"))).toBe(true);
  });

  it("{@userId} と {@all} をメンションにして送り、@表示名で残す", async () => {
    const { app, send, pushes, client, deps } = await setup();
    await postWebhook(app, [textEvent("予約まだ？")]);
    await runJobs(deps);
    const members = (await client.callTool({
      name: "list_members",
      arguments: { conversationId: GROUP },
    })) as ToolResult;
    expect(members.structuredContent).toEqual({ members: [{ userId: MOM, name: "母" }] });

    const res = await send({ conversationId: GROUP, text: `{@${MOM}} 予約お願い {x} {@all}` });
    expect(res.structuredContent).toMatchObject({ sent: true });
    expect(pushes[0]).toMatchObject({
      text: "{m0} 予約お願い {{x}} {m1}",
      mentions: { m0: { type: "user", userId: MOM }, m1: { type: "all" } },
    });
    expect(await get(deps.db, "SELECT text FROM messages WHERE user_id IS NULL")).toEqual({
      text: "@母 予約お願い {x} @all",
    });
  });

  it("メンションがなければ普通のテキストで送る", async () => {
    const { send, pushes } = await setup();
    await send({ conversationId: GROUP, text: "@母 {そのまま}" });
    expect(pushes[0]).toMatchObject({ text: "@母 {そのまま}", mentions: undefined });
  });

  it("見かけていない人はメンションせず、1 対 1 ではメンションできない", async () => {
    const { app, send, pushes, text, deps } = await setup();
    const unknown = `U${"a".repeat(32)}`;
    expect(text(await send({ conversationId: GROUP, text: `{@${unknown}} どう？` }))).toContain(
      "mention_not_found",
    );
    await postWebhook(app, [textEvent("やあ", { source: { type: "user", userId: MOM } })]);
    await run(deps.db, "UPDATE conversations SET allowed = 1 WHERE id = ?", MOM);
    expect(text(await send({ conversationId: MOM, text: "{@all} やあ" }))).toContain(
      "mention_not_allowed",
    );
    expect(pushes).toHaveLength(0);
  });

  it("許可した 1 対 1 の会話には送れる。1 回 1 通", async () => {
    const { app, send, deps } = await setup();
    await postWebhook(app, [textEvent("やあ", { source: { type: "user", userId: MOM } })]);
    await run(deps.db, "UPDATE conversations SET allowed = 1 WHERE id = ?", MOM);
    const res = await send({ conversationId: MOM, text: "返事" });
    expect(res.structuredContent).toMatchObject({ sent: true, cost: 1 });
  });

  it("今月の残りが足りなければ送らない", async () => {
    const { send, pushes, text } = await setup({ quota: { limit: 200, used: 197 } });
    const res = await send({ conversationId: GROUP, text: "4 通分は足りない" });
    expect(text(res)).toContain("quota_exceeded");
    expect(text(res)).toContain("残り 3 通");
    expect(pushes).toHaveLength(0);
  });

  it("残りが少なくなっても最後の 1 通まで送り、知らせる", async () => {
    const { send, pushes, notices } = await setup({ quota: { limit: 200, used: 196 } });
    const res = await send({ conversationId: GROUP, text: "ちょうど使い切る" });
    expect(res.structuredContent).toMatchObject({
      sent: true,
      quotaRemaining: 0,
      quotaLow: true,
      sendsLeft: 0,
    });
    expect(pushes).toHaveLength(1);
    expect(notices).toEqual([expect.stringContaining("残りは 0 通")]);
  });

  it("1 時間に送れる回数を超えたら断り、1 時間たてばまた送れる", async () => {
    const { send, pushes, text, advance } = await setup();
    for (let i = 0; i < 10; i++) await send({ conversationId: GROUP, text: `${i}` });
    expect(text(await send({ conversationId: GROUP, text: "11 回目" }))).toContain("rate_limited");
    expect(pushes).toHaveLength(10);
    advance(60 * 60 * 1000 + 1);
    expect((await send({ conversationId: GROUP, text: "次の 1 時間" })).isError).toBeFalsy();
  });

  it("引用して返す", async () => {
    const { app, send, pushes } = await setup();
    const quoted = textEvent("牛乳ある?");
    await postWebhook(app, [quoted]);
    await send({ conversationId: GROUP, text: "ある", quoteMessageId: quoted.message.id });
    expect(pushes[0]?.quoteToken).toBe("q");
  });

  it("LINE が失敗したら記録して知らせ、同じ clientMessageId でやり直せる", async () => {
    let fail = true;
    const t = await setup();
    t.deps.line.push = async () => {
      if (fail) throw new Error("500 Internal Server Error");
      return { sent: [{ id: "1", quoteToken: null }] };
    };
    const id = randomUUID();
    const failed = await t.send({ conversationId: GROUP, text: "再送", clientMessageId: id });
    expect(t.text(failed)).toContain("send_failed");
    expect(t.notices).toEqual([expect.stringContaining("send_failed")]);
    fail = false;
    const retried = await t.send({ conversationId: GROUP, text: "再送", clientMessageId: id });
    expect(retried.structuredContent).toMatchObject({ sent: true, messageId: "1" });
  });

  it("read だけのトークンでは送れない", async () => {
    const { send, pushes } = await setup({ write: false });
    const res = await send({ conversationId: GROUP, text: "だめ" }).catch((error: Error) => error);
    expect(res instanceof Error ? res.message : JSON.stringify(res)).toMatch(/scope|403/i);
    expect(pushes).toHaveLength(0);
  });

  it("画像を URL から取って置き、署名した URL で LINE に渡し、本文と 1 回で送る", async () => {
    const { app, send, pushes, client, deps } = await setup({ fetch: serve(PNG) });
    const res = await send({
      conversationId: GROUP,
      text: "写真です",
      imageUrl: "https://example.com/photo.png",
    });
    expect(res.structuredContent).toMatchObject({
      sent: true,
      messageId: "900000000000000001",
      imageMessageId: "800000000000000001",
      cost: 4,
    });
    const imageUrl = pushes[0]?.imageUrl as string;
    expect(imageUrl).toMatch(/^https:\/\/line-mcp-worker\.example\.com\/media\/out-[0-9a-f-]+\?s=/);
    const served = await app.request(imageUrl);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(PNG);
    expect((await app.request(`${imageUrl}x`)).status).toBe(404);

    const read = (await client.callTool({
      name: "get_messages",
      arguments: { conversationId: GROUP, limit: 2 },
    })) as { structuredContent: unknown };
    expect(read.structuredContent).toMatchObject({
      messages: [
        { id: "900000000000000001", from: "(このアカウント)", text: "写真です" },
        {
          id: "800000000000000001",
          from: "(このアカウント)",
          text: "[画像]",
          mediaId: "800000000000000001",
        },
      ],
    });
    expect(await get(deps.db, "SELECT image FROM sends")).toEqual({
      image: "https://example.com/photo.png",
    });
  });

  it("届いた画像を、本文なしで送り直せる", async () => {
    const { app, send, pushes, deps } = await setup({
      line: {
        messageContent: async () => ({
          data: PNG.slice().buffer as ArrayBuffer,
          contentType: "image/png",
        }),
      },
    });
    await postWebhook(app, [event("message", { message: { id: "333", type: "image" } })]);
    await runJobs(deps);
    const res = await send({ conversationId: GROUP, imageMediaId: "333" });
    expect(res.structuredContent).toMatchObject({
      sent: true,
      imageMessageId: "900000000000000001",
    });
    expect(pushes[0]).toMatchObject({ text: undefined });
    expect(pushes[0]?.imageUrl).toContain("/media/out-");
  });

  it("JPEG と PNG 以外、1 MB を超える画像、本文も画像もないものは送らない", async () => {
    const html = await setup({ fetch: serve(new TextEncoder().encode("<html>")) });
    const notImage = await html.send({ conversationId: GROUP, imageUrl: "https://example.com/a" });
    expect(html.text(notImage)).toContain("image_type_not_supported");

    const big = new Uint8Array(1_000_001);
    big.set(PNG);
    const large = await setup({ fetch: serve(big) });
    const tooLarge = await large.send({ conversationId: GROUP, imageUrl: "https://example.com/b" });
    expect(large.text(tooLarge)).toContain("image_too_large");

    const missing = await setup({ fetch: serve(PNG, { status: 404 }) });
    const notFound = await missing.send({
      conversationId: GROUP,
      imageUrl: "https://example.com/c",
    });
    expect(missing.text(notFound)).toContain("image_unavailable");

    const empty = await html.send({ conversationId: GROUP });
    expect(html.text(empty)).toContain("empty_message");
    const quoteOnly = await missing.send({
      conversationId: GROUP,
      imageUrl: "https://example.com/c",
      quoteMessageId: "1",
    });
    expect(missing.text(quoteOnly)).toContain("quote_needs_text");
    expect([...html.pushes, ...large.pushes, ...missing.pushes]).toHaveLength(0);
  });
});

/** このアカウントへのメンション。rest はメンションのあとに書くこと */
function mention(replyToken: string, rest = "", fields: Record<string, unknown> = {}) {
  const e = textEvent(`@テスト${rest}`, fields);
  return {
    ...e,
    replyToken,
    message: {
      ...e.message,
      mention: { mentionees: [{ index: 0, length: 4, type: "user", isSelf: true }] },
    },
  };
}

describe("溜めて、呼ばれたら返信で渡す", () => {
  it("delivery: queue は送らずに溜め、メンションされたら返信で渡す", async () => {
    const { app, send, pushes, replies, client, deps } = await setup();
    const id = randomUUID();
    const res = await send({
      conversationId: GROUP,
      text: "明日は晴れ",
      delivery: "queue",
      clientMessageId: id,
    });
    expect(res.structuredContent).toEqual({
      sent: false,
      queued: true,
      clientMessageId: id,
      duplicate: false,
      cost: 0,
      expiresAt: "2026-12-17 21:00",
      queuedInConversation: 1,
    });
    expect(pushes).toEqual([]);
    const list = (await client.callTool({
      name: "list_conversations",
      arguments: {},
    })) as ToolResult;
    expect(list.structuredContent).toMatchObject({ conversations: [{ id: GROUP, queued: 1 }] });

    await postWebhook(app, [mention("rt-1")]);
    expect(replies).toEqual([
      { replyToken: "rt-1", items: [expect.objectContaining({ text: "明日は晴れ" })] },
    ]);
    expect(await get(deps.db, "SELECT status, cost, message_id FROM sends")).toEqual({
      status: "sent",
      cost: 0,
      message_id: "700000000000000100",
    });
    expect(await get(deps.db, "SELECT id, text FROM messages WHERE user_id IS NULL")).toEqual({
      id: "700000000000000100",
      text: "明日は晴れ",
    });

    // 同じ clientMessageId でもう一度溜めても、2 度は渡さない。送り方を変えたら断る
    const again = await send({
      conversationId: GROUP,
      text: "明日は晴れ",
      delivery: "queue",
      clientMessageId: id,
    });
    expect(again.structuredContent).toMatchObject({ sent: true, duplicate: true, cost: 0 });
    const conflict = await send({ conversationId: GROUP, text: "明日は晴れ", clientMessageId: id });
    expect(conflict.isError).toBe(true);
  });

  it("溜まっていなければ、メンションだけのときに今月の残りを返す", async () => {
    const { app, replies, deps } = await setup();
    await postWebhook(app, [mention("rt-1", " 明日の天気は?"), mention("rt-2", "　")]);
    expect(replies).toEqual([
      {
        replyToken: "rt-2",
        items: [
          {
            text: "今月の残りは 188 通です (このグループへは 1 回 4 通で、あと 47 回)。預かっている返事はありません。",
          },
        ],
      },
    ]);
    expect(await get(deps.db, "SELECT text FROM messages WHERE user_id IS NULL")).toEqual({
      text: expect.stringContaining("今月の残りは 188 通"),
    });

    const off = await setup({ statusReply: false });
    await postWebhook(off.app, [mention("rt-3")]);
    expect(off.replies).toEqual([]);
  });

  it("1 対 1 では、相手からメッセージが届いたら渡す", async () => {
    const { app, send, replies, deps } = await setup();
    await postWebhook(app, [textEvent("やあ", { source: { type: "user", userId: MOM } })]);
    await run(deps.db, "UPDATE conversations SET allowed = 1 WHERE id = ?", MOM);
    await send({ conversationId: MOM, text: "あとで電話する", delivery: "queue" });
    await postWebhook(app, [
      textEvent("了解", { source: { type: "user", userId: MOM }, replyToken: "rt-1" }),
      textEvent("待ってる", { source: { type: "user", userId: MOM }, replyToken: "rt-2" }),
    ]);
    expect(replies).toEqual([
      { replyToken: "rt-1", items: [expect.objectContaining({ text: "あとで電話する" })] },
    ]);
  });

  it("1 回で渡すのは LINE のメッセージ 5 つまで。渡しきれなければ 4 つにして、もう一度呼ぶよう添える", async () => {
    const { app, send, replies, deps } = await setup();
    for (const n of [1, 2, 3, 4, 5, 6]) {
      await send({ conversationId: GROUP, text: `その ${n}`, delivery: "queue" });
    }
    await postWebhook(app, [mention("rt-1"), mention("rt-2")]);
    expect(replies.map((r) => r.items.map((i) => i.text))).toEqual([
      [
        "その 1",
        "その 2",
        "その 3",
        "その 4",
        "まだ 2 件預かっています。続きは、もう一度メンションしてください。",
      ],
      ["その 5", "その 6"],
    ]);
    expect(
      await get(deps.db, "SELECT text FROM messages WHERE text LIKE 'まだ%' AND user_id IS NULL"),
    ).toBeDefined();

    // ちょうど 5 つなら、案内を添えずに全部渡す
    const exact = await setup();
    for (const n of [1, 2, 3, 4, 5]) {
      await exact.send({ conversationId: GROUP, text: `その ${n}`, delivery: "queue" });
    }
    await postWebhook(exact.app, [mention("rt-3")]);
    expect(exact.replies.map((r) => r.items.map((i) => i.text))).toEqual([
      ["その 1", "その 2", "その 3", "その 4", "その 5"],
    ]);
  });

  it("溜めたものを会話ごとに一覧にする。本文は頭の 40 文字まで", async () => {
    const { app, send, client, deps } = await setup();
    await postWebhook(app, [textEvent("やあ", { source: { type: "user", userId: MOM } })]);
    await run(deps.db, "UPDATE conversations SET allowed = 1 WHERE id = ?", MOM);
    await run(deps.db, "UPDATE conversations SET name = '家族' WHERE id = ?", GROUP);
    const long = "あ".repeat(41);
    const first = randomUUID();
    await send({ conversationId: GROUP, text: long, delivery: "queue", clientMessageId: first });
    const second = randomUUID();
    await send({ conversationId: MOM, text: "あとで", delivery: "queue", clientMessageId: second });
    await send({ conversationId: GROUP, text: "すぐ送る" });

    const list = (await client.callTool({ name: "list_queued", arguments: {} })) as ToolResult;
    expect(list.structuredContent).toEqual({
      conversations: [
        {
          id: GROUP,
          name: "家族",
          queued: [
            {
              clientMessageId: first,
              preview: `${"あ".repeat(40)}…`,
              queuedAt: "2026-12-16 21:00",
              expiresAt: "2026-12-17 21:00",
            },
          ],
        },
        {
          id: MOM,
          name: "(名前不明)",
          queued: [
            {
              clientMessageId: second,
              preview: "あとで",
              queuedAt: "2026-12-16 21:00",
              expiresAt: "2026-12-17 21:00",
            },
          ],
        },
      ],
    });
    const one = (await client.callTool({
      name: "list_queued",
      arguments: { conversationId: MOM },
    })) as ToolResult;
    expect(one.structuredContent).toMatchObject({ conversations: [{ id: MOM }] });
    expect((one.structuredContent as { conversations: unknown[] }).conversations).toHaveLength(1);

    // 渡したものは出てこない。read だけのトークンでも見られる
    await postWebhook(app, [mention("rt-1")]);
    const readOnly = await setup({ write: false });
    const empty = (await readOnly.client.callTool({
      name: "list_queued",
      arguments: {},
    })) as ToolResult;
    expect(empty.structuredContent).toEqual({ conversations: [] });
    const after = (await client.callTool({ name: "list_queued", arguments: {} })) as ToolResult;
    expect(after.structuredContent).toMatchObject({ conversations: [{ id: MOM }] });
  });

  it("取り消せる。呼ばれないまま 24 時間たてば捨てて知らせる", async () => {
    const { app, send, replies, client, advance, notices, text, deps } = await setup();
    const canceled = randomUUID();
    await send({
      conversationId: GROUP,
      text: "やっぱりやめる",
      delivery: "queue",
      clientMessageId: canceled,
    });
    await send({ conversationId: GROUP, text: "届かない", delivery: "queue" });
    const cancel = (await client.callTool({
      name: "cancel_queued",
      arguments: { clientMessageId: canceled },
    })) as ToolResult;
    expect(cancel.structuredContent).toEqual({ canceled: true });
    const twice = (await client.callTool({
      name: "cancel_queued",
      arguments: { clientMessageId: canceled },
    })) as ToolResult;
    expect(text(twice)).toContain("not_queued");

    advance(24 * 60 * 60 * 1000 + 1);
    await runJobs(deps);
    expect(notices).toContain("溜めた返事を、呼ばれないまま期限で捨てた: 家族");
    await postWebhook(app, [mention("rt-1")]);
    expect(replies).toEqual([
      {
        replyToken: "rt-1",
        items: [{ text: expect.stringContaining("預かっている返事はありません") }],
      },
    ]);
  });

  it("返信に失敗したら溜めたままにし、3 回失敗したら諦めて知らせる", async () => {
    const { app, send, notices, deps } = await setup({
      line: {
        reply: async () => {
          throw new Error("LINE 400: Invalid reply token");
        },
      },
    });
    await send({ conversationId: GROUP, text: "渡したい", delivery: "queue" });
    await postWebhook(app, [mention("rt-1"), mention("rt-2")]);
    expect(await get(deps.db, "SELECT status, attempts FROM sends")).toEqual({
      status: "queued",
      attempts: 2,
    });
    await postWebhook(app, [mention("rt-3")]);
    expect(await get(deps.db, "SELECT status FROM sends")).toEqual({ status: "failed" });
    expect(notices).toContain(`溜めた返事を渡せなかった: ${GROUP}。LINE 400: Invalid reply token`);
  });
});
