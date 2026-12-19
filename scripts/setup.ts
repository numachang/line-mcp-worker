/**
 * 入れる手順をまとめてする (README の「入れる」)。何度動かしてもよく、済んだところは飛ばす。
 *
 *   npm run setup
 *
 * 1. Cloudflare にログインする (まだなら)
 * 2. wrangler.jsonc をひな形から作り、D1 を作って id を書く。R2 を使うかを聞く
 * 3. LINE のチャネルアクセストークンを確かめ、公式アカウントの名前を ACCOUNT_NAME に書く
 * 4. マイグレーションを当て、シークレットと一緒にデプロイする
 * 5. LINE の Webhook URL を設定し、届くかを確かめる
 * LINE の Developers Console と Manager の画面でしかできない設定は、確かめられるものは確かめ、最後に一覧で示す。
 */
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface, type Interface } from "node:readline/promises";

const ROOT = path.join(import.meta.dirname, "..");
const WRANGLER = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const CONFIG = path.join(ROOT, "wrangler.jsonc");
const EXAMPLE = path.join(ROOT, "wrangler.example.jsonc");
const DB_NAME = "line-mcp-worker";
const BUCKET_NAME = "line-mcp-worker-media";
const DB_ID_PLACEHOLDER = "<wrangler d1 create line-mcp-worker が出す id>";
const ACCOUNT_PLACEHOLDER = "<公式アカウントの名前>";
const LINE_API = "https://api.line.me/v2/bot";

/** ひな形の D1 の id の場所に、作った D1 の id を書く */
export function withDatabaseId(config: string, id: string): string {
  return config.replace(JSON.stringify(DB_ID_PLACEHOLDER), JSON.stringify(id));
}

/** ひな形の ACCOUNT_NAME に、公式アカウントの名前を書く */
export function withAccountName(config: string, name: string): string {
  return config.replace(JSON.stringify(ACCOUNT_PLACEHOLDER), JSON.stringify(name));
}

/** コメントにしてある r2_buckets の行を生かす */
export function withR2(config: string): string {
  return config.replace(/^(\s*)\/\/\s*("r2_buckets"\s*:)/m, "$1$2");
}

export function usesR2(config: string): boolean {
  return /^\s*"r2_buckets"\s*:/m.test(config);
}

/** 外から見た URL。PUBLIC_URL を書いていればそれ、なければ wrangler deploy の出力から */
export function deployedUrl(config: string, deployOutput: string): string | undefined {
  const publicUrl = /^\s*"PUBLIC_URL"\s*:\s*"(https:\/\/[^"<>]+)"/m.exec(config)?.[1];
  if (publicUrl !== undefined) return publicUrl.replace(/\/$/, "");
  const custom = /^\s*([a-z0-9.-]+) \(custom domain\)/m.exec(deployOutput)?.[1];
  if (custom !== undefined) return `https://${custom}`;
  return /https:\/\/[a-z0-9.-]+\.workers\.dev/.exec(deployOutput)?.[0];
}

function step(title: string) {
  console.log(`\n== ${title}`);
}

/** wrangler を動かす。capture なら標準出力を返す (入力は渡さない) */
function wrangler(args: string[], options: { capture?: boolean } = {}) {
  const result = spawnSync(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  return { ok: result.status === 0, out: result.stdout ?? "" };
}

/** wrangler deploy。サブドメインを決めるなどの問いに答えられるよう入力はつなぎ、出力は見せながら取っておく */
function deploy(args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WRANGLER, "deploy", ...args], {
      cwd: ROOT,
      stdio: ["inherit", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      process.stdout.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ ok: code === 0, out }));
  });
}

function findDatabase(): string | undefined {
  const { ok, out } = wrangler(["d1", "list", "--json"], { capture: true });
  if (!ok) return undefined;
  const list = JSON.parse(out) as { uuid: string; name: string }[];
  return list.find((db) => db.name === DB_NAME)?.uuid;
}

