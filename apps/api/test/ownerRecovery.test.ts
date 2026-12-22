import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { memoryDb } from "../../../tests/helpers/sqlite-db";
import { realD1 } from "../../../tests/helpers/d1-db";
import { verifyAuditChain } from "../src/audit";
import { AuthDeps, ownerLogin } from "../src/auth";
import { createApp } from "../src/app";
import { bootstrapOwner, confirmOwnerEnrolment } from "../src/bootstrap";
import type { Db } from "../src/db";
import { recoverOwner } from "../src/ownerRecovery";
import { totpAt } from "../src/totp";

const PEPPER = "p".repeat(40);
const KEYRING = { activeKeyId: "k1", keys: { k1: "a1".repeat(32) } };
const T0 = Date.parse("2026-12-17T01:00:00.000Z");
const ID = "owner.fake@example.test";
const PW = "a-long-fake-owner-passphrase-1";
const NEW_PW = "a-different-fake-owner-passphrase-2";
const IP = "198.51.100.9";

let clock = T0;
const mk = (db: Db): AuthDeps => ({
  db,
  sms: null,
  pepper: PEPPER,
  keyring: KEYRING,
  now: () => new Date(clock).toISOString(),
});
const code = (secret: string) => totpAt(secret, clock / 1000);
const fails = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string }) => e.code ?? "error",
  );

/** an enrolled owner with one live session and one used recovery code */
async function enrolledOwner(d: AuthDeps) {
  const b = await bootstrapOwner(d, { identifier: ID, password: PW });
  const { recoveryCodes } = await confirmOwnerEnrolment(d, {
    identifier: ID,
    password: PW,
    totp: await code(b.totpSecret),
    ip: IP,
  });
  clock += 31_000;
  await ownerLogin(d, {
    identifier: ID,
    password: PW,
    recoveryCode: recoveryCodes[0],
    ip: IP,
  }); // consumes code 0, makes a session
  return { secret: b.totpSecret, codes: recoveryCodes };
}
const liveSessions = async (db: Db) =>
  (await db.all("SELECT id FROM sessions WHERE revoked_at IS NULL")).length;

