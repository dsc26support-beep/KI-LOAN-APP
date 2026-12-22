import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import { AuthDeps, ownerLogin } from "../src/auth";
import { createApp } from "../src/app";
import { bootstrapOwner, confirmOwnerEnrolment } from "../src/bootstrap";
import type { Db } from "../src/db";
import { totpAt } from "../src/totp";

const PEPPER = "p".repeat(40);
const KEYRING = { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } };
const T0 = Date.parse("2026-12-17T01:00:00.000Z");
const ID = "owner.fake@example.test";
const PW = "a-long-fake-owner-passphrase-1";

let clock = T0;
const mk = (db: Db): AuthDeps => ({
  db,
  sms: null,
  pepper: PEPPER,
  keyring: KEYRING,
  now: () => new Date(clock).toISOString(),
});
const codeNow = (secret: string) => totpAt(secret, clock / 1000);
const count = async (db: Db, sql: string, p: (string | number)[] = []) =>
  (await db.all(sql, p)).length;
const fails = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string }) => e.code ?? "error",
  );

describe("owner bootstrap", () => {
  let db: ReturnType<typeof memoryDb>;
  let d: AuthDeps;
  beforeEach(() => {
    clock = T0;
    db = memoryDb();
    d = mk(db);
  });

  it("bootstrap -> confirm with password + TOTP -> recovery codes once -> normal owner login works; no session along the way", async () => {
    const b = await bootstrapOwner(d, { identifier: ID, password: PW });
    expect(b.totpSecret).toMatch(/^[A-Z2-7]{32}$/);
    expect(b.otpauthUri).toContain(`secret=${b.totpSecret}`);
    expect(b.replacedPending).toBe(false);
    expect(await count(db, "SELECT id FROM sessions")).toBe(0);

    // not usable before enrolment is confirmed, even with a correct password and code
    expect(
      await fails(
        ownerLogin(d, {
          identifier: ID,
          password: PW,
          totp: await codeNow(b.totpSecret),
          ip: "198.51.100.1",
        }),
      ),
    ).toBe("INVALID_CREDENTIALS");

    // wrong password / wrong code never confirm
    const ip = "198.51.100.2";
    const good = await codeNow(b.totpSecret);
    expect(
      await fails(
        confirmOwnerEnrolment(d, {
          identifier: ID,
          password: "wrong-wrong-wrong-1",
          totp: good,
          ip,
        }),
      ),
    ).toBe("INVALID_CREDENTIALS");
    expect(
      await fails(
        confirmOwnerEnrolment(d, {
          identifier: ID,
          password: PW,
          totp: good === "000000" ? "111111" : "000000",
          ip,
        }),
      ),
    ).toBe("INVALID_CREDENTIALS");
    expect(
      await count(
        db,
        "SELECT user_id FROM mfa_credentials WHERE enabled_at IS NOT NULL",
      ),
    ).toBe(0);
    expect(await count(db, "SELECT id FROM recovery_codes")).toBe(0);

    const { recoveryCodes } = await confirmOwnerEnrolment(d, {
      identifier: ID,
      password: PW,
      totp: good,
      ip,
    });
    expect(recoveryCodes).toHaveLength(10);
    for (const c of recoveryCodes)
      expect(c).toMatch(/^[0-9a-f]{6}-[0-9a-f]{6}$/);
    expect(await count(db, "SELECT id FROM sessions")).toBe(0);

    // the code used to enrol cannot be replayed to log in
    expect(
      await fails(
        ownerLogin(d, { identifier: ID, password: PW, totp: good, ip }),
      ),
    ).toBe("INVALID_CREDENTIALS");
    clock += 31_000;
    const s = await ownerLogin(d, {
      identifier: ID,
      password: PW,
      totp: await codeNow(b.totpSecret),
      ip,
    });
    expect(s.token.length).toBeGreaterThan(20);
    // a recovery code logs in once only
    expect(
      (
        await ownerLogin(d, {
          identifier: ID,
          password: PW,
          recoveryCode: recoveryCodes[0],
          ip,
        })
      ).token,
    ).toBeTruthy();
    expect(
      await fails(
        ownerLogin(d, {
          identifier: ID,
          password: PW,
          recoveryCode: recoveryCodes[0],
          ip,
        }),
      ),
    ).toBe("INVALID_CREDENTIALS");
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("refuses a second owner once MFA is enabled, and cannot re-enrol or regenerate codes", async () => {
    const b = await bootstrapOwner(d, { identifier: ID, password: PW });
    const ip = "198.51.100.3";
    const first = await confirmOwnerEnrolment(d, {
      identifier: ID,
      password: PW,
      totp: await codeNow(b.totpSecret),
      ip,
    });
    clock += 31_000;
    expect(
      await fails(
        bootstrapOwner(d, {
          identifier: "other.fake@example.test",
          password: PW + "x",
        }),
      ),
    ).toBe("OWNER_EXISTS");
    expect(
      await fails(bootstrapOwner(d, { identifier: ID, password: PW })),
    ).toBe("OWNER_EXISTS");
    expect(await count(db, "SELECT id FROM users WHERE role='OWNER'")).toBe(1);
    // confirming again (even with valid credentials) is refused and leaves the codes alone
    expect(
      await fails(
        confirmOwnerEnrolment(d, {
          identifier: ID,
          password: PW,
          totp: await codeNow(b.totpSecret),
          ip,
        }),
      ),
    ).toBe("INVALID_CREDENTIALS");
    expect(
      await count(
        db,
        "SELECT id FROM recovery_codes WHERE consumed_at IS NULL",
      ),
    ).toBe(first.recoveryCodes.length);
  });

  it("an owner created outside this flow, or a different user's presence, is never replaced", async () => {
    await db.run(
      "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('legacy','OWNER','legacy@example.test','x','t','t')",
    );
    expect(
      await fails(bootstrapOwner(d, { identifier: ID, password: PW })),
    ).toBe("OWNER_EXISTS");
    expect(await count(db, "SELECT id FROM users WHERE id = 'legacy'")).toBe(1);
  });

  it("an unconfirmed bootstrap can be redone: the old secret and password stop working", async () => {
    const first = await bootstrapOwner(d, { identifier: ID, password: PW });
    const second = await bootstrapOwner(d, {
      identifier: ID,
      password: PW + "-new",
    });
    expect(second.replacedPending).toBe(true);
    expect(second.totpSecret).not.toBe(first.totpSecret);
    expect(await count(db, "SELECT id FROM users WHERE role='OWNER'")).toBe(1);
    expect(await count(db, "SELECT user_id FROM mfa_credentials")).toBe(1);
    const ip = "198.51.100.4";
    expect(
      await fails(
        confirmOwnerEnrolment(d, {
          identifier: ID,
          password: PW,
          totp: await codeNow(first.totpSecret),
          ip,
        }),
      ),
    ).toBe("INVALID_CREDENTIALS");
    expect(
      (
        await confirmOwnerEnrolment(d, {
          identifier: ID,
          password: PW + "-new",
          totp: await codeNow(second.totpSecret),
          ip,
        })
      ).recoveryCodes,
    ).toHaveLength(10);
  });

  it("two simultaneous bootstraps create exactly one owner", async () => {
    const rs = await Promise.all([
      fails(bootstrapOwner(d, { identifier: ID, password: PW })),
      fails(
        bootstrapOwner(d, {
          identifier: "second.fake@example.test",
          password: PW,
        }),
      ),
    ]);
    expect(rs.filter((r) => r === "ok")).toHaveLength(1);
    expect(await count(db, "SELECT id FROM users WHERE role='OWNER'")).toBe(1);
    expect(await count(db, "SELECT user_id FROM mfa_credentials")).toBe(1);
  });

  it("validates the identifier and holds the owner password to a stronger bar", async () => {
    const bad: [string, string, string][] = [
      ["not-an-email", PW, "VALIDATION"],
      ["a@b", PW, "VALIDATION"],
      [ID, "short-pass-1", "WEAK_PASSWORD"],
      [ID, "12345678901234567", "WEAK_PASSWORD"],
      [ID, "has-owner.fake-inside-it-1", "WEAK_PASSWORD"],
    ];
    for (const [id, pw, code] of bad)
      expect(
        await fails(bootstrapOwner(d, { identifier: id, password: pw })),
      ).toBe(code);
    expect(await count(db, "SELECT id FROM users")).toBe(0);
    // identifier is normalised so owner login (which lowercases) can find it
    await bootstrapOwner(d, {
      identifier: "  Owner.Fake@Example.Test ",
      password: PW,
    });
    expect(
      (await db.first<{ identifier: string }>("SELECT identifier FROM users"))!
        .identifier,
    ).toBe(ID);
  });

  it("stores no plaintext secrets and keeps identifier, password and secrets out of the audit log", async () => {
    const b = await bootstrapOwner(d, { identifier: ID, password: PW });
    const { recoveryCodes } = await confirmOwnerEnrolment(d, {
      identifier: ID,
      password: PW,
      totp: await codeNow(b.totpSecret),
      ip: "198.51.100.5",
    });
    const stored = JSON.stringify([
      await db.all("SELECT * FROM users"),
      await db.all("SELECT * FROM mfa_credentials"),
      await db.all("SELECT * FROM recovery_codes"),
      await db.all("SELECT * FROM audit_events"),
    ]);
    for (const secret of [
      PW,
      b.totpSecret,
      ...recoveryCodes,
      ...recoveryCodes.map((c) => c.replace("-", "")),
    ])
      expect(stored).not.toContain(secret);
    const audit = JSON.stringify(await db.all("SELECT * FROM audit_events"));
    expect(audit).not.toContain(ID);
    expect(audit).toContain("auth.owner_bootstrapped");
    expect(audit).toContain("auth.owner_enrolled");
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("enrolment confirmation is rate limited", async () => {
    const b = await bootstrapOwner(d, { identifier: ID, password: PW });
    const ip = "198.51.100.6";
    const wrong =
      (await codeNow(b.totpSecret)) === "000000" ? "111111" : "000000";
    for (let n = 0; n < 5; n++)
      expect(
        await fails(
          confirmOwnerEnrolment(d, {
            identifier: ID,
            password: PW,
            totp: wrong,
            ip,
          }),
        ),
      ).toBe("INVALID_CREDENTIALS");
    expect(
      await fails(
        confirmOwnerEnrolment(d, {
          identifier: ID,
          password: PW,
          totp: await codeNow(b.totpSecret),
          ip,
        }),
      ),
    ).toBe("RATE_LIMITED");
  });

  it("there is no HTTP way to bootstrap or enrol an owner", async () => {
    const app = createApp({ appOrigin: "https://app.example.test", auth: d });
    for (const path of [
      "/owner/bootstrap",
      "/auth/owner/bootstrap",
      "/auth/owner/enrol",
      "/admin/bootstrap",
    ]) {
      const res = await app(
        new Request(`https://api.example.test/api/v1${path}`, {
          method: "POST",
          headers: {
            origin: "https://app.example.test",
            "content-type": "application/json",
          },
          body: JSON.stringify({ identifier: ID, password: PW }),
        }),
      );
      expect(res.status).toBe(404);
    }
    expect(await count(db, "SELECT id FROM users")).toBe(0);
  });
});

describe("owner bootstrap on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("bootstrap, redo while pending, confirm, then refuse another owner", async () => {
    clock = T0;
    const d = mk(ctx.db);
    await bootstrapOwner(d, { identifier: ID, password: PW });
    const b = await bootstrapOwner(d, { identifier: ID, password: PW + "-2" });
    expect(b.replacedPending).toBe(true);
    const { recoveryCodes } = await confirmOwnerEnrolment(d, {
      identifier: ID,
      password: PW + "-2",
      totp: await codeNow(b.totpSecret),
      ip: "198.51.100.7",
    });
    expect(recoveryCodes).toHaveLength(10);
    expect(
      await fails(
        bootstrapOwner(d, { identifier: "x.fake@example.test", password: PW }),
      ),
    ).toBe("OWNER_EXISTS");
    expect(await count(ctx.db, "SELECT id FROM users WHERE role='OWNER'")).toBe(
      1,
    );
    clock += 31_000;
    expect(
      (
        await ownerLogin(d, {
          identifier: ID,
          password: PW + "-2",
          totp: await codeNow(b.totpSecret),
          ip: "198.51.100.7",
        })
      ).token,
    ).toBeTruthy();
    expect((await verifyAuditChain(ctx.db)).ok).toBe(true);
  }, 120_000);
});
