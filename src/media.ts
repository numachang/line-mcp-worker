import { Hono } from "hono";
import type { AppEnv } from "./app";
import { get } from "./db";
import type { Deps } from "./deps";

/*
 * 外から取れるメディアの URL (/media/<キー>)。署名はチャネルシークレットから作った鍵の HMAC。
 * docs/design.md の「画像を送る」と「ファイルを渡す」。
 *
 * - 送る画像: /media/out-<clientMessageId>?s=<署名>。期限なし (LINE があとから取りに来るので)
 * - 届いたメディアを人や AI に渡す: /media/<メッセージの id>?e=<期限>&s=<署名>。DOWNLOAD_TTL_MS で切れる。
 *   会話の許可を外したり、送信が取り消されたり、期限で消したりしたものは、期限の前でも返さない
 *
 * 届いたファイルは誰が作ったものか分からない。このオリジン (許可の画面と同じ) でスクリプトを動かさないように、
 * その場で開かせるのは、決まった形 (INLINE_TYPES) だけにし、ほかはダウンロードにする
 */

export type ImageType = "image/jpeg" | "image/png";

/** 先頭のバイトで JPEG か PNG かを見分ける。どちらでもなければ undefined */
export function sniffImage(data: ArrayBuffer): ImageType | undefined {
  const b = new Uint8Array(data, 0, Math.min(8, data.byteLength));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length === 8 && png.every((v, i) => b[i] === v)) return "image/png";
  return undefined;
}

export const DOWNLOAD_TTL_MS = 24 * 60 * 60 * 1000;

/** その場で開かせる形。ほかは application/octet-stream のダウンロードにする */
const INLINE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/pdf",
  "video/mp4",
  "audio/mp4",
  "audio/x-m4a",
  "audio/m4a",
  "audio/aac",
]);

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "video/mp4": "mp4",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "aac",
};

async function signingKey(deps: Deps): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`media:${deps.config.lineChannelSecret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signedUrl(deps: Deps, key: string, expiresAt?: number): Promise<string> {
  const payload = expiresAt === undefined ? key : `${key}:${expiresAt}`;
  const signature = await crypto.subtle.sign(
    "HMAC",
    await signingKey(deps),
    new TextEncoder().encode(payload),
  );
  const query = new URLSearchParams();
  if (expiresAt !== undefined) query.set("e", String(expiresAt));
  query.set("s", Buffer.from(signature).toString("base64url"));
  return new URL(`/media/${encodeURIComponent(key)}?${query}`, deps.config.publicUrl).href;
}

/** 送る画像の URL (期限なし) */
export function sentImageUrl(deps: Deps, key: string): Promise<string> {
  return signedUrl(deps, key);
}

/** 届いたメディアを渡す URL。expiresAt (ミリ秒) で切れる */
export function downloadUrl(deps: Deps, messageId: string, expiresAt: number): Promise<string> {
  return signedUrl(deps, messageId, expiresAt);
}

/** 署名を、比べる時間が一定の verify で確かめる。期限のないものは送る画像 (out-) だけ */
async function validSignature(
  deps: Deps,
  key: string,
  signature: string,
  expires: string | undefined,
): Promise<boolean> {
  let payload: string;
  if (expires === undefined) {
    if (!key.startsWith("out-")) return false;
    payload = key;
  } else {
    const expiresAt = Number(expires);
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= deps.now()) return false;
    payload = `${key}:${expiresAt}`;
  }
  return crypto.subtle.verify(
    "HMAC",
    await signingKey(deps),
    Buffer.from(signature, "base64url"),
    new TextEncoder().encode(payload),
  );
}

export type MediaRow = {
  id: string;
  type: string;
  detail: string | null;
  media_type: string;
  media_size: number;
};

/** 届いたメディアの形。LINE がファイルを application/octet-stream で返したときは、名前の拡張子で見る */
export function contentTypeOf(row: MediaRow): string {
  const name = fileNameOf(row).toLowerCase();
  if (row.media_type === "application/octet-stream" && name.endsWith(".pdf")) {
    return "application/pdf";
  }
  return row.media_type;
}

/** ファイルの名前。ファイルのメッセージなら送られたときの名前、ほかは <id>.<拡張子> */
export function fileNameOf(row: MediaRow): string {
  if (row.type === "file" && row.detail !== null) {
    const { fileName } = JSON.parse(row.detail) as { fileName?: unknown };
    if (typeof fileName === "string" && fileName !== "") return fileName;
  }
  return `${row.id}.${EXTENSIONS[row.media_type] ?? "bin"}`;
}

/** 渡すときのヘッダー。決まった形だけその場で開かせ、ほかはダウンロードにしてスクリプトも止める */
function downloadHeaders(row: MediaRow): Record<string, string> {
  const type = contentTypeOf(row);
  const inline = INLINE_TYPES.has(type);
  const name = encodeURIComponent(fileNameOf(row));
  return {
    "content-type": inline ? type : "application/octet-stream",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
    // PDF は sandbox にするとブラウザーの PDF ビューアーが開かないことがある。PDF はこのオリジンでスクリプトを動かさない
    ...(type !== "application/pdf" && { "content-security-policy": "sandbox" }),
  };
}

export const mediaApp = new Hono<AppEnv>();

mediaApp.get("/media/:key", async (c) => {
  const { deps } = c.env;
  const key = c.req.param("key");
  const signature = c.req.query("s");
  const expires = c.req.query("e");
  if (signature === undefined || !(await validSignature(deps, key, signature, expires))) {
    return c.notFound();
  }

  if (expires === undefined) {
    // 送る画像。LINE が取りに来る (送る前に来ることもあるので、メッセージの行はまだないことがある)
    const data = await deps.media.get(key);
    const contentType = data === undefined ? undefined : sniffImage(data);
    if (data === undefined || contentType === undefined) return c.notFound();
    return c.body(data, 200, {
      "content-type": contentType,
      "cache-control": "public, max-age=31536000, immutable",
    });
  }

  const row = await get<MediaRow & { media_key: string | null }>(
    deps.db,
    `SELECT m.id, m.type, m.detail, m.media_type, m.media_size, m.media_key FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.id = ? AND m.media_status = 'stored' AND m.unsent = 0
       AND (c.kind = 'user' OR c.allowed = 1)`,
    key,
  );
  const data = row === undefined ? undefined : await deps.media.get(row.media_key ?? row.id);
  if (row === undefined || data === undefined) return c.notFound();
  return c.body(data, 200, downloadHeaders(row));
});
