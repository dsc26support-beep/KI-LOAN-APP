import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ownerLogin } from "../src/auth";
import { type OperatorIo, runOperator } from "../src/node/operatorCli";
import { openSqliteFile } from "../src/node/sqliteFile";
import { stmt } from "../src/db";
import { totpAt } from "../src/totp";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MIGRATIONS = join(ROOT, "migrations");
const ENV = {
  SESSION_PEPPER: "p".repeat(40),
  ENCRYPTION_KEY_ID: "k1",
  ENCRYPTION_KEY: "a1".repeat(32),
};
const ID = "owner.fake@example.test";
const PW = "a-long-fake-owner-passphrase-1";
const NEW_PW = "a-different-fake-owner-passphrase-2";
const T0 = Date.parse("2026-12-17T01:00:00.000Z");

const dir = mkdtempSync(join(tmpdir(), "kl-operator-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const freshPath = () => join(dir, `db${++n}.sqlite`);

let clock = T0;
interface Rec {
  out: string[];
  err: string[];
  secrets: string[];
  lines: string[];
  io: OperatorIo;
}
function mkIo(
  o: { tty?: boolean; secrets?: string[]; lines?: string[] } = {},
): Rec {
  const rec: Rec = {
    out: [],
    err: [],
    secrets: o.secrets ?? [],
    lines: o.lines ?? [],
    io: undefined as never,
  };
  rec.io = {
    out: (l) => rec.out.push(l),
    err: (l) => rec.err.push(l),
    stdoutIsTty: o.tty ?? true,
    readSecret: async () => rec.secrets.shift() ?? "",
    readLine: async () => rec.lines.shift() ?? "",
    now: () => new Date(clock).toISOString(),
    openDb: (p, c) => openSqliteFile(p, c),
    migrationsDir: MIGRATIONS,
  };
  return rec;
}
const run = (
  argv: string[],
  rec: Rec,
  env: Record<string, string | undefined> = ENV,
) => runOperator(argv, env, rec.io);
const text = (r: Rec) => [...r.out, ...r.err].join("\n");
const secretOf = (r: Rec) =>
  /^Secret: ([A-Z2-7]{32})$/m.exec(r.out.join("\n"))![1]!;
async function newDb() {
  const p = freshPath();
  expect(
    await run(["migrate", "--sqlite", p, "--create", "--yes"], mkIo()),
  ).toBe(0);
  return p;
}
const q = async (p: string, sql: string) => {
  const db = openSqliteFile(p);
  try {
    return await db.all<Record<string, unknown>>(sql);
  } finally {
    db.close();
  }
};
const base = (p: string, cmd: string, extra: string[] = []) => [
  cmd,
  "--sqlite",
  p,
  "--identifier",
  ID,
  "--yes",
  ...extra,
];

describe("operator CLI: migrate", () => {
  beforeEach(() => {
    clock = T0;
  });
  it("needs --yes, never creates a file by accident, and is idempotent", async () => {
    const p = freshPath();
    const r1 = mkIo();
    expect(await run(["migrate", "--sqlite", p, "--create"], r1)).toBe(2);
    expect(existsSync(p)).toBe(false);
    const r2 = mkIo();
    expect(await run(["migrate", "--sqlite", p, "--yes"], r2)).toBe(2); // typo'd path without --create
    expect(existsSync(p)).toBe(false);
    expect(text(r2)).toContain("cannot open that database file");

    const total = readdirSync(MIGRATIONS).filter((f) =>
      f.endsWith(".sql"),
    ).length;
    const r3 = mkIo();
    expect(await run(["migrate", "--sqlite", p, "--create", "--yes"], r3)).toBe(
      0,
    );
    expect(text(r3)).toContain(`Applied ${total} migration(s)`);
    const r4 = mkIo();
    expect(await run(["migrate", "--sqlite", p, "--yes"], r4)).toBe(0);
    expect(text(r4)).toContain("up to date");
    expect((await q(p, "SELECT name FROM operator_migrations")).length).toBe(
      total,
    );
    expect(await q(p, "SELECT id FROM users")).toEqual([]);
    expect(
      (await q(p, "SELECT id FROM chart_accounts")).length,
    ).toBeGreaterThan(0);
  });
});

describe("operator CLI: owner lifecycle", () => {
  beforeEach(() => {
    clock = T0;
  });

  it("bootstrap -> confirm -> status -> real owner login", async () => {
    const p = await newDb();
    const s0 = mkIo();
    expect(await run(["owner-status", "--sqlite", p], s0)).toBe(0);
    expect(text(s0)).toContain("owner: none");

    const b = mkIo({ secrets: [PW, PW] });
    expect(await run(base(p, "bootstrap-owner"), b)).toBe(0);
    const secret = secretOf(b);
    expect(text(b)).toContain("otpauth://totp/KiribatiLoans:");
    expect(text(b)).not.toContain(PW);

    const s1 = mkIo();
    await run(["owner-status", "--sqlite", p], s1);
    expect(text(s1)).toContain("authenticator: pending");

    const c = mkIo({ secrets: [PW], lines: [await totpAt(secret, T0 / 1000)] });
    expect(await run(base(p, "confirm-owner"), c)).toBe(0);
    const codes = c.out
      .map((l) => /^\s+\d+\. ([0-9a-f]{6}-[0-9a-f]{6})$/.exec(l)?.[1])
      .filter(Boolean);
    expect(codes).toHaveLength(10);
    expect(text(c)).not.toContain(PW);

    const s2 = mkIo();
    await run(["owner-status", "--sqlite", p], s2);
    expect(text(s2)).toContain("authenticator: enabled");
    expect(text(s2)).toContain("unused recovery codes: 10");
    for (const word of [secret, ...(codes as string[]), PW])
      expect(text(s2)).not.toContain(word);

    // the account the CLI made is the one the real login flow accepts
    const db = openSqliteFile(p);
    const deps = {
      db,
      sms: null,
      pepper: ENV.SESSION_PEPPER,
      keyring: { activeKeyId: "k1", keys: { k1: ENV.ENCRYPTION_KEY } },
      now: () => new Date(T0 + 31_000).toISOString(),
    };
    expect(
      (
        await ownerLogin(deps, {
          identifier: ID,
          password: PW,
          totp: await totpAt(secret, (T0 + 31_000) / 1000),
          ip: "198.51.100.1",
        })
      ).token,
    ).toBeTruthy();
    db.close();
  });

  it("recovery needs --confirm-identifier, revokes everything old, and the new authenticator must be confirmed", async () => {
    const p = await newDb();
    const b = mkIo({ secrets: [PW, PW] });
    await run(base(p, "bootstrap-owner"), b);
    const old = secretOf(b);
    await run(
      base(p, "confirm-owner"),
      mkIo({ secrets: [PW], lines: [await totpAt(old, T0 / 1000)] }),
    );
    clock += 31_000;
    const db = openSqliteFile(p);
    const deps = {
      db,
      sms: null,
      pepper: ENV.SESSION_PEPPER,
      keyring: { activeKeyId: "k1", keys: { k1: ENV.ENCRYPTION_KEY } },
      now: () => new Date(clock).toISOString(),
    };
    await ownerLogin(deps, {
      identifier: ID,
      password: PW,
      totp: await totpAt(old, clock / 1000),
      ip: "198.51.100.1",
    });
    db.close();
    expect(
      (await q(p, "SELECT id FROM sessions WHERE revoked_at IS NULL")).length,
    ).toBe(1);

    // missing / wrong confirmation: nothing changes
    for (const extra of [
      [],
      ["--confirm-identifier", "someone.else@example.test"],
    ]) {
      const r = mkIo({ secrets: [NEW_PW, NEW_PW] });
      expect(await run(base(p, "recover-owner", extra), r)).toBe(2);
      expect(text(r)).toContain("--confirm-identifier");
    }
    expect(
      (await q(p, "SELECT id FROM sessions WHERE revoked_at IS NULL")).length,
    ).toBe(1);

    clock += 3_600_000;
    const r = mkIo({ secrets: [NEW_PW, NEW_PW] });
    expect(
      await run(
        base(p, "recover-owner", ["--confirm-identifier", ID.toUpperCase()]),
        r,
      ),
    ).toBe(0);
    expect(secretOf(r)).not.toBe(old);
    expect(text(r)).not.toContain(NEW_PW);
    expect(
      (await q(p, "SELECT id FROM sessions WHERE revoked_at IS NULL")).length,
    ).toBe(0);
    const s = mkIo();
    await run(["owner-status", "--sqlite", p], s);
    expect(text(s)).toContain("authenticator: pending");
    const c = mkIo({
      secrets: [NEW_PW],
      lines: [await totpAt(secretOf(r), clock / 1000)],
    });
    expect(await run(base(p, "confirm-owner"), c)).toBe(0);
  });

  it("surfaces library errors as a code and a message, never the password", async () => {
    const p = await newDb();
    const weak = mkIo({ secrets: ["short-pass-1", "short-pass-1"] });
    expect(await run(base(p, "bootstrap-owner"), weak)).toBe(1);
    expect(text(weak)).toContain("[WEAK_PASSWORD]");
    expect(text(weak)).not.toContain("short-pass-1");

    const b = mkIo({ secrets: [PW, PW] });
    await run(base(p, "bootstrap-owner"), b);
    await run(
      base(p, "confirm-owner"),
      mkIo({ secrets: [PW], lines: [await totpAt(secretOf(b), T0 / 1000)] }),
    );
    const again = mkIo({ secrets: [NEW_PW, NEW_PW] });
    expect(await run(base(p, "bootstrap-owner"), again)).toBe(1);
    expect(text(again)).toContain("[OWNER_EXISTS]");

    const wrong = mkIo({
      secrets: ["not-the-password-at-all-1"],
      lines: ["000000"],
    });
    expect(await run(base(p, "confirm-owner"), wrong)).toBe(1);
    expect(text(wrong)).toContain("[INVALID_CREDENTIALS]");
    expect(text(wrong)).not.toContain("not-the-password");
  });
});

describe("operator CLI: refusals change nothing", () => {
  beforeEach(() => {
    clock = T0;
  });
  const cases: [
    string,
    (p: string) => string[],
    Partial<Rec> & { tty?: boolean },
    Record<string, string | undefined>,
    string,
  ][] = [
    [
      "no --yes",
      (p) => ["bootstrap-owner", "--sqlite", p, "--identifier", ID],
      {},
      ENV,
      "add --yes",
    ],
    [
      "no identifier",
      (p) => ["bootstrap-owner", "--sqlite", p, "--yes"],
      {},
      ENV,
      "--identifier",
    ],
    [
      "password on the command line",
      (p) => [...base(p, "bootstrap-owner"), "--password", PW],
      {},
      ENV,
      "never accepted on the command line",
    ],
    [
      "secret flag",
      (p) => [...base(p, "bootstrap-owner"), "--totp-secret", "ABC"],
      {},
      ENV,
      "never accepted on the command line",
    ],
    [
      "unknown option",
      (p) => [...base(p, "bootstrap-owner"), "--force"],
      {},
      ENV,
      "unknown option",
    ],
    [
      "unknown command",
      (p) => ["drop-everything", "--sqlite", p, "--yes"],
      {},
      ENV,
      "unknown or missing command",
    ],
    [
      "stdout not a terminal",
      (p) => base(p, "bootstrap-owner"),
      { tty: false },
      ENV,
      "interactive terminal",
    ],
    [
      "pepper too short",
      (p) => base(p, "bootstrap-owner"),
      {},
      { ...ENV, SESSION_PEPPER: "short" },
      "SESSION_PEPPER",
    ],
    [
      "no encryption key",
      (p) => base(p, "bootstrap-owner"),
      {},
      { ...ENV, ENCRYPTION_KEY: undefined },
      "ENCRYPTION_KEY",
    ],
  ];
  for (const [name, argv, o, env, expected] of cases)
    it(`refuses: ${name}`, async () => {
      const p = await newDb();
      const r = mkIo({ tty: o.tty ?? true, secrets: [PW, PW] });
      expect(await run(argv(p), r, env)).toBe(2);
      expect(text(r)).toContain(expected);
      expect(text(r)).not.toContain(PW);
      expect(text(r)).not.toContain(ENV.ENCRYPTION_KEY);
      expect(await q(p, "SELECT id FROM users")).toEqual([]);
    });

  it("--allow-non-tty is the only way to print secrets to a non-terminal", async () => {
    const p = await newDb();
    const r = mkIo({ tty: false, secrets: [PW, PW] });
    expect(await run(base(p, "bootstrap-owner", ["--allow-non-tty"]), r)).toBe(
      0,
    );
    expect(r.out.join("\n")).toContain("Secret:");
  });

  it("a mistyped second passphrase aborts before anything is written", async () => {
    const p = await newDb();
    const r = mkIo({ secrets: [PW, PW + "x"] });
    expect(await run(base(p, "bootstrap-owner"), r), text(r)).toBe(2);
    expect(text(r)).toContain("did not match");
    expect(await q(p, "SELECT id FROM users")).toEqual([]);
  });

  it("no arguments prints usage; --help exits 0", async () => {
    const a = mkIo();
    expect(await run([], a)).toBe(2);
    expect(a.out.join("\n")).toContain("Usage:");
    const h = mkIo();
    expect(await run(["--help"], h)).toBe(0);
  });
});

describe("sqlite file adapter", () => {
  it("batches are atomic and foreign keys are enforced", async () => {
    const p = await newDb();
    const db = openSqliteFile(p);
    await expect(
      db.batch([
        stmt(
          "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('x','BORROWER','+68670000099','h','t','t')",
        ),
        stmt("INSERT INTO command_guards(ok) SELECT NULL"),
      ]),
    ).rejects.toThrow();
    expect(await db.all("SELECT id FROM users")).toEqual([]);
    await expect(
      db.run(
        "INSERT INTO mfa_credentials(user_id,secret_encrypted) VALUES ('nobody','x')",
      ),
    ).rejects.toThrow();
    db.close();
  });
});

describe("real entry point (scripts/operator.ts via tsx)", () => {
  it("runs migrate and owner-status in a separate process, with the script's exit codes", () => {
    const p = freshPath();
    const tsx = join(ROOT, "node_modules/.bin/tsx");
    const go = (args: string[]) =>
      spawnSync(tsx, [join(ROOT, "scripts/operator.ts"), ...args], {
        encoding: "utf8",
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "" },
        timeout: 60_000,
      });
    const m = go(["migrate", "--sqlite", p, "--create", "--yes"]);
    expect([m.status, m.stdout]).toEqual([
      0,
      expect.stringContaining("Applied"),
    ]);
    const s = go(["owner-status", "--sqlite", p]);
    expect([s.status, s.stdout.trim()]).toEqual([
      0,
      "owner: none (run bootstrap-owner)",
    ]);
    const args = [
      "bootstrap-owner",
      "--sqlite",
      p,
      "--identifier",
      ID,
      "--yes",
    ];
    const notTty = go(args); // stdout is a pipe here, not a terminal
    expect(notTty.status).toBe(2);
    expect(notTty.stderr).toContain("interactive terminal");
    const noKeys = go([...args, "--allow-non-tty"]); // no keys in this process's environment
    expect(noKeys.status).toBe(2);
    expect(noKeys.stderr).toContain("SESSION_PEPPER");
  }, 120_000);
});
