import { createRequire } from "node:module";
import { readFileSync, readdirSync } from "node:fs";
import type { Db, Param, Stmt } from "../../apps/api/src/db";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

/** Test-only adapter over node:sqlite. NOT a substitute for D1 verification. */
export function memoryDb(): Db & { raw: InstanceType<typeof DatabaseSync> } {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  const dir = new URL("../../migrations/", import.meta.url);
  for (const f of readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort())
    raw.exec(readFileSync(new URL(f, dir), "utf8"));
  const p = (x?: Param[]) => x ?? [];
  return {
    raw,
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
  };
}
