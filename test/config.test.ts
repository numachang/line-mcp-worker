import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";

const line = { LINE_CHANNEL_SECRET: "s", LINE_CHANNEL_ACCESS_TOKEN: "t" };

describe("config", () => {
  it("PUBLIC_URL を書かなければ、受けたリクエストのオリジンを使う", () => {
    const config = readConfig(line, "https://line-mcp-worker.example.workers.dev");
    expect(config.publicUrl.origin).toBe("https://line-mcp-worker.example.workers.dev");
  });

  it("PUBLIC_URL を書けば、そちらを使う", () => {
    const config = readConfig(
      { ...line, PUBLIC_URL: "https://line.example.com" },
      "https://line-mcp-worker.example.workers.dev",
    );
    expect(config.publicUrl.origin).toBe("https://line.example.com");
  });

  it("LINE のチャネルの値がなければ断る", () => {
    expect(() => readConfig({ LINE_CHANNEL_SECRET: "s" })).toThrow("LINE_CHANNEL_ACCESS_TOKEN");
  });
});
