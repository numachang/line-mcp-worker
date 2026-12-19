import { Hono } from "hono";
import { get } from "./db";
import type { Deps } from "./deps";
import { mcpApp } from "./mcp";
import { mediaApp } from "./media";
import { oauthApp } from "./oauth";
import { handleWebhook } from "./webhook";

/**
 * リクエストごとに app.fetch の第 2 引数 (Hono の Bindings、ハンドラーでは c.env) で渡すもの。
 * afterWebhook は、受けたあとに名前やメディアを取りに行く (jobs.ts。Worker では waitUntil)
 */
export type AppEnv = { Bindings: { deps: Deps; afterWebhook?: () => void } };

/*
 * HTTP の入口。アプリはモジュールのスコープで一度だけ作り、リクエストをまたいで使い回す
 * (Workers の CPU 時間は、リクエストの中だけを数える。docs/design.md の「CPU 時間」)。
 * env やリクエストごとの値は、ここに持たせない。
 */
export const app = new Hono<AppEnv>();

app.get("/healthz", async (c) => {
  await get(c.env.deps.db, "SELECT 1");
  return c.text("ok");
});

app.post("/webhook/line", async (c) => {
  const { deps, afterWebhook } = c.env;
  const status = await handleWebhook(deps, await c.req.text(), c.req.header("x-line-signature"));
  if (status === 200) afterWebhook?.();
  return c.body(null, status as 200 | 400 | 401);
});

app.route("/", mediaApp);
app.route("/", oauthApp);
app.route("/", mcpApp);

// ルーターは最初に引いたときに組み立てる。それを起動のときに済ませておく
app.router.match("GET", "/healthz");