describe("owner recovery (offline)", () => {
  let db: ReturnType<typeof memoryDb>;
  let d: AuthDeps;
  beforeEach(() => {
    clock = T0;
    db = memoryDb();
    d = mk(db);
  });

  it("revokes everything old, keeps the owner locked out until the new authenticator is confirmed, then issues fresh codes", async () => {
    const old = await enrolledOwner(d);
    expect(await liveSessions(db)).toBe(1);

    clock += 3_600_000;
    const r = await recoverOwner(d, { identifier: ID, newPassword: NEW_PW });
    expect(r.totpSecret).not.toBe(old.secret);
    expect(r.otpauthUri).toContain(`secret=${r.totpSecret}`);
    expect(await liveSessions(db)).toBe(0);

    // nothing old works, and neither does the new password until enrolment is confirmed
    const tryLogin = (o: object) =>
      fails(
        ownerLogin(d, { identifier: ID, ip: IP, ...(o as object) } as never),
      );
    expect(await tryLogin({ password: PW, totp: await code(old.secret) })).toBe(
      "INVALID_CREDENTIALS",
    );
    expect(await tryLogin({ password: PW, recoveryCode: old.codes[1] })).toBe(
      "INVALID_CREDENTIALS",
    );
    expect(
      await tryLogin({ password: NEW_PW, recoveryCode: old.codes[1] }),
    ).toBe("INVALID_CREDENTIALS");
    expect(
      await tryLogin({ password: NEW_PW, totp: await code(r.totpSecret) }),
    ).toBe("INVALID_CREDENTIALS");
    expect(await liveSessions(db)).toBe(0);

    const fresh = await confirmOwnerEnrolment(d, {
      identifier: ID,
      password: NEW_PW,
      totp: await code(r.totpSecret),
      ip: IP,
    });
    expect(fresh.recoveryCodes).toHaveLength(10);
    for (const c of old.codes) expect(fresh.recoveryCodes).not.toContain(c);
    clock += 16 * 60_000; // past the owner-login rate-limit window, so the checks below test credentials, not throttling
    // old codes stay dead even now; the old password and old authenticator too
    expect(
      await tryLogin({ password: NEW_PW, recoveryCode: old.codes[2] }),
    ).toBe("INVALID_CREDENTIALS");
    expect(
      await tryLogin({ password: PW, recoveryCode: fresh.recoveryCodes[0] }),
    ).toBe("INVALID_CREDENTIALS");
    clock += 31_000;
    expect(
      (
        await ownerLogin(d, {
          identifier: ID,
          password: NEW_PW,
          totp: await code(r.totpSecret),
          ip: IP,
        })
      ).token,
    ).toBeTruthy();
    expect(
      (
        await ownerLogin(d, {
          identifier: ID,
          password: NEW_PW,
          recoveryCode: fresh.recoveryCodes[0],
          ip: IP,
        })
      ).token,
    ).toBeTruthy();
    expect((await verifyAuditChain(db)).ok).toBe(true);
  });

  it("keeps the record that earlier recovery codes were used, and still one owner", async () => {
    await enrolledOwner(d);
    await recoverOwner(d, { identifier: ID, newPassword: NEW_PW });
    expect(
      await db.all(
        "SELECT id FROM recovery_codes WHERE consumed_at IS NOT NULL",
      ),
    ).toHaveLength(1);
    expect(
      await db.all("SELECT id FROM recovery_codes WHERE consumed_at IS NULL"),
    ).toHaveLength(0);
    expect(
      await db.all("SELECT id FROM users WHERE role = 'OWNER'"),
    ).toHaveLength(1);
  });

  it("unlocks a locked owner (after confirmation)", async () => {
    await enrolledOwner(d);
    await db.run("UPDATE users SET status = 'LOCKED' WHERE role = 'OWNER'");
    const r = await recoverOwner(d, { identifier: ID, newPassword: NEW_PW });
    await confirmOwnerEnrolment(d, {
      identifier: ID,
      password: NEW_PW,
      totp: await code(r.totpSecret),
      ip: IP,
    });
    expect(
      (await db.first<{ status: string }>(
        "SELECT status FROM users WHERE role='OWNER'",
      ))!.status,
    ).toBe("ACTIVE");
  });

  it("works for an owner who never finished enrolment", async () => {
    const b = await bootstrapOwner(d, { identifier: ID, password: PW });
    const r = await recoverOwner(d, { identifier: ID, newPassword: NEW_PW });
    expect(r.totpSecret).not.toBe(b.totpSecret);
    expect(
      await fails(
        confirmOwnerEnrolment(d, {
          identifier: ID,
          password: NEW_PW,
          totp: await code(b.totpSecret),
          ip: IP,
        }),
      ),
    ).toBe("INVALID_CREDENTIALS");
    expect(
      (
        await confirmOwnerEnrolment(d, {
          identifier: ID,
          password: NEW_PW,
          totp: await code(r.totpSecret),
          ip: IP,
        })
      ).recoveryCodes,
    ).toHaveLength(10);
  });

  it("refuses unknown identifiers, borrowers and weak passwords, changing nothing", async () => {
    const old = await enrolledOwner(d);
    await db.run(
      "INSERT INTO users(id,role,identifier,password_hash,created_at,updated_at) VALUES ('b1','BORROWER','+68670000009','x','t','t')",
    );
    expect(
      await fails(
        recoverOwner(d, {
          identifier: "nobody@example.test",
          newPassword: NEW_PW,
        }),
      ),
    ).toBe("OWNER_NOT_FOUND");
    expect(
      await fails(
        recoverOwner(d, { identifier: "+68670000009", newPassword: NEW_PW }),
      ),
    ).toBe("OWNER_NOT_FOUND");
    for (const pw of ["short-1", "12345678901234567", "owner.fake-inside-it-1"])
      expect(
        await fails(recoverOwner(d, { identifier: ID, newPassword: pw })),
      ).toBe("WEAK_PASSWORD");
    // the owner is exactly as before
    expect(await liveSessions(db)).toBe(1);
    clock += 31_000;
    expect(
      (
        await ownerLogin(d, {
          identifier: ID,
          password: PW,
          totp: await code(old.secret),
          ip: IP,
        })
      ).token,
    ).toBeTruthy();
  });

  it("stores and audits no plaintext secrets", async () => {
    await enrolledOwner(d);
    const r = await recoverOwner(d, { identifier: ID, newPassword: NEW_PW });
    const stored = JSON.stringify([
      await db.all("SELECT * FROM users"),
      await db.all("SELECT * FROM mfa_credentials"),
      await db.all("SELECT * FROM audit_events"),
    ]);
    for (const s of [NEW_PW, PW, r.totpSecret]) expect(stored).not.toContain(s);
    // the login identifier lives in users by design; it must stay out of the audit log and the MFA table
    const elsewhere = JSON.stringify([
      await db.all("SELECT * FROM mfa_credentials"),
      await db.all("SELECT * FROM audit_events"),
    ]);
    expect(elsewhere).not.toContain(ID);
    expect(stored).toContain("auth.owner_recovered");
  });

  it("has no HTTP route", async () => {
    const app = createApp({ appOrigin: "https://app.example.test", auth: d });
    for (const path of [
      "/auth/owner/recover",
      "/owner/recover",
      "/admin/recover-owner",
    ]) {
      const res = await app(
        new Request(`https://api.example.test/api/v1${path}`, {
          method: "POST",
          headers: {
            origin: "https://app.example.test",
            "content-type": "application/json",
          },
          body: JSON.stringify({ identifier: ID, newPassword: NEW_PW }),
        }),
      );
      expect(res.status).toBe(404);
    }
  });
});

describe("owner recovery on real D1 (miniflare)", () => {
  let ctx: Awaited<ReturnType<typeof realD1>>;
  beforeAll(async () => {
    ctx = await realD1();
  }, 60_000);
  afterAll(async () => ctx?.dispose());
  it("recover, confirm and log in again", async () => {
    clock = T0;
    const d = mk(ctx.db);
    const old = await enrolledOwner(d);
    const r = await recoverOwner(d, { identifier: ID, newPassword: NEW_PW });
    expect(await liveSessions(ctx.db)).toBe(0);
    await confirmOwnerEnrolment(d, {
      identifier: ID,
      password: NEW_PW,
      totp: await code(r.totpSecret),
      ip: IP,
    });
    clock += 31_000;
    expect(
      (
        await ownerLogin(d, {
          identifier: ID,
          password: NEW_PW,
          totp: await code(r.totpSecret),
          ip: IP,
        })
      ).token,
    ).toBeTruthy();
    expect(
      await fails(
        ownerLogin(d, {
          identifier: ID,
          password: PW,
          totp: await code(old.secret),
          ip: IP,
        }),
      ),
    ).toBe("INVALID_CREDENTIALS");
    expect((await verifyAuditChain(ctx.db)).ok).toBe(true);
  }, 120_000);
});
