import { get } from "./db";
import type { Deps } from "./deps";
import { type ImageType, sentImageUrl, sniffImage } from "./media";

/*
 * 送る画像 (docs/design.md の「画像を送る」)。LINE の画像のメッセージは、画像の URL を渡すと LINE がそこへ
 * 取りに来る。なので、送る画像をメディアの置き場に out-<clientMessageId> のキーで置き、署名を付けた URL
 * (/media/<キー>?s=<署名>。media.ts) で出す。
 *
 * - 形は JPEG か PNG だけ (LINE の決まり)。中身の先頭のバイトで見分ける
 * - 大きさは 1 MB まで。LINE はプレビューを 1 MB まで、元の画像を 10 MB まで受けるが、縮める手段を持たないので、
 *   同じ URL を両方に渡す
 */

export const SEND_IMAGE_MAX_BYTES = 1_000_000;

export type PreparedImage = { key: string; url: string; contentType: ImageType; size: number };

export type ImageRefusal =
  | { code: "image_not_found"; message: string }
  | { code: "image_unavailable"; message: string }
  | { code: "image_too_large"; message: string }
  | { code: "image_type_not_supported"; message: string };

/** 本文を max バイトまで読む。超えたら "too_large" */
async function readAtMost(response: Response, max: number): Promise<ArrayBuffer | "too_large"> {
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > max) {
    await response.body?.cancel();
    return "too_large";
  }
  if (response.body === null) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > max) return "too_large";
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

/**
 * 送る画像を用意する。imageUrl なら取りに行き、imageMediaId なら届いた画像を写す。
 * 形と大きさを確かめ、置き場に置いて、LINE に渡す URL を返す
 */
export async function prepareImage(
  deps: Deps,
  input: {
    clientMessageId: string;
    imageUrl?: string | undefined;
    imageMediaId?: string | undefined;
  },
): Promise<PreparedImage | ImageRefusal> {
  let data: ArrayBuffer | "too_large";
  if (input.imageMediaId !== undefined) {
    const row = await get<{ key: string; media_size: number }>(
      deps.db,
      `SELECT coalesce(m.media_key, m.id) AS key, m.media_size FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = ? AND m.media_status = 'stored' AND m.unsent = 0 AND m.media_type LIKE 'image/%'
         AND (c.kind = 'user' OR c.allowed = 1)`,
      input.imageMediaId,
    );
    const stored = row === undefined ? undefined : await deps.media.get(row.key);
    if (stored === undefined) {
      return { code: "image_not_found", message: "その mediaId の画像がない" };
    }
    data = stored.byteLength > SEND_IMAGE_MAX_BYTES ? "too_large" : stored;
  } else {
    const url = input.imageUrl as string;
    let response: Response;
    try {
      response = await deps.fetch(url, { redirect: "follow" });
    } catch (error) {
      return { code: "image_unavailable", message: `画像を取れない: ${String(error)}` };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { code: "image_unavailable", message: `画像を取れない: HTTP ${response.status}` };
    }
    data = await readAtMost(response, SEND_IMAGE_MAX_BYTES);
  }
  if (data === "too_large") {
    return { code: "image_too_large", message: `画像は ${SEND_IMAGE_MAX_BYTES} バイトまで` };
  }
  const contentType = sniffImage(data);
  if (contentType === undefined) {
    return { code: "image_type_not_supported", message: "送れる画像は JPEG か PNG だけ" };
  }
  const key = `out-${input.clientMessageId}`;
  await deps.media.put(key, data, contentType);
  return { key, url: await sentImageUrl(deps, key), contentType, size: data.byteLength };
}
