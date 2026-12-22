/*
 * Prepares the FAKE data and the secrets for the hosted demo copy. Touches no network and prints no secret.
 *   npm run hosted:prepare   writes .hosted/ (gitignored, owner-readable only):
 *     seed.sql       tables, fake rows, then indexes and triggers, for an EMPTY D1 database
 *     secrets.json   for `wrangler deploy --secrets-file`
 *     sign-in.txt    one-time sign-in details, to be handed to the owner and then deleted
 * Refuses to replace an existing .hosted folder: its key is the only one that can read the seeded authenticator secret.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyMigrations,
  openSqliteFile,
} from "../apps/api/src/node/sqliteFile";
import { seedDemo } from "./demo-seed";

const root = fileURLToPath(new URL("..", import.meta.url));
const dir = join(root, ".hosted");
if (existsSync(dir)) {
  console.error(".hosted already exists; move it away first");
  process.exit(1);
}
const pepper = randomBytes(32).toString("hex");
const key = randomBytes(32).toString("hex");
const db = openSqliteFile(":memory:", { create: true });
const names = await applyMigrations(db, join(root, "migrations"));
const people = await seedDemo({
  db,
  pepper,
  keyring: { activeKeyId: "hosted-demo-1", keys: { "hosted-demo-1": key } },
});

const LEAVE_OUT = new Set(["operator_migrations", "sessions", "rate_limits"]);
const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const lit = (v: unknown) =>
  v === null
    ? "NULL"
    : typeof v === "number" || typeof v === "bigint"
      ? String(v)
      : `'${String(v).replace(/'/g, "''")}'`;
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
for (const n of names)
  out.push(`INSERT INTO d1_migrations(name) VALUES (${lit(n)});`);

mkdirSync(dir, { mode: 0o700 });
const save = (f: string, s: string) =>
  writeFileSync(join(dir, f), s, { mode: 0o600 });
save("seed.sql", `${out.join("\n")}\n`);
save(
  "secrets.json",
  JSON.stringify({
    SESSION_PEPPER: pepper,
    ENCRYPTION_KEY_ID: "hosted-demo-1",
    ENCRYPTION_KEY: key,
  }),
);
const o = people.owner;
save("sign-in.json", JSON.stringify(people));
save(
  "sign-in.txt",
  `Kiribati Loans, hosted demo copy (sample people and money only)

Lender sign-in
  Email:      ${o.email}
  Password:   ${o.password}

Authenticator app
  Add an account by typing this setup key (time-based, 6 digits):
  ${o.totpSecret}

Recovery codes (each works once, if you lose the authenticator)
${o.recoveryCodes.map((c) => `  ${c}`).join("\n")}

Keep this private and never use this copy for real borrowers.
Borrower sign-in needs text messages, which are switched off on this copy.
`,
);
console.log(`${tables.length} tables, ${rows} rows prepared in .hosted`);