function secretNames(): Set<string> {
  const { ok, out } = wrangler(["secret", "list", "--format", "json"], { capture: true });
  if (!ok) return new Set();
  try {
    return new Set((JSON.parse(out) as { name: string }[]).map((s) => s.name));
  } catch {
    return new Set();
  }
}

/** 入れた文字を画面に出さずに聞く (トークンなど) */
async function askHidden(rl: Interface, question: string): Promise<string> {
  const writer = rl as unknown as { _writeToOutput(text: string): void };
  const original = writer._writeToOutput.bind(rl);
  writer._writeToOutput = (text) => {
    if (text.startsWith(question)) original(text);
  };
  try {
    return (await rl.question(question)).trim();
  } finally {
    writer._writeToOutput = original;
    process.stdout.write("\n");
  }
}

async function askYes(rl: Interface, question: string): Promise<boolean> {
  return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
}

async function line<T>(token: string, url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${LINE_API}${url}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
  if (!response.ok) {
    throw new Error(`LINE ${response.status}: ${url} ${(await response.text()).slice(0, 300)}`);
  }
  return (await response.json()) as T;
}

type BotInfo = { displayName: string; basicId: string; chatMode?: string };

async function main() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const todo: string[] = [];
  try {
    step("Cloudflare にログインする");
    const whoami = spawnSync(process.execPath, [WRANGLER, "whoami", "--json"], { stdio: "ignore" });
    if (whoami.status === 0) console.log("ログイン済み");
    else if (!wrangler(["login"]).ok) throw new Error("ログインできなかった");

    step("wrangler.jsonc");
    if (!existsSync(CONFIG)) {
      copyFileSync(EXAMPLE, CONFIG);
      console.log("wrangler.example.jsonc から作った");
    }
    let config = readFileSync(CONFIG, "utf8");
    const save = (next: string) => {
      config = next;
      writeFileSync(CONFIG, config);
    };

    step("D1 (メッセージなどの置き場)");
    if (config.includes(DB_ID_PLACEHOLDER)) {
      let id = findDatabase();
      if (id === undefined) {
        wrangler(["d1", "create", DB_NAME, "--location", "apac", "--update-config=false"], {
          capture: true,
        });
        id = findDatabase();
      }
      if (id === undefined) throw new Error(`D1 (${DB_NAME}) を作れなかった`);
      save(withDatabaseId(config, id));
      console.log(`${DB_NAME} (${id}) を wrangler.jsonc に書いた`);
    } else {
      console.log("wrangler.jsonc に書いてある");
    }

    step("R2 (画像などの置き場。なくてもよい)");
    if (usesR2(config)) {
      console.log("使う設定になっている");
    } else {
      console.log("使わなければ D1 に置く (1 つ 1.4 MB まで)。R2 は支払い方法の登録が要る");
      if (await askYes(rl, "R2 を使う?")) {
        const created = wrangler(["r2", "bucket", "create", BUCKET_NAME]);
        if (!created.ok) console.log("(作れなかった。すでにあるなら、そのまま使う)");
        save(withR2(config));
        console.log("wrangler.jsonc の r2_buckets を生かした");
      }
    }

    step("LINE のチャネル (Developers Console の「Messaging API設定」と「チャネル基本設定」)");
    const existing = secretNames();
    const keep = (name: string) => (existing.has(name) ? " (空のままなら今のまま)" : "");
    const secrets: Record<string, string> = {};
    let token: string;
    do {
      token = await askHidden(
        rl,
        `チャネルアクセストークン (長期)${keep("LINE_CHANNEL_ACCESS_TOKEN")}: `,
      );
    } while (token === "" && !existing.has("LINE_CHANNEL_ACCESS_TOKEN"));
    let bot: BotInfo | undefined;
    if (token !== "") {
      bot = await line<BotInfo>(token, "/info");
      console.log(`公式アカウント: ${bot.displayName} (${bot.basicId})`);
      secrets.LINE_CHANNEL_ACCESS_TOKEN = token;
    }
    let secret: string;
    do {
      secret = await askHidden(rl, `チャネルシークレット${keep("LINE_CHANNEL_SECRET")}: `);
    } while (secret === "" && !existing.has("LINE_CHANNEL_SECRET"));
    if (secret !== "") secrets.LINE_CHANNEL_SECRET = secret;
    const notify = await askHidden(
      rl,
      existing.has("NOTIFY_WEBHOOK")
        ? "知らせの webhook の URL (空のままなら今のまま): "
        : "知らせの webhook の URL (Discord、Slack、ntfy など。受けないなら空のまま): ",
    );
    if (notify !== "") secrets.NOTIFY_WEBHOOK = notify;
    if (bot !== undefined && config.includes(ACCOUNT_PLACEHOLDER)) {
      save(withAccountName(config, bot.displayName));
      console.log(`ACCOUNT_NAME を「${bot.displayName}」にした`);
    }

    step("デプロイする");
    if (!wrangler(["d1", "migrations", "apply", "DB", "--remote"]).ok) {
      throw new Error("マイグレーションを当てられなかった");
    }
    const dir = mkdtempSync(path.join(tmpdir(), "line-mcp-worker-"));
    const secretsFile = path.join(dir, "secrets.json");
    let deployed: { ok: boolean; out: string };
    try {
      writeFileSync(secretsFile, JSON.stringify(secrets), { mode: 0o600 });
      deployed = await deploy(
        Object.keys(secrets).length === 0 ? [] : ["--secrets-file", secretsFile],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    if (!deployed.ok) throw new Error("デプロイできなかった");
    let url = deployedUrl(config, deployed.out);
    if (url === undefined) {
      url = (await rl.question("Worker の URL (https://...): ")).trim().replace(/\/$/, "");
    }
    const health = await fetch(`${url}/healthz`).catch(() => undefined);
    console.log(
      `${url}/healthz: ${health?.ok ? "ok" : `だめ (${health?.status ?? "つながらない"})`}`,
    );

    step("LINE の Webhook");
    const endpoint = `${url}/webhook/line`;
    if (token === "") {
      console.log("トークンを入れなかったので飛ばす");
      todo.push(`Developers Console の「Messaging API設定」で、Webhook URL を ${endpoint} にする`);
    } else {
      await line(token, "/channel/webhook/endpoint", {
        method: "PUT",
        body: JSON.stringify({ endpoint }),
      });
      console.log(`Webhook URL を ${endpoint} にした`);
      const test = await line<{ success: boolean; statusCode: number; reason: string }>(
        token,
        "/channel/webhook/test",
        { method: "POST", body: JSON.stringify({ endpoint }) },
      );
      console.log(
        test.success
          ? "LINE から届いた"
          : `LINE から届かなかった (${test.statusCode} ${test.reason})。チャネルシークレットを確かめる`,
      );
      const info = await line<{ active: boolean }>(token, "/channel/webhook/endpoint");
      if (!info.active) {
        todo.push("Developers Console の「Messaging API設定」で、「Webhook の利用」をオンにする");
      }
      if (bot?.chatMode !== "chat") {
        todo.push("Manager の「応答設定」で、チャットをオンにする (既読を付けるのに要る)");
      }
    }

    step("あとは画面でする");
    todo.push(
      "Developers Console の「Messaging API設定」で、「Webhook の再送」と「グループトーク・複数人トークへの参加を許可する」をオンにする",
      "Manager の「応答設定」で、応答メッセージとあいさつメッセージをオフにする (自動で送ると通数を使う)",
      `公式アカウントを友だちに足す: https://line.me/R/ti/p/${encodeURIComponent(bot?.basicId ?? "<ベーシックID>")}`,
      "グループに招待してから、npm run admin -- conversations:list と conversations:allow <id> で許可する",
      "AI からつなぐ: npm run admin -- token:create --name <名前> --write (README の「AI からつなぐ」)",
    );
    for (const [i, item] of todo.entries()) console.log(`${i + 1}. ${item}`);
  } finally {
    rl.close();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
