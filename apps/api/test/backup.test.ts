import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DemoCredentials, seedDemo } from "../../../scripts/demo-seed";
import { ownerLogin } from "../src/auth";
import {
  MAX_STATEMENT_BYTES,
  differences,
  makeBackup,
  manifestOf,
  restoreInto,
  restoreSql,
  unsealBackup,
} from "../src/node/backup";
import { runBackup } from "../src/node/backupCli";
import {
  type FileDb,
  applyMigrations,
  openSqliteFile,
} from "../src/node/sqliteFile";
import { totpAt } from "../src/totp";

// Fake data only: the same invented people and loans as the demo.
const MIGRATIONS = fileURLToPath(
  new URL("../../../migrations", import.meta.url),
);
const KEY = "b7".repeat(32);
const NOW = "2026-12-25T10:00:00.000Z";
const pepper = "p".repeat(40);
const keyring = { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } };
const AWKWARD =
  'It\'s "quoted"; -- not a comment\r\nline 2\tI-Kiribati ĀŌ 🌴 100%';

const dir = mkdtempSync(join(tmpdir(), "kl-backup-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const path = (ext: string) => join(dir, `f${++n}.${ext}`);
const memory = () => openSqliteFile(":memory:", { create: true });

let db: FileDb;
let people: DemoCredentials;
beforeAll(async () => {
  db = memory();
  await applyMigrations(db, MIGRATIONS);
  people = await seedDemo({ db, pepper, keyring });
  await db.run(
    "INSERT INTO business_logos(id, png_base64, created_at) VALUES (?, ?, ?)",
    ["c".repeat(64), "iVBORw0KGgo'".repeat(17_000), NOW], // over D1's 100 KB statement limit
  );
  await db.run(
    "INSERT INTO outbox(id, event_id, topic, resource_id, payload_json, created_at) VALUES ('odd','odd',?,'',?,?)",
    [AWKWARD, AWKWARD.repeat(400), NOW],
  );
}, 60_000);
afterAll(() => db.close());

const backup = async () =>
  unsealBackup(KEY, (await makeBackup(db, KEY, MIGRATIONS, NOW)).file);

async function cli(argv: string[], env: Record<string, string> = {}) {
  const lines: string[] = [];
  const code = await runBackup(
    argv,
    { BACKUP_KEY: KEY, ...env },
    {
      out: (l) => lines.push(l),
      err: (l) => lines.push(l),
      now: () => NOW,
      migrationsDir: MIGRATIONS,
    },
  );
  return { code, text: lines.join("\n") };
}
/** the demo database as a readable SQL export */
async function exported() {
  const p = path("sql");
  writeFileSync(p, await restoreSql(db));
  return p;
}
async function sealed() {
  const p = path("klbackup");
  expect(
    (await cli(["seal", "--sql", await exported(), "--out", p])).code,
  ).toBe(0);
  return p;
}

describe("restoring a backup", () => {
  it("gives back every row of every table exactly", async () => {
    const copy = memory();
    await restoreInto(copy, await backup(), MIGRATIONS);
    const tables = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'sqlite_sequence'",
    );
    expect(tables.length).toBeGreaterThan(50);
    let rows = 0;
    // compared directly, without the fingerprints the tool itself relies on
    for (const { name } of [...tables, { name: "sqlite_sequence" }]) {
      const sql = `SELECT rowid AS row_number, * FROM ${name} ORDER BY rowid`;
      const want = await db.all(sql);
      expect(await copy.all(sql), name).toEqual(want);
      rows += want.length;
    }
    expect(rows).toBeGreaterThan(300);
    const schema =
      "SELECT type, name, sql FROM sqlite_master ORDER BY type, name";
    expect(await copy.all(schema)).toEqual(await db.all(schema));
    copy.close();
  });

  it("keeps the row numbers even where rows are missing in between", async () => {
    const src = memory();
    await applyMigrations(src, MIGRATIONS);
    for (const id of ["a", "b", "c"])
      await src.run(
        "INSERT INTO outbox(id, event_id, topic, resource_id, payload_json, created_at) VALUES (?, ?, 't', 'r', '{}', 't')",
        [id, id],
      );
    await src.run("DELETE FROM outbox WHERE id = 'b'");
    const copy = memory();
    const { file } = await makeBackup(src, KEY, MIGRATIONS, NOW);
    await restoreInto(copy, unsealBackup(KEY, file), MIGRATIONS);
    expect(
      await copy.all("SELECT rowid AS r, id FROM outbox ORDER BY rowid"),
    ).toEqual([
      { r: 1, id: "a" },
      { r: 3, id: "c" },
    ]);
    src.close();
    copy.close();
  });

  it("works afterwards: the lender signs in with the old password and authenticator, and records stay locked", async () => {
    const copy = memory();
    await restoreInto(copy, await backup(), MIGRATIONS);
    const at = Date.now() + 120_000;
    const r = await ownerLogin(
      {
        db: copy,
        sms: null,
        pepper,
        keyring,
        now: () => new Date(at).toISOString(),
      },
      {
        identifier: people.owner.email,
        password: people.owner.password,
        totp: await totpAt(people.owner.totpSecret, at / 1000),
        ip: "192.0.2.1",
      },
    );
    expect(r.token).toBeTruthy();
    await expect(copy.run("DELETE FROM payments")).rejects.toThrow(
      /never deleted/,
    );
    await expect(
      copy.run("UPDATE audit_events SET action = 'x'"),
    ).rejects.toThrow(/append-only/);
    copy.close();
  });

  it("never writes a statement D1 would refuse for its size", async () => {
    const { sql } = await backup();
    // the big logo alone is over 200,000 characters
    expect(
      Math.max(...sql.split(";\n").map((s) => Buffer.byteLength(s))),
    ).toBeLessThan(MAX_STATEMENT_BYTES);
  });

  it("refuses a database that is not empty", async () => {
    await expect(restoreInto(db, await backup(), MIGRATIONS)).rejects.toThrow(
      /not empty/,
    );
  });
});

describe("noticing differences and damage", () => {
  it("names the table when one cent, one row or one rule changes", async () => {
    const copy = memory();
    const b = await backup();
    await restoreInto(copy, b, MIGRATIONS);
    const diff = async () =>
      differences(b.manifest, await manifestOf(copy, NOW));
    expect(await diff()).toEqual([]);
    await copy.run(
      "UPDATE outbox SET attempts = attempts + 1 WHERE id = 'odd'",
    );
    expect(await diff()).toEqual(["outbox: contents differ"]);
    await copy.run("DELETE FROM outbox WHERE id = 'odd'");
    expect((await diff())[0]).toMatch(/^outbox: \d+ rows, then \d+$/);
    copy.exec("DROP TRIGGER payments_nodelete");
    expect(await diff()).toContain(
      "the tables, indexes or rules are not the same",
    );
    copy.close();
  });

  it("refuses to back up an export that was cut short", async () => {
    const sql = await restoreSql(db);
    for (const upTo of [
      "CREATE TRIGGER payments_nodelete",
      "CREATE TABLE payments",
    ]) {
      const p = path("sql");
      writeFileSync(p, sql.slice(0, sql.indexOf(upTo)));
      const out = path("klbackup");
      const r = await cli(["seal", "--sql", p, "--out", out, "--delete-sql"]);
      expect(r.code).toBe(1);
      expect(existsSync(out)).toBe(false);
      expect(existsSync(p)).toBe(true); // the export is kept when anything goes wrong
    }
  });

  it("refuses a copy whose audit record or books were altered", async () => {
    const altered = async (drop: string, change: string) => {
      const copy = memory();
      await restoreInto(copy, await backup(), MIGRATIONS);
      const rule = (await copy.first<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE name = ?",
        [drop],
      ))!.sql;
      copy.exec(`DROP TRIGGER ${drop}`);
      await copy.run(change);
      copy.exec(rule);
      return makeBackup(copy, KEY, MIGRATIONS, NOW).finally(() => copy.close());
    };
    await expect(
      altered(
        "audit_no_update",
        "UPDATE audit_events SET action = 'x' WHERE seq = 5",
      ),
    ).rejects.toThrow(/audit record does not add up at entry 5/);
    await expect(
      altered(
        "lines_immutable_u",
        "UPDATE journal_lines SET debit_cents = debit_cents + 1 WHERE rowid = (SELECT MIN(rowid) FROM journal_lines WHERE debit_cents > 0)",
      ),
    ).rejects.toThrow(/books do not balance/);
  });

  it("cannot be opened with another key or after any change to the file", async () => {
    const { file } = await makeBackup(db, KEY, MIGRATIONS, NOW);
    expect(() => unsealBackup("00".repeat(32), file)).toThrow(
      /wrong BACKUP_KEY/,
    );
    for (const at of [30, 80, Math.floor(file.length / 2), file.length - 1]) {
      const bad = Buffer.from(file);
      bad[at]! ^= 1;
      expect(() => unsealBackup(KEY, bad)).toThrow(/cannot be opened/);
    }
    expect(() =>
      unsealBackup(KEY, file.subarray(0, file.length - 100)),
    ).toThrow(/cannot be opened/);
    expect(() => unsealBackup(KEY, Buffer.from("hello"))).toThrow(
      /not a backup file/,
    );
  });
});

