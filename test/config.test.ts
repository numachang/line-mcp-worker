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

  it("NOTIFY_ADDRESSED は既定で on。off で止める", () => {
    expect(readConfig(line).notifyAddressed).toBe(true);
    expect(readConfig({ ...line, NOTIFY_ADDRESSED: "off" }).notifyAddressed).toBe(false);
    expect(() => readConfig({ ...line, NOTIFY_ADDRESSED: "yes" })).toThrow("NOTIFY_ADDRESSED");
  });

  it("STATUS_REPLY は既定で on。off で止め、ほかの値は断る", () => {
    expect(readConfig(line).statusReply).toBe(true);
    expect(readConfig({ ...line, STATUS_REPLY: "OFF" }).statusReply).toBe(false);
    expect(() => readConfig({ ...line, STATUS_REPLY: "no" })).toThrow("STATUS_REPLY");
  });

  it("LINE のチャネルの値がなければ断る", () => {
    expect(() => readConfig({ LINE_CHANNEL_SECRET: "s" })).toThrow("LINE_CHANNEL_ACCESS_TOKEN");
  });
});
