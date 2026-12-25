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
import { exportForD1 } from "./d1-export";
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

const { sql, tables, rows } = await exportForD1(db, names);

mkdirSync(dir, { mode: 0o700 });
const save = (f: string, s: string) =>
  writeFileSync(join(dir, f), s, { mode: 0o600 });
save("seed.sql", sql);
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
console.log(`${tables} tables, ${rows} rows prepared in .hosted`);
