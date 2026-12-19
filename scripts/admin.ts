/**
 * 手元から D1 を操作する管理のコマンド。wrangler d1 execute で、wrangler.jsonc の DB に対して動く。
 * wrangler のログイン (npx wrangler login) か、CLOUDFLARE_API_TOKEN が要る。
 *
 *   npm run admin -- conversations:list               会話の一覧 (許可していないグループも)
 *   npm run admin -- conversations:allow <id>         送り先として許可する。グループは発言の保存と MCP から見えるのも
 *   npm run admin -- conversations:disallow <id>      やめる (保存したものは残る)
 *   npm run admin -- conversations:leave <id>         グループから退出する (LINE_CHANNEL_ACCESS_TOKEN が要る)
 *   npm run admin -- token:create --name <名前> [--write]
 *   npm run admin -- token:list
 *   npm run admin -- token:revoke <id>
 *   npm run admin -- oauth:list                       OAuth で許可したクライアント
 *   npm run admin -- oauth:revoke <id>                その許可を取り消す (トークンもすぐ使えなくなる)
 *   npm run admin -- export [--out <file>] [--media <dir>]
 *                                                     会話・人・メッセージを JSON に書き出す。--media なら画像なども
 *
 * --local を付けると、wrangler dev の手元の D1 に対して動く。
 * --config <file> (-c) を付けると、wrangler.jsonc の代わりにその設定の DB に対して動く (wrangler の -c と同じ)。
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const WRANGLER = path.join(
  import.meta.dirname,
  "..",
  "node_modules",
  "wrangler",
  "bin",
  "wrangler.js",
);
const CONVERSATION_ID = /^[CRU][0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    name: { type: "string" },
    write: { type: "boolean", default: false },
    local: { type: "boolean", default: false },
    out: { type: "string" },
    media: { type: "string" },
    config: { type: "string", short: "c" },
  },
});
/** wrangler に渡す設定のファイル。なければ wrangler と同じく、今いるフォルダーの wrangler.jsonc */
const CONFIG_ARGS = values.config === undefined ? [] : ["--config", values.config];
const [command, id] = positionals;

/** SQL の値。wrangler d1 execute は値を別に渡せないので、SQLite の書き方で埋める */
function literal(value: string | number | null): string {
  if (value === null) return "NULL";
  if (typeof value === "number") return String(value);
  return `'${value.replaceAll("'", "''")}'`;
}

function sql(strings: TemplateStringsArray, ...params: (string | number | null)[]): string {
  return strings.reduce(
    (out, part, i) =>
      out + part + (i < params.length ? literal(params[i] as string | number | null) : ""),
    "",
  );
}