describe("the commands", () => {
  it("seal, verify, restore, unseal and compare", async () => {
    const sql = await exported();
    const out = path("klbackup");
    const s = await cli(["seal", "--sql", sql, "--out", out, "--delete-sql"]);
    expect(s.text).toMatch(/OK: encrypted, and a trial restore was identical/);
    expect(s.text).toMatch(
      /uploaded file\(s\) are listed but are NOT in this backup/,
    );
    expect(existsSync(sql)).toBe(false);
    if (process.platform !== "win32")
      expect(statSync(out).mode & 0o077).toBe(0);
    expect((await cli(["verify", "--in", out])).code).toBe(0);

    const file = path("sqlite");
    expect((await cli(["restore", "--in", out, "--sqlite", file])).code).toBe(
      0,
    );
    expect((await cli(["compare", "--in", out, "--sqlite", file])).code).toBe(
      0,
    );

    const plain = path("sql");
    expect((await cli(["unseal", "--in", out, "--sql", plain])).code).toBe(0);
    expect((await cli(["compare", "--in", out, "--sql", plain])).code).toBe(0);

    const changed = openSqliteFile(file);
    await changed.run("UPDATE outbox SET attempts = 9 WHERE id = 'odd'");
    changed.close();
    const c = await cli(["compare", "--in", out, "--sqlite", file]);
    expect(c.code).toBe(1);
    expect(c.text).toMatch(/NOT identical[\s\S]*outbox: contents differ/);
  });

  it("never replaces an existing file", async () => {
    const b = await sealed();
    const taken = path("x");
    writeFileSync(taken, "keep me");
    for (const argv of [
      ["seal", "--sql", await exported(), "--out", taken],
      ["restore", "--in", b, "--sqlite", taken],
      ["unseal", "--in", b, "--sql", taken],
    ]) {
      const r = await cli(argv);
      expect(r.code).toBe(1);
      expect(r.text).toMatch(/already exists/);
    }
    expect(readFileSync(taken, "utf8")).toBe("keep me");
  });

  it("puts nothing readable in the file or on the screen", async () => {
    const name = (await db.first<{ full_name: string }>(
      "SELECT full_name FROM borrowers LIMIT 1",
    ))!.full_name;
    const phone = people.borrowers[0]!.phone;
    const out = path("klbackup");
    const r = await cli(["seal", "--sql", await exported(), "--out", out]);
    const bytes = readFileSync(out).toString("latin1");
    for (const s of [name, phone, "INSERT", KEY]) {
      expect(bytes).not.toContain(s);
      expect(r.text).not.toContain(s);
    }
    expect(r.text).toMatch(/readable export is still on this computer/);
  });

  it("takes the key only from the environment, and not the app's own key", async () => {
    const out = path("klbackup");
    const argv = ["seal", "--sql", await exported(), "--out", out];
    expect((await cli(argv, { BACKUP_KEY: "" })).code).toBe(2);
    expect(
      (await cli(argv, { ENCRYPTION_KEY: KEY.toUpperCase() })).text,
    ).toMatch(/must differ/);
    const typed = await cli([...argv, "--key", KEY]);
    expect(typed.code).toBe(2);
    expect(typed.text).not.toContain(KEY);
    expect(existsSync(out)).toBe(false);
  });
});
