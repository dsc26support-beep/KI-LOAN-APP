/*
 * Turns a local SQLite database, made with applyMigrations, into one SQL file for an EMPTY Cloudflare D1 database.
 * Used by the hosted demo copy and by a new lender's copy. Touches no network.
 */
import type { FileDb } from "../apps/api/src/node/sqliteFile";

// operator_migrations is replaced by d1_migrations below; the other two only matter to the computer they were made on
const LEAVE_OUT = new Set(["operator_migrations", "sessions", "rate_limits"]);
const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const lit = (v: unknown) =>
  v === null
    ? "NULL"
    : typeof v === "number" || typeof v === "bigint"
      ? String(v)
      : `'${String(v).replace(/'/g, "''")}'`;

/** Tables, then rows, then indexes and triggers. `migrations` are the file names already applied to `db`. */
export async function exportForD1(
  db: FileDb,
  migrations: string[],
): Promise<{ sql: string; tables: number; rows: number }> {
  const objects = await db.all<{ type: string; name: string; sql: string }>(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
  );
  const out = ["PRAGMA defer_foreign_keys = ON;"];
  const tables = objects.filter(
    (o) => o.type === "table" && o.name !== "operator_migrations",
  );
  for (const t of tables) out.push(`${t.sql};`);
  let rows = 0;
  for (const t of tables) {
    if (LEAVE_OUT.has(t.name)) continue;
    for (const r of await db.all<Record<string, unknown>>(
      `SELECT * FROM ${q(t.name)}`,
    )) {
      out.push(
        `INSERT INTO ${q(t.name)} (${Object.keys(r).map(q).join(",")}) VALUES (${Object.values(r).map(lit).join(",")});`,
      );
      rows++;
    }
  }
  for (const o of objects.filter((x) => x.type !== "table"))
    out.push(`${o.sql};`);
  // so that later `wrangler d1 migrations apply` runs only what is new
  out.push(
    "CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);",
  );
  for (const n of migrations)
    out.push(`INSERT INTO d1_migrations(name) VALUES (${lit(n)});`);
  return { sql: `${out.join("\n")}\n`, tables: tables.length, rows };
}
