import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Db, Param, Stmt } from "../db";

/*
 * Node-only (operator tooling). NEVER imported by the Worker: it uses node:sqlite and the file system.
 * A local SQLite file is what `wrangler dev` uses as its local D1, so this lets the operator CLI act on a local/dev database.
 * It is NOT Cloudflare D1: a remote D1 is a different backend that has not been built or verified.
 */

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

export type FileDb = Db & {
  /** multi-statement script (used for migrations only) */
  exec(sql: string): void;
  close(): void;
};

export function openSqliteFile(
  path: string,
  o: { create?: boolean } = {},
): FileDb {
  // a typo must not silently create an empty database
  if (!o.create && !existsSync(path))
    throw new Error("database file does not exist");
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA foreign_keys = ON");
  const p = (x?: Param[]) => x ?? [];
  return {
    async first<T>(sql: string, params?: Param[]) {
      return ((raw.prepare(sql).get(...p(params)) as T | undefined) ??
        null) as T | null;
    },
    async all<T>(sql: string, params?: Param[]) {
      return raw.prepare(sql).all(...p(params)) as T[];
    },
    async run(sql: string, params?: Param[]) {
      return { changes: Number(raw.prepare(sql).run(...p(params)).changes) };
    },
    async batch(stmts: Stmt[]) {
      raw.exec("BEGIN");
      try {
        for (const s of stmts) raw.prepare(s.sql).run(...s.params);
        raw.exec("COMMIT");
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
    exec(sql: string) {
      raw.exec(sql);
    },
    close() {
      raw.close();
    },
  };
}

/**
 * Applies the forward-only migrations in file-name order, each file in its own transaction together with the record that it was
 * applied. Never drops or edits anything by itself; a file already recorded is skipped. Returns the names applied this run.
 */
export async function applyMigrations(
  db: FileDb,
  migrationsDir: string,
  now: () => string = () => new Date().toISOString(),
  only: (name: string) => boolean = () => true,
): Promise<string[]> {
  db.exec(
    "CREATE TABLE IF NOT EXISTS operator_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  const done = new Set(
    (
      await db.all<{ name: string }>("SELECT name FROM operator_migrations")
    ).map((r) => r.name),
  );
  const applied: string[] = [];
  for (const f of readdirSync(migrationsDir)
    .filter((n) => /^\d{4}_.+\.sql$/.test(n))
    .sort()) {
    if (done.has(f) || !only(f)) continue;
    db.exec("BEGIN");
    try {
      db.exec(readFileSync(join(migrationsDir, f), "utf8"));
      await db.run(
        "INSERT INTO operator_migrations(name, applied_at) VALUES (?, ?)",
        [f, now()],
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    applied.push(f);
  }
  return applied;
}
