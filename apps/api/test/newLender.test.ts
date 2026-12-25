import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { type LenderIo, runLender } from "../../../scripts/new-lender";
import { ownerLogin } from "../src/auth";
import { openSqliteFile } from "../src/node/sqliteFile";
import { totpAt } from "../src/totp";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const base = mkdtempSync(join(tmpdir(), "kl-lender-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const PW = "a-long-fake-owner-passphrase-1";
const EMAIL = "new.lender@example.test";
const DB_ID = "11111111-2222-4333-8444-555555555555";
const T0 = Date.parse("2026-12-25T01:00:00.000Z");
let clock = T0;

function mkIo(o: { tty?: boolean } = {}) {
  const printed: string[] = [];
  const wrangler: string[][] = [];
  const totp = () =>
    /^Secret: ([A-Z2-7]{32})$/m.exec(printed.join("\n"))?.[1] ?? "";
  const io: LenderIo = {
    out: (l) => printed.push(l),
    err: (l) => printed.push(l),
    stdoutIsTty: o.tty ?? true,
    readSecret: async () => PW,
    readLine: async () => totpAt(totp(), clock / 1000),
    now: () => new Date(clock).toISOString(),
    wrangler: (args) => {
      wrangler.push(args);
      return { ok: true, output: "" };
    },
  };
  return { io, wrangler, totp, text: () => printed.join("\n") };
}
const run = async (args: string[], r = mkIo()) => ({
  code: await runLender(args, r.io, base),
  ...r,
});
const addressOf = (id: string) => `https://loans-${id}.fake.workers.dev`;
const prepare = (id: string, address = addressOf(id)) =>
  run(["prepare", "--id", id, "--address", address, "--yes"]);
const owner = (id: string) =>
  run(["owner", "--id", id, "--email", EMAIL, "--yes"]);
const finish = (id: string, dbId = DB_ID) =>
  run(["finish", "--id", id, "--database-id", dbId, "--yes"]);
const file = (id: string, f: string) => join(base, id, f);
const read = (id: string, f: string) => readFileSync(file(id, f), "utf8");
const settings = (id: string) => {
  const s = read(id, "wrangler.jsonc");
  return JSON.parse(s.slice(s.indexOf("{")));
};

describe("a new lender's copy", () => {
  it("goes from nothing to a database the lender can sign in to, without showing a key", async () => {
    const p = await prepare("alpha");
    expect(p.code, p.text()).toBe(0);
    const o = await owner("alpha");
    expect(o.code, o.text()).toBe(0);
    const f = await finish("alpha");
    expect(f.code, f.text()).toBe(0);

    const s = settings("alpha");
    expect(s.name).toBe("loans-alpha");
    expect(s.vars).toEqual({
      APP_ENV: "production",
      APP_ORIGIN: addressOf("alpha"),
      LIVE_LENDING_ENABLED: "false",
    });
    expect(s.d1_databases[0]).toMatchObject({
      database_name: "loans-alpha",
      database_id: DB_ID,
    });

    const keys = JSON.parse(read("alpha", "secrets.json"));
    for (const k of [keys.SESSION_PEPPER, keys.ENCRYPTION_KEY]) {
      expect(k).toMatch(/^[0-9a-f]{64}$/);
      for (const shown of [p.text(), o.text(), f.text()])
        expect(shown).not.toContain(k);
      expect(read("alpha", "wrangler.jsonc")).not.toContain(k);
      expect(read("alpha", "import.sql")).not.toContain(k);
    }
    expect(read("alpha", "import.sql")).not.toContain(o.totp());
    expect(p.wrangler.concat(o.wrangler, f.wrangler)).toEqual([]);

    // what Cloudflare would hold after the import
    const db = openSqliteFile(":memory:", { create: true });
    db.exec(read("alpha", "import.sql"));
    const count = async (t: string) =>
      (await db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))!.n;
    expect(await count("d1_migrations")).toBe(
      readdirSync(join(ROOT, "migrations")).length,
    );
    for (const t of ["products", "product_versions", "loans"])
      expect(await count(t), t).toBe(0);
    expect(await count("users")).toBe(1);
    clock += 60_000;
    const session = await ownerLogin(
      {
        db,
        sms: null,
        pepper: keys.SESSION_PEPPER,
        keyring: {
          activeKeyId: keys.ENCRYPTION_KEY_ID,
          keys: { [keys.ENCRYPTION_KEY_ID]: keys.ENCRYPTION_KEY },
        },
        now: () => new Date(clock).toISOString(),
      },
      {
        identifier: EMAIL,
        password: PW,
        totp: await totpAt(o.totp(), clock / 1000),
        ip: "test",
      },
    );
    expect(session).toBeTruthy();
    db.close();
  });

  it("gives every lender different keys and never replaces a prepared folder", async () => {
    expect((await prepare("bravo")).code).toBe(0);
    expect((await prepare("charlie")).code).toBe(0);
    const before = read("bravo", "secrets.json");
    expect(before).not.toBe(read("charlie", "secrets.json"));
    const again = await prepare("bravo");
    expect(again.code).toBe(1);
    expect(again.text()).toContain("already exists");
    expect(read("bravo", "secrets.json")).toBe(before);
  });

  it("refuses names and addresses that could reach another copy", async () => {
    for (const id of ["Upper", "a--b", "-a", "../x", "a b", "x".repeat(31)])
      expect((await prepare(id, "https://loans.example.org")).code, id).toBe(1);
    for (const address of [
      "http://loans.example.org",
      "https://loans.example.org/",
      "https://loans.example.org/app",
      "https://loans.example.org:8443",
      "https://mainkt.fake.workers.dev",
      "https://kiribati-loans-staging.dsc26-support.workers.dev",
      "https://loans-other.fake.workers.dev",
      "loans.example.org",
    ])
      expect((await prepare("delta", address)).code, address).toBe(1);
    expect(existsSync(file("delta", ""))).toBe(false);

    expect((await prepare("echo", "https://loans.example.org")).code).toBe(0);
    expect(settings("echo")).toMatchObject({
      workers_dev: false,
      routes: [{ pattern: "loans.example.org", custom_domain: true }],
    });
    const same = await prepare("delta", "https://loans.example.org");
    expect(same.text()).toContain("another copy already uses this address");
  });

  it("changes nothing without --yes and does not repeat what it does not understand", async () => {
    const args = ["prepare", "--id", "foxtrot", "--address"];
    expect((await run([...args, addressOf("foxtrot")])).code).toBe(1);
    expect(existsSync(file("foxtrot", ""))).toBe(false);
    const r = await run(["owner", "--id", "alpha", "--password=hunter2"]);
    expect(r.code).toBe(1);
    expect(r.text()).not.toContain("hunter2");
  });

  it("will not show one-time secrets where they may be recorded", async () => {
    expect((await prepare("golf")).code).toBe(0);
    const r = await run(
      ["owner", "--id", "golf", "--email", EMAIL, "--yes"],
      mkIo({ tty: false }),
    );
    expect(r.code).toBe(1);
    expect(r.totp()).toBe("");
  });

  it("will not finish until the lender's sign-in is confirmed", async () => {
    expect((await prepare("hotel")).code).toBe(0);
    const r = await finish("hotel", DB_ID.replace("1", "2"));
    expect(r.code).toBe(1);
    expect(r.text()).toContain("sign-in is not finished");
    expect(existsSync(file("hotel", "import.sql"))).toBe(false);
    expect(settings("hotel").d1_databases[0].database_id).toBe(
      "PUT_DATABASE_ID_HERE",
    );
  });

  it("will not finish with lending on, sample products, foreign keys or another copy's database", async () => {
    const id = "india";
    const free = DB_ID.replace("1", "3");
    expect((await prepare(id)).code).toBe(0);
    expect((await owner(id)).code).toBe(0);
    const stops = async (why: string, dbId = free) => {
      const r = await finish(id, dbId);
      expect(r.code, why).toBe(1);
      expect(r.text()).toContain(why);
      expect(existsSync(file(id, "import.sql"))).toBe(false);
    };
    const demoId = /"database_id": "([0-9a-f-]{36})"/.exec(
      readFileSync(join(ROOT, "wrangler.jsonc"), "utf8"),
    )![1]!;
    await stops("another copy already uses this database", demoId);
    await stops("another copy already uses this database", DB_ID); // alpha's
    await stops("must be the id", "not-an-id");

    const swap = async (f: string, from: string, to: string, why: string) => {
      const was = read(id, f);
      expect(was).toContain(from);
      writeFileSync(file(id, f), was.replace(from, to));
      await stops(why);
      writeFileSync(file(id, f), was);
    };
    await swap(
      "wrangler.jsonc",
      '"LIVE_LENDING_ENABLED": "false"',
      '"LIVE_LENDING_ENABLED": "true"',
      "LIVE_LENDING_ENABLED must be false",
    );
    await swap(
      "wrangler.jsonc",
      '"APP_ENV": "production"',
      '"APP_ENV": "demo"',
      "APP_ENV must be production",
    );
    await swap(
      "wrangler.jsonc",
      '"name": "loans-india"',
      '"name": "mainkt"',
      "must name only the Worker",
    );
    const key = JSON.parse(read(id, "secrets.json")).ENCRYPTION_KEY as string;
    await swap(
      "secrets.json",
      key,
      "0".repeat(64),
      "does not belong to this database",
    );

    const db = openSqliteFile(file(id, "database.sqlite"));
    db.exec("PRAGMA foreign_keys = OFF");
    const cols = await db.all<{ name: string; type: string; notnull: number }>(
      "PRAGMA table_info(products)",
    );
    const need = cols.filter((c) => c.notnull || c.name === "id");
    await db.run(
      `INSERT INTO products(${need.map((c) => c.name).join(",")}) VALUES (${need.map((c) => (c.type === "INTEGER" ? "1" : c.name === "status" ? "'ACTIVE'" : "'sample'")).join(",")})`,
    );
    db.close();
    await stops("products has rows");
  });

  it("dry run shows all nine steps with the real wrangler and leaves nothing behind", () => {
    const listing = () =>
      existsSync(join(ROOT, ".lenders"))
        ? readdirSync(join(ROOT, ".lenders"))
        : [];
    const before = listing();
    const out = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(ROOT, "scripts/new-lender.ts"),
        ...["dry-run", "--id", "made-up", "--address", addressOf("made-up")],
      ],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    for (let n = 1; n <= 9; n++) expect(out).toContain(`Step ${n} of 9:`);
    expect(out).toContain("nothing left behind");
    expect(out).not.toMatch(/[0-9a-f]{64}|Secret:/);
    expect(listing()).toEqual(before);
  }, 120_000);
});
