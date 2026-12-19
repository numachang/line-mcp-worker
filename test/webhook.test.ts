import { describe, expect, it } from "vitest";
import { all, get, run } from "../src/db";
import { runJobs } from "../src/jobs";
import { createTestDeps, event, GROUP, MOM, postWebhook, textEvent } from "./helpers";

async function allowGroup(deps: ReturnType<typeof createTestDeps>["deps"]) {
  await run(
    deps.db,
    "INSERT INTO conversations (id, kind, allowed, created_at) VALUES (?, 'group', 1, 0)",
    GROUP,
  );
}

describe("webhook", () => {
  it("署名が合わなければ 401 で、何も保存しない", async () => {
    const { app, deps } = createTestDeps();
    const res = await postWebhook(app, [textEvent("こんにちは")], "bad");
    expect(res.status).toBe(401);
    expect(await get(deps.db, "SELECT 1 FROM events")).toBeUndefined();
  });

  it("イベントのない検証のリクエストに 200 を返す", async () => {
    const { app } = createTestDeps();
    expect((await postWebhook(app, [])).status).toBe(200);
  });

  it("1 対 1 のメッセージは保存し、同じイベントは 1 度だけ扱う", async () => {
    const { app, deps } = createTestDeps();
    const e = textEvent("今日は遅くなる", { source: { type: "user", userId: MOM } });
    await postWebhook(app, [e]);
    await postWebhook(app, [{ ...e, deliveryContext: { isRedelivery: true } }]);
    const rows = await all<{ text: string; conversation_id: string }>(
      deps.db,
      "SELECT text, conversation_id FROM messages",
    );
    expect(rows).toEqual([{ text: "今日は遅くなる", conversation_id: MOM }]);
    expect((await get<{ n: number }>(deps.db, "SELECT count(*) AS n FROM events"))?.n).toBe(1);
  });

  it("許可していないグループに招待されたら、知らせて、発言は保存しない", async () => {
    const { app, deps, notices } = createTestDeps();
    await postWebhook(app, [event("join"), textEvent("ようこそ")]);
    expect(notices).toEqual([expect.stringContaining(GROUP)]);
    expect(await get(deps.db, "SELECT 1 FROM messages")).toBeUndefined();
    expect(await all(deps.db, "SELECT payload FROM events")).toEqual([
      { payload: null },
      { payload: null },
    ]);
  });

  it("許可したグループの発言を保存し、送った人を覚える", async () => {
    const { app, deps } = createTestDeps();
    await allowGroup(deps);
    await postWebhook(app, [textEvent("夕飯はカレー")]);
    expect(await get(deps.db, "SELECT user_id, text FROM messages")).toEqual({
      user_id: MOM,
      text: "夕飯はカレー",
    });
    expect(await get(deps.db, "SELECT user_id, seen_in FROM members")).toEqual({
      user_id: MOM,
      seen_in: GROUP,
    });
  });

  it("送信が取り消されたら、本文と生のイベントとメディアを消す", async () => {
    const { app, deps, files } = createTestDeps();
    await allowGroup(deps);
    const text = textEvent("まちがい");
    const image = event("message", { message: { id: "777", type: "image", quoteToken: "q" } });
    await postWebhook(app, [text, image]);
    await runJobs(deps);
    expect(files.has("777")).toBe(true);

    await postWebhook(app, [
      event("unsend", { unsend: { messageId: text.message.id } }),
      event("unsend", { unsend: { messageId: "777" } }),
    ]);
    expect(
      await all(deps.db, "SELECT id, text, unsent, media_status FROM messages ORDER BY seq"),
    ).toEqual([
      { id: text.message.id, text: null, unsent: 1, media_status: null },
      { id: "777", text: null, unsent: 1, media_status: "unsent" },
    ]);
    expect(
      await get(deps.db, "SELECT payload FROM events WHERE id = ?", text.webhookEventId),
    ).toEqual({
      payload: null,
    });
    expect(files.has("777")).toBe(false);
  });

  it("1 対 1 で話しかけられたら、未読がなかったときだけ知らせる", async () => {
    const { app, notices } = createTestDeps();
    const from = { source: { type: "user", userId: MOM } };
    await postWebhook(app, [textEvent("ねえ", from), textEvent("聞いてる?", from)]);
    expect(notices).toEqual([`1 対 1 で話しかけられた: (名前不明) (${MOM})`]);
  });

  it("グループでは、このアカウントへのメンションと、このアカウントの発言への返しだけを知らせる", async () => {
    const { app, deps, notices } = createTestDeps();
    await allowGroup(deps);
    await run(
      deps.db,
      `INSERT INTO messages (id, conversation_id, user_id, at, type, text)
       VALUES ('900', ?, NULL, 0, 'text', '明日は晴れ')`,
      GROUP,
    );
    await postWebhook(app, [
      textEvent("ただの話"),
      textEvent("@テスト 明日の天気は?", {
        message: {
          id: "501",
          type: "text",
          text: "@テスト 明日の天気は?",
          mention: { mentionees: [{ index: 0, length: 4, type: "user", isSelf: true }] },
        },
      }),
      textEvent("ありがとう", {
        message: { id: "502", type: "text", text: "ありがとう", quotedMessageId: "900" },
      }),
    ]);
    expect(notices).toEqual([
      `「(名前不明)」でメンションされた: (名前不明) (${GROUP})`,
      `「(名前不明)」でこのアカウントの発言に返された: (名前不明) (${GROUP})`,
    ]);
  });

  it("NOTIFY_ADDRESSED=off なら、話しかけられても知らせない (保存はする)", async () => {
    const { app, deps, notices } = createTestDeps({}, { notifyAddressed: false });
    await allowGroup(deps);
    await postWebhook(app, [
      textEvent("ねえ", { source: { type: "user", userId: MOM } }),
      textEvent("@テスト 明日の天気は?", {
        message: {
          id: "501",
          type: "text",
          text: "@テスト 明日の天気は?",
          mention: { mentionees: [{ index: 0, length: 4, type: "user", isSelf: true }] },
        },
      }),
    ]);
    expect(notices).toEqual([]);
    const saved = await get<{ n: number }>(deps.db, "SELECT count(*) AS n FROM messages");
    expect(saved?.n).toBe(2);
  });

  it("名前とメディアをあとで取り、期限を過ぎたメディアを消す", async () => {
    const { app, deps, advance, files } = createTestDeps();
    await allowGroup(deps);
    await postWebhook(app, [event("message", { message: { id: "888", type: "image" } })]);
    await runJobs(deps);
    expect(await get(deps.db, "SELECT name FROM conversations")).toEqual({ name: "家族" });
    expect(await get(deps.db, "SELECT display_name FROM members WHERE user_id = ?", MOM)).toEqual({
      display_name: "母",
    });
    expect(await get(deps.db, "SELECT media_status, media_type, media_size FROM messages")).toEqual(
      {
        media_status: "stored",
        media_type: "image/png",
        media_size: 3,
      },
    );

    advance(366 * 24 * 60 * 60 * 1000);
    await runJobs(deps);
    expect(await get(deps.db, "SELECT media_status FROM messages")).toEqual({
      media_status: "expired",
    });
    expect(files.has("888")).toBe(false);
  });

  it("動画の変換が終わるまで待ち、何度も取れなければ諦める", async () => {
    const { app, deps } = createTestDeps({ messageContent: async () => "not_ready" });
    await allowGroup(deps);
    await postWebhook(app, [event("message", { message: { id: "999", type: "video" } })]);
    for (let i = 0; i < 10; i++) await runJobs(deps);
    expect(await get(deps.db, "SELECT media_status, media_attempts FROM messages")).toEqual({
      media_status: "failed",
      media_attempts: 10,
    });
  });
});
