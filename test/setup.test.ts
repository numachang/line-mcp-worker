import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { deployedUrl, usesR2, withAccountName, withDatabaseId, withR2 } from "../scripts/setup";

const example = readFileSync(
  path.join(import.meta.dirname, "..", "wrangler.example.jsonc"),
  "utf8",
);

describe("setup", () => {
  it("ひな形に D1 の id と公式アカウントの名前を書き、R2 を生かす", () => {
    expect(usesR2(example)).toBe(false);
    const config = withR2(withAccountName(withDatabaseId(example, "db-id"), 'テスト "家"'));
    expect(config).toContain('"database_id": "db-id"');
    expect(config).toContain('"ACCOUNT_NAME": "テスト \\"家\\""');
    expect(usesR2(config)).toBe(true);
    expect(config).toContain(
      '  "r2_buckets": [{ "binding": "MEDIA", "bucket_name": "line-mcp-worker-media" }],',
    );
  });

  it("外から見た URL は、PUBLIC_URL、独自のドメイン、workers.dev の順に見る", () => {
    const out =
      "Deployed line-mcp-worker triggers\n  https://line-mcp-worker.foo.workers.dev\n  schedule: */5 * * * *\n";
    expect(deployedUrl(example, out)).toBe("https://line-mcp-worker.foo.workers.dev");
    expect(deployedUrl(example, "  line.example.com (custom domain)\n")).toBe(
      "https://line.example.com",
    );
    const pinned = example.replace(
      '// "PUBLIC_URL": "https://<line-mcp-worker.example.com>"',
      '"PUBLIC_URL": "https://line.example.jp/"',
    );
    expect(deployedUrl(pinned, out)).toBe("https://line.example.jp");
  });
});
