/*
 * D1 (Cloudflare の SQLite)。スキーマは migrations/ の SQL で、wrangler d1 migrations apply で当てる。
 * 足すときは新しいファイルを足し、当てたものは変えない。
 * D1 は外部キーの制約をいつも効かせる (ON DELETE CASCADE が動く)。
 */

export type Db = D1Database;

type Param = string | number | null;

export async function get<T>(db: Db, sql: string, ...params: Param[]): Promise<T | undefined> {
  return (
    (await db
      .prepare(sql)
      .bind(...params)
      .first<T>()) ?? undefined
  );
}

export async function all<T>(db: Db, sql: string, ...params: Param[]): Promise<T[]> {
  return (
    await db
      .prepare(sql)
      .bind(...params)
      .all<T>()
  ).results;
}

export async function run(db: Db, sql: string, ...params: Param[]): Promise<{ changes: number }> {
  return {
    changes: (
      await db
        .prepare(sql)
        .bind(...params)
        .run()
    ).meta.changes,
  };
}
