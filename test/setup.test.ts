import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  databaseName,
  deployedUrl,
  hasAccountName,
  usesR2,
  withAccountName,
  withR2,
} from "../scripts/setup";

const template = readFileSync(path.join(import.meta.dirname, "..", "wrangler.jsonc"), "utf8");

describe("setup", () => {
  it("D1 は id を書かず、名前で引く", () => {
    expect(template).not.toContain('"database_id"');
    expect(databaseName(template)).toBe("line-mcp-worker");
  });

  it("空の ACCOUNT_NAME に公式アカウントの名前を書き、R2 を生かす", () => {
    expect(hasAccountName(template)).toBe(false);
    expect(usesR2(template)).toBe(false);
    const config = withR2(withAccountName(template, 'テスト "家" $&'));
    expect(config).toContain('"ACCOUNT_NAME": "テスト \\"家\\" $&"');
    expect(hasAccountName(config)).toBe(true);
    expect(withAccountName(config, "別の名前")).toBe(config);
    expect(usesR2(config)).toBe(true);
    expect(config).toContain(
      '  "r2_buckets": [{ "binding": "MEDIA", "bucket_name": "line-mcp-worker-media" }],',
    );
  });

  it("外から見た URL は、PUBLIC_URL、独自のドメイン、workers.dev の順に見る", () => {
    const out =
      "Deployed line-mcp-worker triggers\n  https://line-mcp-worker.foo.workers.dev\n  schedule: */5 * * * *\n";
    expect(deployedUrl(template, out)).toBe("https://line-mcp-worker.foo.workers.dev");
    expect(deployedUrl(template, "  line.example.com (custom domain)\n")).toBe(
      "https://line.example.com",
    );
    const pinned = template.replace(
      '// "PUBLIC_URL": "https://<line-mcp-worker.example.com>"',
      '"PUBLIC_URL": "https://line.example.jp/"',
    );
    expect(deployedUrl(pinned, out)).toBe("https://line.example.jp");
  });
});
