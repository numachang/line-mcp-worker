import { type Config, type Env, type NotifyTarget, readConfig } from "./config";
import { type Db, get, run } from "./db";
import { createLineApi, type LineApi } from "./line";

export type Deps = {
  db: Db;
  line: LineApi;
  config: Config;
  /** 画像などのメディアの置き場 (R2、なければ D1)。キーはメッセージの id */
  media: MediaStore;
  now: () => number;
  /** 外への HTTP (Google のログイン、送る画像を取る)。テストで差し替える */
  fetch: typeof fetch;
  /** 利用者への知らせ (NOTIFY_WEBHOOK。Discord、Slack、ntfy など)。失敗しても処理は止めない */
  notify: (text: string) => Promise<void>;
};

export interface MediaStore {
  /** 1 つに置ける大きさ (バイト)。undefined なら限りなし */
  readonly maxBytes?: number;
  put(key: string, data: ArrayBuffer, contentType: string): Promise<void>;
  get(key: string): Promise<ArrayBuffer | undefined>;
  delete(key: string): Promise<void>;
}

function r2Media(bucket: R2Bucket): MediaStore {
  return {
    async put(key, data, contentType) {
      await bucket.put(key, data, { httpMetadata: { contentType } });
    },
    async get(key) {
      return (await bucket.get(key))?.arrayBuffer();
    },
    async delete(key) {
      await bucket.delete(key);
    },
  };
}

/**
 * D1 に置くときの 1 つの大きさの上限。D1 の 1 行は 2 MB までで、base64 にすると 4/3 倍になる
 * (https://developers.cloudflare.com/d1/platform/limits/)
 */
export const D1_MEDIA_MAX_BYTES = 1_400_000;

/**
 * R2 を使わないとき (MEDIA のバインディングがない) の置き場。R2 は無料の枠の中でも支払い方法の登録が要るので、
 * なくても動くようにする。大きさは D1_MEDIA_MAX_BYTES まで (超えるものは jobs.ts が置かずに印だけ付ける)
 */
export function d1Media(db: Db): MediaStore {
  return {
    maxBytes: D1_MEDIA_MAX_BYTES,
    async put(key, data, contentType) {
      await run(
        db,
        `INSERT INTO media (key, content_type, data) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET content_type = excluded.content_type, data = excluded.data`,
        key,
        contentType,
        Buffer.from(data).toString("base64"),
      );
    },
    async get(key) {
      const row = await get<{ data: string }>(db, "SELECT data FROM media WHERE key = ?", key);
      if (row === undefined) return undefined;
      const bytes = Buffer.from(row.data, "base64");
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
    },
    async delete(key) {
      await run(db, "DELETE FROM media WHERE key = ?", key);
    },
  };
}

/** @param requestOrigin 受けたリクエストのオリジン (config.ts の readConfig) */
export function createDeps(env: Env, requestOrigin?: string): Deps {
  const config = readConfig(env, requestOrigin);
  return {
    db: env.DB,
    line: createLineApi(config.lineChannelAccessToken),
    config,
    media: env.MEDIA === undefined ? d1Media(env.DB) : r2Media(env.MEDIA),
    now: Date.now,
    fetch: (input, init) => fetch(input, init),
    notify: createNotify(config.notify),
  };
}

/** 知らせを、送り先の形 (config.ts の NotifyFormat) にして送る。送り先がなければログに出す */
export function createNotify(
  target: NotifyTarget | undefined,
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): Deps["notify"] {
  return async (text) => {
    if (target === undefined) {
      console.log(`[notify] ${text}`);
      return;
    }
    const message = `[line-mcp-worker] ${text}`;
    const init: RequestInit =
      target.format === "text"
        ? {
            headers: { "content-type": "text/plain; charset=utf-8", title: "line-mcp-worker" },
            body: text,
          }
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              target.format === "discord" ? { content: message.slice(0, 2000) } : { text: message },
            ),
          };
    try {
      const response = await fetchFn(target.url, { method: "POST", ...init });
      if (!response.ok) console.error(`知らせを送れない: ${response.status}`);
    } catch (error) {
      console.error("知らせを送れない", error);
    }
  };
}
