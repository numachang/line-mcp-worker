import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/*
 * テストで使う D1 の代わり。node:sqlite のメモリの DB に migrations/ を当て、このサーバーが使う
 * D1 の API (prepare → bind → first / all / run) だけを同じ形で返す。
 */

const MIGRATIONS = path.join(import.meta.dirname, "..", "migrations");

class Statement {
  private params: SQLInputValue[] = [];
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
  ) {}
  bind(...params: SQLInputValue[]) {
    this.params = params;
    return this;
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null;
  }
  async all<T>() {
    return { results: this.db.prepare(this.sql).all(...this.params) as T[], success: true };
  }
  async run() {
    const { changes } = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(changes) } };
  }
}

export function createTestD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const file of readdirSync(MIGRATIONS).sort()) {
    db.exec(readFileSync(path.join(MIGRATIONS, file), "utf8"));
  }
  return { prepare: (sql: string) => new Statement(db, sql) } as unknown as D1Database;
}
