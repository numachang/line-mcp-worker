import { describe, expect, it } from "vitest";
import { guessNotifyFormat, readConfig } from "../src/config";
import { createNotify } from "../src/deps";

const line = { LINE_CHANNEL_SECRET: "s", LINE_CHANNEL_ACCESS_TOKEN: "t" };

/** 送ったリクエストを取っておく fetch */
function recorder() {
  const sent: { url: string; contentType: string | null; title: string | null; body: string }[] =
    [];
  const fetchFn: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: String(input),
      contentType: headers.get("content-type"),
      title: headers.get("title"),
      body: String(init?.body),
    });
    return new Response(null, { status: 204 });
  };
  return { sent, fetchFn };
}

describe("notify", () => {
  it("URL のホストから送り方を見分ける", () => {
    expect(guessNotifyFormat("https://discord.com/api/webhooks/1/x")).toBe("discord");
    expect(guessNotifyFormat("https://discordapp.com/api/webhooks/1/x")).toBe("discord");
    expect(guessNotifyFormat("https://ntfy.sh/my-topic")).toBe("text");
    expect(guessNotifyFormat("https://hooks.slack.com/services/T/B/x")).toBe("json");
    expect(guessNotifyFormat("https://chat.googleapis.com/v1/spaces/x/messages")).toBe("json");
  });

  it("送り先の形にして送る", async () => {
    const { sent, fetchFn } = recorder();
    await createNotify({ url: "https://discord.com/w", format: "discord" }, fetchFn)("やあ");
    await createNotify({ url: "https://hooks.slack.com/w", format: "json" }, fetchFn)("やあ");
    await createNotify({ url: "https://ntfy.sh/t", format: "text" }, fetchFn)("やあ");
    expect(sent).toEqual([
      {
        url: "https://discord.com/w",
        contentType: "application/json",
        title: null,
        body: JSON.stringify({ content: "[line-mcp-worker] やあ" }),
      },
      {
        url: "https://hooks.slack.com/w",
        contentType: "application/json",
        title: null,
        body: JSON.stringify({ text: "[line-mcp-worker] やあ" }),
      },
      {
        url: "https://ntfy.sh/t",
        contentType: "text/plain; charset=utf-8",
        title: "line-mcp-worker",
        body: "やあ",
      },
    ]);
  });

  it("NOTIFY_WEBHOOK の URL から送り方を決め、NOTIFY_FORMAT で変えられる", () => {
    expect(readConfig({ ...line, NOTIFY_WEBHOOK: "https://discord.com/w" }).notify).toEqual({
      url: "https://discord.com/w",
      format: "discord",
    });
    expect(
      readConfig({
        ...line,
        NOTIFY_WEBHOOK: "https://ntfy.example.com/t",
        NOTIFY_FORMAT: "text",
      }).notify,
    ).toEqual({ url: "https://ntfy.example.com/t", format: "text" });
    expect(() =>
      readConfig({ ...line, NOTIFY_WEBHOOK: "https://x", NOTIFY_FORMAT: "xml" }),
    ).toThrow("NOTIFY_FORMAT");
    expect(readConfig(line).notify).toBeUndefined();
  });
});
