/*
 * 設定は Worker の環境変数とシークレットで受ける (wrangler.jsonc と README の「設定」)。
 */

/** Worker に渡るもの。DB と MEDIA は wrangler の設定のバインディング (MEDIA は R2 を使うときだけ) */
export type Env = {
  DB: D1Database;
  MEDIA?: R2Bucket;
  PUBLIC_URL?: string;
  LINE_CHANNEL_SECRET?: string;
  LINE_CHANNEL_ACCESS_TOKEN?: string;
  ACCOUNT_NAME?: string;
  NOTIFY_WEBHOOK?: string;
  NOTIFY_FORMAT?: string;
  NOTIFY_ADDRESSED?: string;
  MEDIA_RETENTION_DAYS?: string;
  QUOTA_WARN?: string;
  SENDS_PER_HOUR?: string;
  STATUS_REPLY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  ALLOWED_EMAILS?: string;
};

type Vars = Partial<Record<keyof Env, unknown>>;

function text(env: Vars, name: keyof Env): string | undefined {
  const value = env[name];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export type Config = {
  /** 外から見たこのサーバーの URL。MCP の Origin の照合と OAuth、送る画像の URL に使う */
  publicUrl: URL;
  lineChannelSecret: string;
  lineChannelAccessToken: string;
  /** 知らせの送り先 (Discord、Slack、ntfy などの webhook)。なければログに出すだけ */
  notify: NotifyTarget | undefined;
  /** このアカウントに話しかけられたら知らせる (NOTIFY_ADDRESSED=off で止める。ほかの知らせは止めない) */
  notifyAddressed: boolean;
  /** 画像などのメディアを残す日数 */
  mediaRetentionDays: number;
  /** 送ったあとの今月の残りが、これを下回ったら知らせる (送るのは止めない) */
  quotaWarn: number;
  /** 1 時間に送れる回数 */
  sendsPerHour: number;
  /** 公式アカウントの呼び名。道具の説明と許可の画面に出す */
  accountName: string;
  /** メンションだけされて、渡す返事が溜まっていなければ、今月の残りを返信で返す (STATUS_REPLY=off で止める) */
  statusReply: boolean;
  /** OAuth (Claude のコネクタなどがつなぐ)。Google のクライアントと、使ってよいメールを設定したときだけ */
  oauth: OAuthConfig | undefined;
};

/**
 * 知らせの送り方。
 * - discord: JSON の { content } (Discord)
 * - json: JSON の { text } (Slack、Google Chat、Mattermost、自動化のサービスなど)
 * - text: 本文をそのまま (ntfy)
 */
export type NotifyFormat = "discord" | "json" | "text";
export type NotifyTarget = { url: string; format: NotifyFormat };

const NOTIFY_FORMATS: readonly string[] = ["discord", "json", "text"];

/** webhook の URL のホストから、送り方を見分ける。見分けられなければ json */
export function guessNotifyFormat(url: string): NotifyFormat {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return "json";
  }
  if (host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) {
    return "discord";
  }
  if (host === "ntfy.sh") return "text";
  return "json";
}

function readNotify(env: Vars): NotifyTarget | undefined {
  const url = text(env, "NOTIFY_WEBHOOK");
  if (url === undefined) return undefined;
  const format = text(env, "NOTIFY_FORMAT");
  if (format !== undefined && !NOTIFY_FORMATS.includes(format)) {
    throw new Error(`NOTIFY_FORMAT は ${NOTIFY_FORMATS.join("、")} のどれか`);
  }
  return { url, format: (format as NotifyFormat | undefined) ?? guessNotifyFormat(url) };
}

export type OAuthConfig = {
  googleClientId: string;
  googleClientSecret: string;
  /** ログインしてよい Google のアカウントのメール (小文字) */
  allowedEmails: string[];
};

function readOAuthConfig(env: Vars): OAuthConfig | undefined {
  const googleClientId = text(env, "GOOGLE_CLIENT_ID") ?? "";
  const googleClientSecret = text(env, "GOOGLE_CLIENT_SECRET") ?? "";
  const allowedEmails = (text(env, "ALLOWED_EMAILS") ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email !== "");
  const set = [googleClientId !== "", googleClientSecret !== "", allowedEmails.length > 0];
  if (set.every((v) => !v)) return undefined;
  if (!set.every((v) => v)) {
    throw new Error("GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET、ALLOWED_EMAILS は 3 つとも設定する");
  }
  return { googleClientId, googleClientSecret, allowedEmails };
}

function readSwitch(env: Vars, name: keyof Env, fallback: boolean): boolean {
  const value = text(env, name)?.toLowerCase();
  if (value === undefined) return fallback;
  if (value === "on") return true;
  if (value === "off") return false;
  throw new Error(`${name} は on か off`);
}

/**
 * @param requestOrigin 受けたリクエストのオリジン。PUBLIC_URL を書いていなければ、これを外から見た URL にする。
 *   Workers に届くリクエストのホストは、この Worker に向けたもの (workers.dev か、付けたドメイン) だけなので、
 *   送る人が偽ることはできない。Cron の仕事は URL を使わないので、渡さなければ http://localhost にしておく
 */
export function readConfig(env: Vars, requestOrigin = "http://localhost"): Config {
  const missing = (["LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN"] as const).filter(
    (name) => text(env, name) === undefined,
  );
  if (missing.length > 0) throw new Error(`設定がない: ${missing.join(", ")}`);
  const number = (name: keyof Env, fallback: number) => Number(text(env, name) ?? fallback);
  return {
    publicUrl: new URL(text(env, "PUBLIC_URL") ?? requestOrigin),
    lineChannelSecret: text(env, "LINE_CHANNEL_SECRET") as string,
    lineChannelAccessToken: text(env, "LINE_CHANNEL_ACCESS_TOKEN") as string,
    notify: readNotify(env),
    notifyAddressed: readSwitch(env, "NOTIFY_ADDRESSED", true),
    mediaRetentionDays: number("MEDIA_RETENTION_DAYS", 365),
    quotaWarn: number("QUOTA_WARN", 20),
    sendsPerHour: number("SENDS_PER_HOUR", 10),
    accountName: text(env, "ACCOUNT_NAME") ?? "このアカウント",
    statusReply: readSwitch(env, "STATUS_REPLY", true),
    oauth: readOAuthConfig(env),
  };
}
