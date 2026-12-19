import { createHash, randomBytes, randomUUID } from "node:crypto";
import { all, type Db, get, run } from "./db";

/*
 * MCP 用のトークン (ヘッダーに書くクライアント用。CLI の token:create で出す)。
 * DB には SHA-256 だけを置く。中身は発行したときに一度だけ見せる。
 * スコープは read と write (docs/design.md の「認証」)。
 */

export type Scope = "read" | "write";

const PREFIX = "lmcp_";

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function createToken(
  db: Db,
  input: { name: string; write: boolean; now: number },
): Promise<{ id: string; token: string }> {
  const id = randomUUID();
  const token = PREFIX + randomBytes(32).toString("base64url");
  await run(
    db,
    "INSERT INTO tokens (id, name, hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)",
    id,
    input.name,
    hash(token),
    input.write ? "read write" : "read",
    input.now,
  );
  return { id, token };
}

export function listTokens(db: Db) {
  return all<{
    id: string;
    name: string;
    scopes: string;
    created_at: number;
    last_used_at: number | null;
  }>(db, "SELECT id, name, scopes, created_at, last_used_at FROM tokens ORDER BY created_at");
}

export async function revokeToken(db: Db, id: string): Promise<boolean> {
  return (await run(db, "DELETE FROM tokens WHERE id = ?", id)).changes > 0;
}

export async function authenticateToken(
  db: Db,
  token: string,
  now: number,
): Promise<{ id: string; scopes: Scope[] } | undefined> {
  const row = await get<{ id: string; scopes: string }>(
    db,
    "SELECT id, scopes FROM tokens WHERE hash = ?",
    hash(token),
  );
  if (row === undefined) return undefined;
  await run(db, "UPDATE tokens SET last_used_at = ? WHERE id = ?", now, row.id);
  return { id: row.id, scopes: row.scopes.split(" ") as Scope[] };
}
