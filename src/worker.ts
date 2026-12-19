import { app } from "./app";
import type { Env } from "./config";
import { createDeps } from "./deps";
import { runJobs } from "./jobs";

/*
 * Cloudflare Workers の入口。
 * - fetch: Webhook、MCP、OAuth。Webhook を受けたら、名前やメディアを取る仕事を waitUntil で続ける
 * - scheduled: Cron Triggers (wrangler の設定で 5 分ごと) で、同じ仕事を動かす
 * アプリ (app.ts) はモジュールのスコープで作ってあり、deps はリクエストごとに作って渡す。
 */

const logFailure = (error: unknown) => console.error("仕事に失敗した", error);

export default {
  fetch(request, env, ctx) {
    const deps = createDeps(env, new URL(request.url).origin);
    const afterWebhook = () => ctx.waitUntil(runJobs(deps).catch(logFailure));
    return app.fetch(request, { deps, afterWebhook }, ctx);
  },
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(runJobs(createDeps(env)).catch(logFailure));
  },
} satisfies ExportedHandler<Env>;