function query<T>(statement: string): T[] {
  const out = execFileSync(
    process.execPath,
    [
      WRANGLER,
      "d1",
      "execute",
      "DB",
      values.local ? "--local" : "--remote",
      "--json",
      ...CONFIG_ARGS,
      "--command",
      statement,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  return (JSON.parse(out) as { results: T[] }[]).flatMap((r) => r.results);
}

function wrangler(args: string[]) {
  execFileSync(process.execPath, [WRANGLER, ...args], { stdio: ["ignore", "ignore", "inherit"] });
}

/** 設定 (--config か、今いるフォルダーの wrangler.jsonc) で R2 を使っていれば、そのバケットの名前 */
function r2Bucket(): string | undefined {
  const file = path.resolve(values.config ?? "wrangler.jsonc");
  if (!existsSync(file)) return undefined;
  const config = readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
  return /"r2_buckets"\s*:\s*\[\s*\{[^}]*"bucket_name"\s*:\s*"([^"]+)"/.exec(config)?.[1];
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "audio/x-m4a": "m4a",
  "audio/mp4": "m4a",
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/**
 * 会話・人・メッセージを JSON に書き出す (ほかへ移す、手元に残す)。トークンや OAuth の表は出さない。
 * --media <dir> なら、残っている画像などを <dir>/<メッセージの id>.<拡張子> に書く
 */
function exportAll() {
  const out = values.out ?? `line-mcp-worker-export-${new Date().toISOString().slice(0, 10)}.json`;
  const conversations = query<{
    id: string;
    kind: string;
    name: string | null;
    allowed: number;
    joined: number;
    created_at: number;
  }>("SELECT id, kind, name, allowed, joined, created_at FROM conversations ORDER BY created_at");
  const members = query<{ user_id: string; seen_in: string; display_name: string | null }>(
    "SELECT user_id, seen_in, display_name FROM members ORDER BY user_id",
  );
  type Row = {
    seq: number;
    id: string;
    conversation_id: string;
    user_id: string | null;
    at: number;
    type: string;
    text: string | null;
    detail: string | null;
    quoted_message_id: string | null;
    unsent: number;
    media_status: string | null;
    media_type: string | null;
    media_size: number | null;
    media_key: string | null;
  };
  const messages: Row[] = [];
  for (let last = 0; ; ) {
    const page = query<Row>(
      sql`SELECT seq, id, conversation_id, user_id, at, type, text, detail, quoted_message_id, unsent,
                 media_status, media_type, media_size, media_key
          FROM messages WHERE seq > ${last} ORDER BY seq LIMIT 500`,
    );
    messages.push(...page);
    const next = page.at(-1);
    if (next === undefined) break;
    last = next.seq;
  }

  const files = new Map<string, string>();
  if (values.media !== undefined) {
    const dir = values.media;
    mkdirSync(dir, { recursive: true });
    const bucket = r2Bucket();
    for (const m of messages) {
      if (m.media_status !== "stored") continue;
      const key = m.media_key ?? m.id;
      const file = path.join(dir, `${m.id}.${EXTENSIONS[m.media_type ?? ""] ?? "bin"}`);
      if (bucket !== undefined) {
        wrangler([
          "r2",
          "object",
          "get",
          `${bucket}/${key}`,
          values.local ? "--local" : "--remote",
          ...CONFIG_ARGS,
          "--file",
          file,
        ]);
      } else {
        const [row] = query<{ data: string }>(sql`SELECT data FROM media WHERE key = ${key}`);
        if (row === undefined) continue;
        writeFileSync(file, Buffer.from(row.data, "base64"));
      }
      files.set(m.id, path.basename(file));
    }
  }

  const data = {
    exportedAt: new Date().toISOString(),
    conversations: conversations.map((c) => ({
      id: c.id,
      kind: c.kind,
      name: c.name,
      allowed: c.allowed === 1,
      joined: c.joined === 1,
      createdAt: iso(c.created_at),
    })),
    members: members.map((m) => ({ userId: m.user_id, name: m.display_name, seenIn: m.seen_in })),
    messages: messages.map((m) => ({
      id: m.id,
      conversationId: m.conversation_id,
      // null はこのアカウントが送ったもの
      userId: m.user_id,
      at: iso(m.at),
      type: m.type,
      ...(m.text !== null && { text: m.text }),
      ...(m.detail !== null && { detail: JSON.parse(m.detail) as unknown }),
      ...(m.quoted_message_id !== null && { quotedId: m.quoted_message_id }),
      ...(m.unsent === 1 && { unsent: true }),
      ...(m.media_status !== null && {
        media: {
          status: m.media_status,
          type: m.media_type,
          size: m.media_size,
          ...(files.has(m.id) && { file: files.get(m.id) }),
        },
      }),
    })),
  };
  writeFileSync(out, `${JSON.stringify(data, null, 2)}\n`);
  console.log(
    `${out} に書いた (会話 ${conversations.length}、人 ${members.length}、メッセージ ${messages.length}` +
      `${values.media === undefined ? "" : `、メディア ${files.size}`})`,
  );
}

function formatJst(ms: number): string {
  return new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace("T", " ");
}

function requireId(pattern: RegExp): string {
  if (id === undefined || !pattern.test(id)) throw new Error(`${command} <id>`);
  return id;
}

async function main() {
  switch (command) {
    case "conversations:list": {
      const rows = query<{
        id: string;
        kind: string;
        name: string | null;
        allowed: number;
        joined: number;
        created_at: number;
      }>(
        "SELECT id, kind, name, allowed, joined, created_at FROM conversations ORDER BY created_at",
      );
      for (const r of rows) {
        const state = [r.allowed ? "許可" : "未許可", r.joined ? "参加中" : "退出済み"].join("・");
        console.log(
          `${r.id}\t${r.kind}\t${r.name ?? "(名前不明)"}\t${state}\t${formatJst(r.created_at)}`,
        );
      }
      return;
    }
    case "conversations:allow":
    case "conversations:disallow": {
      const allowed = command === "conversations:allow" ? 1 : 0;
      const target = requireId(CONVERSATION_ID);
      const rows = query<{ id: string }>(
        sql`UPDATE conversations SET allowed = ${allowed} WHERE id = ${target} RETURNING id`,
      );
      if (rows.length === 0) throw new Error(`会話がない: ${target}`);
      console.log(allowed ? "許可した" : "許可をやめた");
      return;
    }
    case "conversations:leave": {
      const target = requireId(CONVERSATION_ID);
      const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
      if (!token) throw new Error("LINE_CHANNEL_ACCESS_TOKEN が要る");
      const [row] = query<{ kind: string }>(
        sql`SELECT kind FROM conversations WHERE id = ${target}`,
      );
      if (row === undefined) throw new Error(`会話がない: ${target}`);
      if (row.kind === "user") throw new Error("1 対 1 の会話からは退出できない");
      const response = await fetch(`https://api.line.me/v2/bot/${row.kind}/${target}/leave`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error(`LINE ${response.status}: ${await response.text()}`);
      query(sql`UPDATE conversations SET joined = 0, allowed = 0 WHERE id = ${target}`);
      console.log("退出した");
      return;
    }
    case "token:create": {
      if (!values.name) throw new Error("token:create --name <名前> [--write]");
      const tokenId = randomUUID();
      const token = `lmcp_${randomBytes(32).toString("base64url")}`;
      const hash = createHash("sha256").update(token).digest("hex");
      query(
        sql`INSERT INTO tokens (id, name, hash, scopes, created_at)
            VALUES (${tokenId}, ${values.name}, ${hash}, ${values.write ? "read write" : "read"}, ${Date.now()})`,
      );
      console.log(`id: ${tokenId}`);
      console.log(`token: ${token}`);
      console.log("(token はここでしか見られない。控えておく)");
      return;
    }
    case "token:list": {
      const rows = query<{
        id: string;
        name: string;
        scopes: string;
        created_at: number;
        last_used_at: number | null;
      }>("SELECT id, name, scopes, created_at, last_used_at FROM tokens ORDER BY created_at");
      for (const t of rows) {
        const used = t.last_used_at === null ? "未使用" : formatJst(t.last_used_at);
        console.log(`${t.id}\t${t.name}\t${t.scopes}\t${formatJst(t.created_at)}\t${used}`);
      }
      return;
    }
    case "token:revoke": {
      const target = requireId(UUID);
      const rows = query(sql`DELETE FROM tokens WHERE id = ${target} RETURNING id`);
      console.log(rows.length > 0 ? "取り消した" : `トークンがない: ${target}`);
      return;
    }
    case "oauth:list": {
      const rows = query<{
        id: string;
        client_name: string | null;
        email: string;
        scopes: string;
        created_at: number;
        last_used_at: number | null;
      }>(
        `SELECT g.id, c.name AS client_name, g.email, g.scopes, g.created_at, g.last_used_at
         FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id ORDER BY g.created_at`,
      );
      for (const g of rows) {
        const used = g.last_used_at === null ? "未使用" : formatJst(g.last_used_at);
        console.log(
          `${g.id}\t${g.client_name ?? "(名前なし)"}\t${g.email}\t${g.scopes}\t${formatJst(g.created_at)}\t${used}`,
        );
      }
      return;
    }
    case "oauth:revoke": {
      const target = requireId(UUID);
      const rows = query(sql`DELETE FROM oauth_grants WHERE id = ${target} RETURNING id`);
      console.log(rows.length > 0 ? "取り消した" : `許可がない: ${target}`);
      return;
    }
    case "export":
      exportAll();
      return;
    default:
      throw new Error(`知らないコマンド: ${command ?? "(なし)"}。scripts/admin.ts の先頭を見る`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
