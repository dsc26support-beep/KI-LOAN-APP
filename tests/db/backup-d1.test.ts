import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { restoreSql } from "../../apps/api/src/node/backup";
import {
  applyMigrations,
  openSqliteFile,
} from "../../apps/api/src/node/sqliteFile";
import { seedDemo } from "../../scripts/demo-seed";

/*
 * The whole restore drill of docs/backup-and-restore.md with the real commands, on fake data: wrangler's own export and import against
 * two separate LOCAL D1 databases (no account, no network). The remote service itself is not exercised.
 */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "kl-drill-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function node(script: string, args: string[]) {
  const r = spawnSync(process.execPath, [join(ROOT, script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      BACKUP_KEY: "b7".repeat(32),
      WRANGLER_SEND_METRICS: "false",
      CI: "1",
    },
  });
  expect(r.status, `${args.join(" ")}\n${r.stdout}\n${r.stderr}`).toBe(0);
  return r.stdout;
}
const backup = (...args: string[]) =>
  node("node_modules/tsx/dist/cli.mjs", ["scripts/backup.ts", ...args]);
/** `wrangler d1 ...` in a folder of its own, so each folder is a separate, new local database */
function d1(name: string, ...args: string[]) {
  const cwd = join(dir, name);
  if (!existsSync(cwd)) {
    mkdirSync(cwd);
    writeFileSync(
      join(cwd, "wrangler.json"),
      JSON.stringify({
        name: "drill",
        compatibility_date: "2026-12-01",
        d1_databases: [
          { binding: "DB", database_name: name, database_id: name },
        ],
      }),
    );
  }
  return node("node_modules/wrangler/bin/wrangler.js", [
    "--cwd",
    cwd,
    "d1",
    ...args,
    "--local",
  ]);
}

describe("restore drill on local D1", () => {
  it("export, seal, restore into a second database and compare: identical", async () => {
    const db = openSqliteFile(":memory:", { create: true });
    const names = await applyMigrations(db, join(ROOT, "migrations"));
    await seedDemo({
      db,
      pepper: "p".repeat(40),
      keyring: { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } },
    });
    await db.run(
      "INSERT INTO business_logos(id, png_base64, created_at) VALUES (?, ?, 't')",
      ["c".repeat(64), "iVBORw0KGgoA".repeat(17_000)], // over D1's 100 KB statement limit
    );
    // wrangler's export confuses a typed backslash-n with a line break when ONE value holds both (docs, "Known limits")
    for (const [id, text] of [
      ["odd1", 'It\'s "odd"; -- not a comment\nCREATE TRIGGER x\nEND;\r\n🌴\t'],
      ["odd2", 'back\\slash, typed \\n and \\r, {"json":"a\\nb"} 🌴'],
    ] as const)
      await db.run(
        "INSERT INTO outbox(id, event_id, topic, resource_id, payload_json, created_at) VALUES (?,?,'t','r',?,'t')",
        [id, id, text],
      );
    // recorded the way D1 does it
    db.exec(
      "DROP TABLE operator_migrations; CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);",
    );
    for (const m of names)
      await db.run("INSERT INTO d1_migrations(name) VALUES (?)", [m]);
    const f = (n: string) => join(dir, n);
    writeFileSync(f("start.sql"), await restoreSql(db));
    db.exec(`VACUUM INTO '${f("original.sqlite").replace(/'/g, "''")}'`);
    db.close();

    d1("live", "execute", "DB", "--file", f("start.sql"), "--yes");
    d1("live", "export", "DB", "--output", f("export.sql"));
    backup(
      "seal",
      "--sql",
      f("export.sql"),
      "--out",
      f("b.klbackup"),
      "--delete-sql",
    );
    // what came out of D1 is what went in
    expect(
      backup(
        "compare",
        "--in",
        f("b.klbackup"),
        "--sqlite",
        f("original.sqlite"),
      ),
    ).toMatch(/identical/);

    backup("unseal", "--in", f("b.klbackup"), "--sql", f("load.sql"));
    d1("replacement", "execute", "DB", "--file", f("load.sql"), "--yes");
    d1("replacement", "export", "DB", "--output", f("check.sql"));
    expect(
      backup("compare", "--in", f("b.klbackup"), "--sql", f("check.sql")),
    ).toMatch(/OK: the database is identical to the backup/);
    // the step after a restore: nobody stays signed in
    d1(
      "replacement",
      "execute",
      "DB",
      "--command",
      "UPDATE sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE revoked_at IS NULL",
    );
    // nothing left to migrate
    expect(
      d1(
        "replacement",
        "execute",
        "DB",
        "--json",
        "--command",
        "SELECT COUNT(*) AS n FROM d1_migrations",
      ),
    ).toContain(`"n": ${names.length}`);
  }, 180_000);
});
